// Envoi FCM (server/fcm.ts) contre un faux service local qui joue token_uri et l'API FCM. Aucun appel a Google.
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { createFcm, FcmError, fcmConfig, type FcmConfig } from '../server/fcm.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const PUSH = 'jeton-push-tres-secret';

interface Reply { status: number; body: unknown }
const oauth: { contentType: string; form: URLSearchParams }[] = [];
const sends: { url: string; auth: string; body: any }[] = [];
let replies: Reply[] = [];
let oauthReply: Reply | null = null;

const server = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    let reply: Reply;
    if (req.url === '/token') {
      oauth.push({ contentType: String(req.headers['content-type']), form: new URLSearchParams(raw) });
      reply = oauthReply ?? { status: 200, body: { access_token: `oauth-${oauth.length}`, expires_in: 3600 } };
    } else {
      sends.push({ url: String(req.url), auth: String(req.headers.authorization), body: JSON.parse(raw) });
      reply = replies.shift() ?? { status: 200, body: { name: 'projects/p/messages/1' } };
    }
    res.writeHead(reply.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const dir = mkdtempSync(join(tmpdir(), 'psim-fcm-'));
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  oauth.length = 0;
  sends.length = 0;
  replies = [];
  oauthReply = null;
});

const cfg: FcmConfig = { apiBase: base, projectId: 'mon-projet', clientEmail: 'psim@mon-projet.iam.gserviceaccount.com', privateKey, tokenUri: `${base}/token`, appId: 'app-1', apiKey: 'cle-publique', senderId: '123' };

/** Recupere la FcmError et verifie qu'aucun secret ne figure dans ce qui pourrait etre journalise. */
async function failure(promise: Promise<void>): Promise<FcmError> {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof FcmError);
    const text = `${e.message}\n${e.stack}\n${JSON.stringify(e)}`;
    const secrets = [PUSH, 'oauth-', privateKey.split('\n')[1], ...oauth.map((o) => o.form.get('assertion') ?? '')];
    for (const secret of secrets.filter(Boolean)) assert.ok(!text.includes(secret), `secret present : ${e.message}`);
    assert.equal(e.cause, undefined);
    return e;
  }
  assert.fail('une erreur etait attendue');
}

test('jeton OAuth : assertion JWT RS256 signee, message « data » seul', async () => {
  const now = 1_800_000_000_000;
  const fcm = createFcm(cfg, { now: () => now });
  assert.deepEqual(fcm.publicConfig, { projectId: 'mon-projet', appId: 'app-1', apiKey: 'cle-publique', senderId: '123' });
  await fcm.send(PUSH, { v: '1', kind: 'opened', ring: '1' });

  assert.equal(oauth.length, 1);
  assert.equal(oauth[0].contentType, 'application/x-www-form-urlencoded');
  assert.equal(oauth[0].form.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
  const [header, claims, signature] = oauth[0].form.get('assertion')!.split('.');
  const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  assert.deepEqual(decode(header), { alg: 'RS256', typ: 'JWT' });
  assert.deepEqual(decode(claims), { iss: cfg.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: cfg.tokenUri, iat: now / 1000, exp: now / 1000 + 3600 });
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, Buffer.from(signature, 'base64url')));

  assert.equal(sends[0].url, '/v1/projects/mon-projet/messages:send');
  assert.equal(sends[0].auth, 'Bearer oauth-1');
  assert.deepEqual(sends[0].body, { message: { token: PUSH, data: { v: '1', kind: 'opened', ring: '1' }, android: { priority: 'HIGH', ttl: '3600s' } } });
});

test('jeton OAuth : un seul renouvellement simultane, garde jusqu\'a 60 s avant expiration', async () => {
  let now = 1_800_000_000_000;
  const fcm = createFcm(cfg, { now: () => now });
  await Promise.all([fcm.send(PUSH, {}), fcm.send(PUSH, {}), fcm.send(PUSH, {})]);
  assert.equal(oauth.length, 1);
  now += 3_539_000;
  await fcm.send(PUSH, {});
  assert.equal(oauth.length, 1);
  now += 1_000;
  await fcm.send(PUSH, {});
  assert.equal(oauth.length, 2);
  assert.equal(sends.at(-1)!.auth, 'Bearer oauth-2');
});

test('401 : nouveau jeton et UN seul reessai', async () => {
  const unauthorized = { status: 401, body: { error: { status: 'UNAUTHENTICATED' } } };
  const fcm = createFcm(cfg);
  replies = [unauthorized];
  await fcm.send(PUSH, {});
  assert.deepEqual(sends.map((s) => s.auth), ['Bearer oauth-1', 'Bearer oauth-2']);

  sends.length = 0;
  replies = [unauthorized, unauthorized, unauthorized];
  const e = await failure(fcm.send(PUSH, {}));
  assert.equal(sends.length, 2);
  assert.equal(e.unregistered, false);
  assert.match(e.message, /HTTP 401 UNAUTHENTICATED/);
});

test('jeton push perime : unregistered', async () => {
  const fcm = createFcm(cfg);
  for (const error of [{ status: 'NOT_FOUND', details: [{ errorCode: 'UNREGISTERED' }] }, { details: [{ errorCode: 'UNREGISTERED' }] }]) {
    replies = [{ status: 404, body: { error } }];
    assert.equal((await failure(fcm.send(PUSH, {}))).unregistered, true);
  }
});

test('autres refus : erreur sans recopie de la reponse, jeton push conserve', async () => {
  const fcm = createFcm(cfg);
  replies = [{ status: 500, body: { error: { status: 'INTERNAL', message: `echec pour ${PUSH} oauth-1` } } }];
  const e = await failure(fcm.send(PUSH, {}));
  assert.equal(e.unregistered, false);
  assert.match(e.message, /HTTP 500 INTERNAL/);
  replies = [{ status: 404, body: { error: { status: 'NOT_FOUND' } } }];
  assert.equal((await failure(fcm.send(PUSH, {}))).unregistered, false, 'mauvais project_id : le jeton push n\'est pas en cause');
  replies = [{ status: 404, body: 'page inconnue' }];
  assert.equal((await failure(fcm.send(PUSH, {}))).unregistered, false, 'mauvaise adresse : le jeton push n\'est pas en cause');
});

test('authentification refusee ou service injoignable : erreur sans secret', async () => {
  oauthReply = { status: 400, body: { error: 'invalid_grant', error_description: `cle refusee ${PUSH}` } };
  const fcm = createFcm(cfg);
  assert.match((await failure(fcm.send(PUSH, {}))).message, /HTTP 400 invalid_grant/);
  assert.equal(sends.length, 0);
  // L'echec n'est pas garde en memoire : l'envoi suivant redemande un jeton.
  oauthReply = null;
  await fcm.send(PUSH, {});
  assert.equal(oauth.length, 2);

  assert.match((await failure(createFcm({ ...cfg, tokenUri: 'http://127.0.0.1:1/token' }).send(PUSH, {}))).message, /injoignable/);
  assert.match((await failure(createFcm({ ...cfg, apiBase: 'http://127.0.0.1:1' }).send(PUSH, {}))).message, /FCM injoignable/);
});

const account = { project_id: 'mon-projet', client_email: cfg.clientEmail, private_key: privateKey, token_uri: 'https://oauth2.googleapis.com/token' };
const write = (name: string, content: string): string => {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
};
const env = (file: string, extra: Record<string, string> = {}) => ({ PSIM_FCM_SERVICE_ACCOUNT_FILE: file, PSIM_FCM_APP_ID: 'app-1', PSIM_FCM_API_KEY: 'cle', PSIM_FCM_SENDER_ID: '123', ...extra });

test('fcmConfig : rien, partiel, complet', () => {
  assert.equal(fcmConfig({}), null);
  assert.equal(fcmConfig({ PSIM_FCM_API: base, PSIM_FCM_APP_ID: '  ' }), null);
  const file = write('ok.json', JSON.stringify(account));
  for (const name of Object.keys(env(file))) assert.throws(() => fcmConfig({ ...env(file), [name]: '' }), /vont ensemble/);
  assert.deepEqual(fcmConfig(env(file)), { apiBase: 'https://fcm.googleapis.com', projectId: 'mon-projet', clientEmail: cfg.clientEmail, privateKey, tokenUri: account.token_uri, appId: 'app-1', apiKey: 'cle', senderId: '123' });
  assert.equal(fcmConfig(env(file, { PSIM_FCM_API: 'http://[::1]:9/' }))!.apiBase, 'http://[::1]:9');
});

test('fcmConfig : chemin relatif a la racine du depot', () => {
  // package.json existe a la racine mais n'est pas un compte de service : il a donc bien ete lu la.
  assert.throws(() => fcmConfig(env('package.json')), /champ project_id absent/);
});

test('fcmConfig : fichier invalide, sans jamais citer son contenu', () => {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256', privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const cases: [string, RegExp][] = [
    ['CONTENU-SECRET pas du JSON', /JSON invalide/],
    ['null', /project_id absent/],
    [JSON.stringify({ ...account, project_id: '../CONTENU-SECRET' }), /project_id invalide/],
    [JSON.stringify({ ...account, client_email: undefined, x: 'CONTENU-SECRET' }), /client_email absent/],
    [JSON.stringify({ ...account, private_key: 'CONTENU-SECRET' }), /private_key/],
    [JSON.stringify({ ...account, private_key: ec.privateKey }), /RSA/],
    [JSON.stringify({ ...account, token_uri: '' }), /token_uri absent/],
    [JSON.stringify({ ...account, token_uri: 'http://CONTENU-SECRET.example/token' }), /https/],
  ];
  for (const [content, expected] of cases) {
    const file = write('bad.json', content);
    assert.throws(() => fcmConfig(env(file)), (e: Error) => {
      assert.match(e.message, expected);
      assert.ok(!/contenu-secret|BEGIN/i.test(e.message), e.message);
      return true;
    });
  }
  assert.throws(() => fcmConfig(env(join(dir, 'absent.json'))), /introuvable/);
});

test('fcmConfig : http interdit hors de cette machine', () => {
  const file = write('ok.json', JSON.stringify(account));
  assert.throws(() => fcmConfig(env(file, { PSIM_FCM_API: 'http://fcm.googleapis.com' })), /https/);
  assert.throws(() => fcmConfig(env(file, { PSIM_FCM_API: 'pas une adresse' })), /PSIM_FCM_API/);
});
