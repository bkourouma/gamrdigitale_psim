/**
 * Compte Tuya saisi dans l'interface : enregistrement chiffre, priorite sur le .env, essai de connexion, decouverte des
 * appareils des comptes Smart Life lies. Un faux cloud (fetch injecte) verifie la signature ; aucun cloud reel n'est contacte.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { openDb } from '../server/db.ts';
import { createEngine } from '../server/engine.ts';
import { seedDemo } from '../server/seed.ts';
import { sign, createTuya } from '../server/tuya.ts';
import { TUYA_REGIONS } from '../server/tuyaregions.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ACCESS_ID = 'abcd1234efgh5678';
const SECRET = 'secret0test0123456789abcdef0123';
const ENV_ID = 'envenvenv1234567890';
const ENV_SECRET = 'envsecret0123456789abcdef012345';
const DEV_A = 'a1b2c3d4e5f6a7b8c9d0e1';

/** Faux cloud en `fetch` : accepte un seul couple (Access ID, secret), sur la region demandee. */
function fakeFetch(opts: { id?: string; secret?: string; hosts?: string[]; list?: 'ok' | 'denied' | 'empty'; pages?: boolean } = {}) {
  const id = opts.id ?? ACCESS_ID;
  const secret = opts.secret ?? SECRET;
  const calls: string[] = [];
  const f = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname + url.search;
    calls.push(`${url.origin}${path}`);
    const h = (init?.headers ?? {}) as Record<string, string>;
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (opts.hosts && !opts.hosts.includes(url.origin)) return reply({ success: false, code: 28841105, msg: 'region' });
    const isToken = url.pathname === '/v1.0/token';
    const expected = sign(h.client_id ?? '', secret, isToken ? '' : (h.access_token ?? ''), h.t ?? '', h.nonce ?? '', 'GET', path);
    if (h.client_id !== id || h.sign !== expected) return reply({ success: false, code: 1004, msg: 'sign invalid' });
    if (isToken) return reply({ success: true, result: { access_token: 'tok-0123456789', expire_time: 7200 } });
    if (h.access_token !== 'tok-0123456789') return reply({ success: false, code: 1010, msg: 'token invalid' });
    if (url.pathname === '/v1.0/iot-01/associated-users/devices') {
      if (opts.list === 'denied') return reply({ success: false, code: 1106, msg: 'permission deny' });
      if (opts.list === 'empty') return reply({ success: true, result: { devices: [], has_more: false } });
      const page = url.searchParams.get('last_row_key');
      if (opts.pages && !page) return reply({ success: true, result: { devices: [{ id: DEV_A, name: 'Cuisine', category: 'ywbj', product_name: 'Smoke Alarm', online: true }], has_more: true, last_row_key: 'abc123' } });
      return reply({
        success: true,
        result: { devices: [{ id: 'b1b2c3d4e5f6a7b8c9d0e2', name: 'Porte entree', category: 'mcs', online: false }, { id: 'c1c2c3d4e5f6a7b8c9d0e3', name: 'Prise salon', category: 'cz', online: true }, { name: 'sans identifiant' }], has_more: false },
      });
    }
    return reply({ success: false, code: 1108, msg: 'uri path invalid' });
  }) as typeof fetch;
  return { f, calls };
}

function setup(opts: { env?: boolean; key?: Buffer | null; fetch?: typeof fetch } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'psim-tuya-acc-'));
  const db = openDb(join(dir, 'psim.db'));
  seedDemo(db, dir, join(ROOT, 'seed'));
  const engine = createEngine(db, () => {}, Date.now, {});
  const audits: string[] = [];
  const realAudit = engine.audit;
  const key = opts.key === undefined ? randomBytes(32) : (opts.key ?? undefined);
  const tuya = createTuya({
    db,
    engine: { ...engine, audit: (a, b, c) => (audits.push(`${b}:${c?.details ?? ''}`), realAudit(a, b, c)) },
    account: opts.env ? { accessId: ENV_ID, accessSecret: ENV_SECRET, baseUrl: TUYA_REGIONS.eu!, region: 'eu' } : null,
    secretKey: key,
    fetch: opts.fetch,
    pollS: 120,
    log: () => {},
  });
  return { db, tuya, audits, key };
}

describe('Tuya : compte saisi dans l\'interface', () => {
  it('sans compte : rien de configure ; enregistrer chiffre le secret en base, ne le renvoie jamais et journalise sans le secret', () => {
    const cloud = fakeFetch();
    const t = setup({ fetch: cloud.f });
    assert.deepEqual({ source: t.tuya.accountView().source, id: t.tuya.accountView().accessId }, { source: null, id: null });
    assert.equal(t.tuya.view('D-01').configured, false);
    const view = t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET, region: 'eu' });
    assert.equal(view.source, 'ui');
    assert.equal(view.accessId, ACCESS_ID);
    assert.equal(view.region, 'eu');
    assert.equal(JSON.stringify(view).includes(SECRET), false, 'le secret ne sort jamais');
    const row = t.db.prepare('SELECT * FROM tuya_account').get() as { secret: string };
    assert.equal(row.secret.includes(SECRET), false, 'chiffre en base');
    assert.match(row.secret, /^v1:/);
    assert.equal(t.audits.some((a) => a.startsWith('tuya_account_updated') && !a.includes(SECRET)), true);
    assert.equal(t.tuya.view('D-01').configured, true, 'les sources peuvent maintenant etre enregistrees');
    t.tuya.stop();
  });

  it('secret laisse vide : garde le secret connu pour le meme Access ID, refuse pour un autre ; valeurs invalides refusees', () => {
    const t = setup({ fetch: fakeFetch().f });
    assert.throws(() => t.tuya.saveAccount('admin', { accessId: ACCESS_ID, region: 'eu' }), /Access Secret/);
    t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET, region: 'eu' });
    const again = t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: '', region: 'eu-w' });
    assert.equal(again.region, 'eu-w', 'la region change, le secret est conserve');
    assert.throws(() => t.tuya.saveAccount('admin', { accessId: 'AUTREACCESSID12345', region: 'eu' }), /Access Secret/);
    assert.throws(() => t.tuya.saveAccount('admin', { accessId: 'court', accessSecret: SECRET }), /Access ID invalide/);
    assert.throws(() => t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: 'a b!' }), /Access Secret invalide/);
    assert.throws(() => t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET, region: 'mars' }), /Region inconnue/);
    t.tuya.stop();
  });

  it('le compte de l\'interface l\'emporte sur le .env ; le supprimer rend la main au .env', () => {
    const t = setup({ env: true, fetch: fakeFetch().f });
    assert.equal(t.tuya.accountView().source, 'env');
    assert.equal(t.tuya.accountView().accessId, ENV_ID);
    assert.equal(t.tuya.accountView().region, 'eu');
    t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET });
    assert.equal(t.tuya.accountView().source, 'ui');
    const back = t.tuya.clearAccount('admin');
    assert.equal(back.source, 'env');
    assert.equal(back.accessId, ENV_ID);
    assert.throws(() => t.tuya.clearAccount('admin'), /Aucun compte/);
    t.tuya.stop();
  });

  it('sans cle de chiffrement : enregistrement refuse (le .env reste possible) ; cle changee : secret illisible signale, repli sur le .env', () => {
    const noKey = setup({ key: null });
    assert.equal(noKey.tuya.accountView().canStore, false);
    assert.throws(() => noKey.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET }), /Cle de chiffrement/);
    noKey.tuya.stop();

    const t = setup({ env: true, fetch: fakeFetch().f });
    t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET });
    t.tuya.stop();
    const other = createTuya({ db: t.db, engine: { handleDetectorMessage: () => {}, audit: () => {}, getDevice: () => null }, account: { accessId: ENV_ID, accessSecret: ENV_SECRET, baseUrl: TUYA_REGIONS.eu! }, secretKey: randomBytes(32), pollS: 120, log: () => {} });
    assert.equal(other.accountView().unreadable, true);
    assert.equal(other.accountView().source, 'env');
    other.stop();
  });

  it('essai de connexion : cles bonnes (avec le nombre d\'appareils), mauvais secret, mauvaise region, liste refusee, compte sans appareil', async () => {
    const t = setup({ fetch: fakeFetch({ pages: true, hosts: [TUYA_REGIONS.eu!] }).f });
    const ok = await t.tuya.testAccount({ accessId: ACCESS_ID, accessSecret: SECRET, region: 'eu' });
    assert.equal(ok.ok, true);
    assert.equal(ok.deviceCount, 3, '3 appareils valides sur 2 pages (l\'entree sans identifiant est ignoree)');
    const badSecret = await t.tuya.testAccount({ accessId: ACCESS_ID, accessSecret: 'mauvaissecret0123456789abcdef', region: 'eu' });
    assert.equal(badSecret.ok, false);
    assert.match(badSecret.message, /Access ID ou Access Secret incorrect/);
    const badRegion = await t.tuya.testAccount({ accessId: ACCESS_ID, accessSecret: SECRET, region: 'us' });
    assert.equal(badRegion.ok, false);
    assert.match(badRegion.message, /region/);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM tuya_account').get()!.n, 0, 'un essai n\'enregistre rien');
    t.tuya.stop();

    const denied = setup({ fetch: fakeFetch({ list: 'denied' }).f });
    const d = await denied.tuya.testAccount({ accessId: ACCESS_ID, accessSecret: SECRET });
    assert.equal(d.ok, true, 'les cles sont bonnes');
    assert.equal(d.deviceCount, null);
    assert.match(d.message, /liste des appareils n'a pas pu etre lue/);
    denied.tuya.stop();

    const empty = setup({ fetch: fakeFetch({ list: 'empty' }).f });
    const e = await empty.tuya.testAccount({ accessId: ACCESS_ID, accessSecret: SECRET });
    assert.equal(e.deviceCount, 0);
    assert.match(e.message, /Link App Account/);
    empty.tuya.stop();
  });

  it('decouverte : appareils du compte lie, type et categorie PSIM proposes, detecteur deja relie indique', async () => {
    const t = setup({ fetch: fakeFetch({ pages: true }).f });
    await assert.rejects(() => t.tuya.discover(), /Tuya n'est pas configure/);
    t.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET });
    t.db.prepare('INSERT INTO tuya_source (device_id, tuya_id) VALUES (?, ?)').run('D-01', DEV_A);
    const { devices } = await t.tuya.discover();
    assert.deepEqual(devices.map((d) => d.id), [DEV_A, 'b1b2c3d4e5f6a7b8c9d0e2', 'c1c2c3d4e5f6a7b8c9d0e3']);
    const smoke = devices[0]!;
    assert.equal(smoke.sensor, 'smoke');
    assert.equal(smoke.psimCategory, 'fire');
    assert.equal(smoke.qualified, true);
    assert.equal(smoke.linkedTo, 'D-01');
    const door = devices[1]!;
    assert.equal(door.sensor, 'door');
    assert.equal(door.psimCategory, 'intrusion');
    assert.equal(door.qualified, false);
    assert.equal(door.linkedTo, null);
    const plug = devices[2]!;
    assert.equal(plug.sensor, null, 'une prise n\'est pas un capteur pris en charge');
    assert.equal(plug.psimCategory, null);
    t.tuya.stop();

    const denied = setup({ fetch: fakeFetch({ list: 'denied' }).f });
    denied.tuya.saveAccount('admin', { accessId: ACCESS_ID, accessSecret: SECRET });
    await assert.rejects(() => denied.tuya.discover(), (e: Error & { status?: number }) => /permission refusee/.test(e.message));
    denied.tuya.stop();
  });
});
