import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { gzipSync } from 'node:zlib';
import { RELAY_ACK_PATH, RELAY_ACK_TTL_MS, RELAY_MAX_DONE, RELAY_PULL_PATH, RELAY_TOKEN_HEADER, ackSignature, deviceKeyHash, relayToken } from '../../portal/relayproto.ts';
import { resetThrottles } from '../../portal/server/accounts.ts';
import { rotateSiteKey } from '../../portal/server/admin.ts';
import { openPortalDb } from '../../portal/server/db.ts';
import { siteKey } from '../../portal/server/keys.ts';
import { addressKey, createRateLimiter } from '../../portal/server/ratelimit.ts';
import { RELAY_MAX_ACKS_PER_MIN, RELAY_MAX_PER_DEVICE, RELAY_MAX_PER_SITE, RELAY_MAX_PULLS_PER_MIN, RELAY_MAX_REFUSALS_PER_MIN, RELAY_PULL_BATCH, parseAck, parsePull, purgeRelayAcks } from '../../portal/server/relay.ts';
import { MAX_SKEW_MS, sign } from '../../server/portal.ts';
import { HOUR, MASTER, NOW, makeSummary, post, provision, startPortal } from './helpers.ts';
import type { Portal } from './helpers.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const MINUTE = 60_000;

// Valeurs factices, calculees HORS du module teste (Python hmac/hashlib et openssl dgst) ; les memes que dans docs/PORTAIL.md.
const VECTOR = {
  siteKey: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
  siteId: 'site-exemple',
  deviceId: 7,
  incidentId: 42,
  ts: 1767225600000,
  deviceKey: 'pad_7_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  keyHash: '0608c53734cc27070db45acc3f9b86bebbfe02d1d1c75ccef152f0050fdf4cd3',
  token: '9818e2758fd2f6806cc92023ce49295f00752c5626200332288fd6f98e8c8008',
  sig: '7c80dae1e51d5e7d311a5fe7f0ee92552039f6a060e2b7c84fad507363e930e6',
};

describe('relais : protocole', () => {
  it('le jeton, l empreinte et la signature sont ceux des vecteurs de test', () => {
    assert.equal(relayToken(VECTOR.siteKey, VECTOR.siteId, VECTOR.deviceId), VECTOR.token);
    assert.equal(deviceKeyHash(VECTOR.deviceKey), VECTOR.keyHash);
    assert.equal(ackSignature(VECTOR.keyHash, VECTOR.siteId, VECTOR.deviceId, VECTOR.incidentId, VECTOR.ts), VECTOR.sig);
    assert.deepEqual([RELAY_ACK_PATH, RELAY_PULL_PATH, RELAY_TOKEN_HEADER], ['/api/relay/ack', '/api/relay/pull', 'x-relay-token']);
  });

  it('la documentation porte exactement ces vecteurs', () => {
    const doc = readFileSync(join(ROOT, 'docs', 'PORTAIL.md'), 'utf8');
    for (const v of Object.values(VECTOR)) assert.ok(doc.includes(String(v)), String(v));
  });

  it('le module ne depend que de node:crypto : le PSIM peut l importer sans embarquer le portail', () => {
    const source = readFileSync(join(ROOT, 'portal', 'relayproto.ts'), 'utf8');
    assert.deepEqual([...source.matchAll(/\bfrom '([^']+)'/g)].map((m) => m[1]), ['node:crypto']);
  });
});

describe('relais : validation des corps', () => {
  const good = { siteId: 'site-a', deviceId: 7, incidentId: 42, ts: NOW, sig: 'a'.repeat(64) };
  const ack = (change: Record<string, unknown>) => parseAck(JSON.stringify({ ...good, ...change }));

  it('normalise les identifiants : nombre ou chaine decimale canonique', () => {
    assert.deepEqual(ack({}), good);
    assert.deepEqual(ack({ deviceId: '7', incidentId: '42' }), good);
    assert.deepEqual(ack({ champFutur: 'x' }), good, 'un champ inconnu est ignore et n est pas conserve');
  });

  it('refuse tout le reste', () => {
    for (const bad of ['07', '+7', '-7', ' 7', '7 ', '7.0', '7e0', '0x7', '', '0', '٧', '9007199254740992', '99999999999999999', 0, -7, 7.5, 2 ** 53, null, true, [7], ['7'], {}]) {
      assert.equal(ack({ deviceId: bad }), null, `deviceId ${JSON.stringify(bad)}`);
      assert.equal(ack({ incidentId: bad }), null, `incidentId ${JSON.stringify(bad)}`);
    }
    for (const bad of [String(NOW), 0, -1, NOW + 0.5, 2 ** 60, null]) assert.equal(ack({ ts: bad }), null, `ts ${JSON.stringify(bad)}`);
    for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(64)}\n`, 1, null]) assert.equal(ack({ sig: bad }), null, `sig ${JSON.stringify(bad)}`);
    for (const bad of ['', 'AB', 'Site-A', 'site a', 'site-a\n', 'x'.repeat(41), 1, null]) assert.equal(ack({ siteId: bad }), null, `siteId ${JSON.stringify(bad)}`);
    for (const field of Object.keys(good)) assert.equal(ack({ [field]: undefined }), null, `${field} absent`);
    for (const body of ['', '{', 'null', '[]', '"x"', '3']) assert.equal(parseAck(body), null, body);
  });

  it('releve : exactement la cle done, une liste bornee d entiers positifs', () => {
    assert.deepEqual(parsePull('{"done":[]}'), []);
    assert.deepEqual(parsePull('{"done":[3,1]}'), [3, 1]);
    assert.equal(parsePull(JSON.stringify({ done: Array.from({ length: RELAY_MAX_DONE }, (_, i) => i + 1) }))?.length, RELAY_MAX_DONE);
    assert.equal(parsePull(JSON.stringify({ done: Array.from({ length: RELAY_MAX_DONE + 1 }, (_, i) => i + 1) })), null);
    for (const body of ['', '{}', '[]', 'null', '{"done":null}', '{"done":{}}', '{"done":["1"]}', '{"done":[0]}', '{"done":[-1]}', '{"done":[1.5]}', '{"done":[null]}', '{"done":[9007199254740993]}', '{"done":[],"v":1}']) assert.equal(parsePull(body), null, body);
  });
});

describe('relais : limiteur', () => {
  it('compte par cle et par fenetre, et dit combien de temps attendre', () => {
    const l = createRateLimiter(2, 1000);
    assert.deepEqual([l.hit('a', 0), l.hit('a', 100), l.hit('a', 400), l.hit('b', 400)], [0, 0, 600, 0]);
    assert.equal(l.hit('a', 1000), 0, 'nouvelle fenetre');
    assert.equal(l.hit('a', -5000), 0, 'une horloge qui recule ne bloque personne');
  });

  it('a une memoire bornee, quel que soit le nombre d adresses', () => {
    const l = createRateLimiter(1, 1000, 100);
    for (let i = 0; i < 10_000; i++) l.hit(`ip-${i}`, 0);
    assert.equal(l.size(), 100);
    assert.ok(l.hit('ip-9999', 0) > 0, 'les plus recentes sont gardees');
  });

  it('regroupe une IPv6 par /64 et reconnait une IPv4 ecrite en IPv6', () => {
    assert.equal(addressKey('203.0.113.9'), '203.0.113.9');
    assert.equal(addressKey('::ffff:203.0.113.9'), '203.0.113.9');
    assert.equal(addressKey('2001:db8:0:1:aaaa::1'), addressKey('2001:0DB8::1:bbbb:0:0:2'));
    assert.notEqual(addressKey('2001:db8:0:1::1'), addressKey('2001:db8:0:2::1'));
    assert.equal(addressKey('fe80::1%eth0'), addressKey('fe80::2'));
    assert.equal(addressKey('::1'), '0:0:0:0::/64');
    assert.equal(addressKey(undefined), '?');
    assert.ok(addressKey('x'.repeat(10_000)).length <= 64);
  });
});

describe('relais : routes', () => {
  let portal: Portal;
  let logs: string[];
  const key = (siteId: string, version = 1) => siteKey(MASTER, siteId, version);
  const deviceKey = (deviceId: number) => `pad_${deviceId}_${'E'.repeat(43)}`;

  beforeEach(async () => {
    logs = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, level, (...args: unknown[]) => void logs.push(args.map((a) => (a instanceof Error ? String(a.stack) : typeof a === 'string' ? a : JSON.stringify(a))).join(' ')));
    resetThrottles();
    portal = await startPortal();
    provision(portal.db, 'Client A', 'site-a', 'Entrepôt A');
    provision(portal.db, 'Client B', 'site-b', 'Entrepôt B');
    provision(portal.db, 'Client A', 'site-off', 'Site coupé');
    portal.db.prepare("UPDATE site SET active = 0 WHERE id = 'site-off'").run();
  });
  afterEach(async () => {
    await portal.close();
    mock.restoreAll();
  });

  interface AckOptions {
    siteId?: string;
    deviceId?: number;
    incidentId?: number;
    ts?: number;
    sig?: string;
    token?: string | null;
    raw?: string | Buffer;
    headers?: Record<string, string>;
  }
  /** Ce que fait l'appli, ecrit ICI a partir du contrat (et non avec le module du portail). */
  async function ack(o: AckOptions = {}): Promise<{ status: number; json: any; text: string; headers: Headers }> {
    const { siteId = 'site-a', deviceId = 7, incidentId = 42, ts = portal.now() } = o;
    const keyHash = createHash('sha256').update(deviceKey(deviceId)).digest('hex');
    const sig = o.sig ?? createHmac('sha256', keyHash).update(`ack\n${siteId}\n${deviceId}\n${incidentId}\n${ts}`).digest('hex');
    const token = o.token === undefined ? createHmac('sha256', key(siteId)).update(`relay\n${siteId}\n${deviceId}`).digest('hex') : o.token;
    const res = await fetch(`${portal.base}/api/relay/ack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token === null ? {} : { 'X-Relay-Token': token }), ...o.headers },
      body: (o.raw ?? JSON.stringify({ siteId, deviceId, incidentId, ts, sig })) as string,
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text), text, headers: res.headers };
  }

  interface PullOptions {
    siteId?: string;
    done?: number[];
    body?: string;
    key?: string;
    timestamp?: number;
    path?: string;
  }
  async function pull(o: PullOptions = {}): Promise<{ status: number; json: any; text: string; headers: Headers }> {
    const { siteId = 'site-a', timestamp = portal.now() } = o;
    const body = o.body ?? JSON.stringify({ done: o.done ?? [] });
    const res = await fetch(`${portal.base}${o.path ?? '/api/relay/pull'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-psim-site': siteId, 'x-psim-timestamp': String(timestamp), 'x-psim-signature': sign(o.key ?? key(siteId), siteId, timestamp, body) },
      body,
    });
    const text = await res.text();
    return { status: res.status, json: JSON.parse(text), text, headers: res.headers };
  }

  const rows = () => portal.db.prepare('SELECT * FROM relay_ack ORDER BY id').all() as { id: number; site_id: string; device_id: number; incident_id: number; ts: number; sig: string }[];
  const fill = (siteId: string, deviceId: number, n: number, ts = NOW) => {
    const insert = portal.db.prepare('INSERT INTO relay_ack (site_id, device_id, incident_id, ts, sig) VALUES (?, ?, ?, ?, ?)');
    for (let i = 1; i <= n; i++) insert.run(siteId, deviceId, i, ts, 'f'.repeat(64));
  };

  it('de bout en bout : confirmer, relever, marquer traite', async () => {
    const sent = await ack();
    assert.equal(sent.status, 202);
    assert.deepEqual(sent.json, { status: 'queued' });

    const first = await pull();
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('cache-control'), 'no-store');
    assert.equal(first.json.acks.length, 1);
    const { id, ...content } = first.json.acks[0];
    assert.ok(Number.isSafeInteger(id));
    assert.deepEqual(content, { deviceId: 7, incidentId: 42, ts: NOW, sig: ackSignature(deviceKeyHash(deviceKey(7)), 'site-a', 7, 42, NOW) });

    assert.deepEqual((await pull()).json, first.json, 'tant que le PSIM n a pas repondu « done », elle lui est remise');
    assert.deepEqual((await pull({ done: [id] })).json, { acks: [] });
    assert.deepEqual(rows(), []);
  });

  it('accepte les identifiants en chaines (champs FCM) et rend des nombres ; les deux ecritures sont la meme confirmation', async () => {
    const sig = 'b'.repeat(64);
    assert.equal((await ack({ raw: JSON.stringify({ siteId: 'site-a', deviceId: '7', incidentId: '42', ts: NOW, sig }) })).status, 202);
    assert.equal((await ack({ sig })).status, 202);
    const { acks } = (await pull()).json;
    assert.equal(acks.length, 1);
    assert.deepEqual([acks[0].deviceId, acks[0].incidentId], [7, 42]);
  });

  it('jeton absent, faux, d un autre appareil ou d un autre site, site inconnu ou desactive : exactement la meme reponse', async () => {
    const answers = [
      await ack({ token: null }),
      await ack({ token: 'x' }),
      await ack({ token: '0'.repeat(64) }),
      await ack({ token: relayToken(key('site-a'), 'site-a', 8) }),
      await ack({ token: relayToken(key('site-b'), 'site-b', 7) }),
      await ack({ token: relayToken(key('site-b'), 'site-a', 7) }),
      await ack({ siteId: 'site-inconnu' }),
      await ack({ siteId: 'site-off' }),
    ];
    for (const r of answers) {
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, { error: 'refuse' });
    }
    assert.deepEqual(rows(), []);
  });

  it('une rotation de la cle du site annule les jetons deja distribues', async () => {
    assert.equal((await ack()).status, 202);
    rotateSiteKey(portal.db, 'site-a', NOW);
    assert.equal((await ack({ incidentId: 43 })).status, 401);
    assert.equal((await ack({ incidentId: 43, token: relayToken(key('site-a', 2), 'site-a', 7) })).status, 202);
  });

  it('corps trop gros, compresse ou mal forme : refuse, sans trace de pile ni echo', async () => {
    const big = JSON.stringify({ siteId: 'site-a', deviceId: 7, incidentId: 42, ts: NOW, sig: 'a'.repeat(64), note: 'MARQUEUR'.repeat(200) });
    const answers: [number, Awaited<ReturnType<typeof ack>>][] = [
      [413, await ack({ raw: big })],
      [415, await ack({ raw: gzipSync(big), headers: { 'content-encoding': 'gzip' } })],
      [400, await ack({ raw: '{"MARQUEUR' })],
      [400, await ack({ raw: '' })],
      [400, await ack({ raw: JSON.stringify({ siteId: 'MARQUEUR', deviceId: 7, incidentId: 42, ts: NOW, sig: 'a'.repeat(64) }) })],
      [413, await pull({ body: JSON.stringify({ done: [], x: 'MARQUEUR'.repeat(3000) }) })],
    ];
    for (const [status, r] of answers) {
      assert.equal(r.status, status, r.text);
      assert.deepEqual(Object.keys(r.json), ['error']);
      assert.doesNotMatch(r.text, /MARQUEUR|node_modules|\.ts:|JSON/);
    }
    assert.deepEqual(rows(), []);
  });

  it('confirmation datee hors limites : refusee avec une explication', async () => {
    for (const ts of [NOW - RELAY_ACK_TTL_MS, NOW + MAX_SKEW_MS + 1]) {
      const r = await ack({ ts });
      assert.equal(r.status, 400);
      assert.match(r.json.error, /horloge/);
    }
    assert.equal((await ack({ ts: NOW - RELAY_ACK_TTL_MS + 1 })).status, 202);
    assert.equal((await ack({ ts: NOW + MAX_SKEW_MS })).status, 202);
  });

  it('un renvoi identique est idempotent', async () => {
    for (let i = 0; i < 3; i++) assert.deepEqual([(await ack()).status, rows().length], [202, 1]);
  });

  it('une fausse confirmation n ecrase pas la vraie et ne prend pas sa place, dans un ordre comme dans l autre', async () => {
    const real = ackSignature(deviceKeyHash(deviceKey(7)), 'site-a', 7, 42, NOW);
    await ack({ sig: '0'.repeat(64) });
    await ack();
    await ack({ sig: '1'.repeat(64) });
    assert.deepEqual((await pull()).json.acks.map((a: { sig: string }) => a.sig), ['0'.repeat(64), real, '1'.repeat(64)]);
  });

  it('plafond par appareil : la nouvelle est refusee, rien n est evince, les autres appareils passent', async () => {
    fill('site-a', 7, RELAY_MAX_PER_DEVICE - 1);
    assert.equal((await ack({ incidentId: 900 })).status, 202, 'la derniere place');
    const before = rows();
    const refused = await ack({ incidentId: 901 });
    assert.equal(refused.status, 429);
    assert.match(refused.json.error, /en attente/);
    assert.deepEqual(rows(), before);
    assert.equal((await ack({ incidentId: 900 })).status, 202, 'renvoi identique, meme au plafond');
    assert.equal((await ack({ deviceId: 8 })).status, 202);
    assert.equal((await ack({ siteId: 'site-b' })).status, 202, 'le meme numero d appareil sur un autre site');
    assert.equal((await pull({ done: [before[0].id] })).status, 200);
    assert.equal((await ack({ incidentId: 901 })).status, 202, 'une place liberee est utilisable');
  });

  it('plafond par site : refuse sans rien evincer, et un seul appareil ne peut pas le remplir', async () => {
    assert.ok(RELAY_MAX_PER_SITE >= 50 * RELAY_MAX_PER_DEVICE);
    for (let d = 100; d < 100 + RELAY_MAX_PER_SITE / RELAY_MAX_PER_DEVICE; d++) fill('site-a', d, RELAY_MAX_PER_DEVICE);
    const before = rows();
    assert.equal(before.length, RELAY_MAX_PER_SITE);
    assert.equal((await ack()).status, 429);
    assert.deepEqual(rows(), before);
    assert.equal((await ack({ siteId: 'site-b' })).status, 202, 'la file d un site ne gene pas les autres');
  });

  it('une file longue est remise par lots, sans rien perdre', async () => {
    for (let d = 1; d <= 15; d++) fill('site-a', d, RELAY_MAX_PER_DEVICE);
    const seen: number[] = [];
    let done: number[] = [];
    for (let i = 0; i < 3; i++) {
      const { acks } = (await pull({ done })).json as { acks: { id: number }[] };
      assert.ok(acks.length <= RELAY_PULL_BATCH && RELAY_PULL_BATCH <= RELAY_MAX_DONE);
      seen.push(...(done = acks.map((a) => a.id)));
    }
    assert.equal(new Set(seen).size, 15 * RELAY_MAX_PER_DEVICE);
    assert.equal(done.length, 0);
  });

  it('expire au bout de 24 h : plus remise ni comptee, puis purgee avec une trace', async () => {
    fill('site-a', 7, RELAY_MAX_PER_DEVICE);
    portal.setNow(NOW + RELAY_ACK_TTL_MS - 1);
    assert.equal((await pull()).json.acks.length, RELAY_MAX_PER_DEVICE);
    portal.setNow(NOW + RELAY_ACK_TTL_MS);
    assert.deepEqual((await pull()).json.acks, []);

    purgeRelayAcks(portal.db, portal.now());
    assert.deepEqual(rows(), []);
    const audit = portal.db.prepare("SELECT actor, details FROM audit WHERE action = 'relay_ack_expired'").all() as { actor: string; details: string }[];
    assert.equal(audit.length, 1);
    assert.match(audit[0].details, new RegExp(`site-a : ${RELAY_MAX_PER_DEVICE} `));
    purgeRelayAcks(portal.db, portal.now());
    assert.equal((portal.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'relay_ack_expired'").get() as { n: number }).n, 1, 'rien a purger, rien a noter');

    fill('site-a', 7, RELAY_MAX_PER_DEVICE);
    assert.equal((await ack()).status, 202, 'une confirmation perimee n occupe plus de place');
    assert.equal(rows().length, 1, 'les perimees sont retirees au depot');
  });

  it('les bornes portent sur les lignes stockees, meme avec des heures presque perimees', async () => {
    const stored = (siteId: string, deviceId?: number) =>
      (portal.db.prepare('SELECT COUNT(*) AS n FROM relay_ack WHERE site_id = ? AND device_id = COALESCE(?, device_id)').get(siteId, deviceId ?? null) as { n: number }).n;
    const audits = () => (portal.db.prepare('SELECT COUNT(*) AS n FROM audit').get() as { n: number }).n;
    const auditsBefore = audits();
    // Lignes perimees d'un autre site : un depot sur site-a ne doit pas y toucher.
    fill('site-b', 7, 3, NOW - RELAY_ACK_TTL_MS);

    const almost = NOW - RELAY_ACK_TTL_MS + 1000;
    for (let i = 1; i <= RELAY_MAX_PER_DEVICE; i++) assert.equal((await ack({ incidentId: i, ts: almost })).status, 202);
    // Nouvelle fenetre du limiteur de debit, et les premieres confirmations sont perimees.
    portal.setNow(NOW + MINUTE);
    for (let i = 1; i <= RELAY_MAX_PER_DEVICE; i++) {
      assert.equal((await ack({ incidentId: 100 + i })).status, 202);
      assert.ok(stored('site-a', 7) <= RELAY_MAX_PER_DEVICE, `${stored('site-a', 7)} lignes stockees pour un appareil`);
    }
    assert.equal((await ack({ incidentId: 999 })).status, 429);
    assert.equal(stored('site-a', 7), RELAY_MAX_PER_DEVICE);

    for (let d = 100; d < 99 + RELAY_MAX_PER_SITE / RELAY_MAX_PER_DEVICE; d++) fill('site-a', d, RELAY_MAX_PER_DEVICE, portal.now() - RELAY_ACK_TTL_MS + 1000);
    assert.equal(stored('site-a'), RELAY_MAX_PER_SITE);
    assert.equal((await ack({ deviceId: 8 })).status, 429, 'encore valides : rien n est evince');
    assert.equal(stored('site-a'), RELAY_MAX_PER_SITE);
    portal.setNow(NOW + 2 * MINUTE);
    assert.equal((await ack({ deviceId: 8 })).status, 202);
    assert.ok(stored('site-a') <= RELAY_MAX_PER_SITE, `${stored('site-a')} lignes stockees pour un site`);
    assert.equal(stored('site-a'), RELAY_MAX_PER_DEVICE + 1);

    assert.equal(stored('site-b'), 3, 'les lignes d un autre site restent');
    assert.equal(audits(), auditsBefore, 'un depot n ecrit aucune ligne d audit');
  });

  it('les confirmations disparaissent avec leur site', async () => {
    await ack();
    await ack({ siteId: 'site-b' });
    portal.db.prepare("DELETE FROM site WHERE id = 'site-a'").run();
    assert.deepEqual(rows().map((r) => r.site_id), ['site-b']);
  });

  it('chaque site ne releve et ne supprime que ses propres confirmations', async () => {
    await ack();
    await ack({ siteId: 'site-b' });
    const [a, b] = rows();
    assert.deepEqual((await pull({ siteId: 'site-b', done: [a.id] })).json.acks.map((x: { id: number }) => x.id), [b.id]);
    assert.equal(rows().length, 2, 'le done du site B n a rien retire au site A');
    assert.deepEqual((await pull({ done: [a.id, b.id] })).json.acks, []);
    assert.deepEqual(rows().map((r) => r.site_id), ['site-b']);
  });

  it('un done rejoue ne supprime pas une confirmation arrivee depuis : les identifiants ne resservent jamais', async () => {
    await ack();
    const old = rows()[0].id;
    await pull({ done: [old] });
    assert.deepEqual(rows(), []);
    await ack({ incidentId: 43 });
    assert.ok(rows()[0].id > old);
    assert.equal((await pull({ done: [old] })).json.acks.length, 1);
  });

  it('releve mal signee, d un site inconnu ou desactive, ou rejouee hors fenetre : refusee, rien n est supprime', async () => {
    await ack();
    const done = [rows()[0].id];
    for (const r of [await pull({ done, key: key('site-b') }), await pull({ done, siteId: 'site-inconnu' }), await pull({ done, siteId: 'site-off' })]) {
      assert.equal(r.status, 401);
      assert.deepEqual(r.json, { error: 'refuse' });
    }
    for (const timestamp of [NOW - MAX_SKEW_MS - 1, NOW + MAX_SKEW_MS + 1]) {
      const r = await pull({ done, timestamp });
      assert.equal(r.status, 401);
      assert.match(r.json.error, /horloge/);
    }
    assert.equal(rows().length, 1);
  });

  it('un envoi d ingest capture ne sert a rien ici, et inversement', async () => {
    await ack();
    const summary = JSON.stringify(makeSummary('site-a'));
    assert.equal((await post(portal, { body: summary })).status, 200, 'le meme envoi est bon pour l ingest');
    const small = JSON.stringify({ v: 1, siteId: 'site-a', done: [rows()[0].id] });
    for (const body of [summary, small]) {
      const r = await pull({ body });
      assert.ok(r.status === 400 || r.status === 413, String(r.status));
      assert.equal(r.json.acks, undefined);
    }
    assert.equal(rows().length, 1);
    assert.equal((await pull({ path: '/api/ingest' })).status, 400, 'une releve presentee a l ingest');
  });

  it('debit : au-dela du plafond de refus, 429 ; mais un appareil legitime a la meme adresse passe toujours', async () => {
    const bad = { token: '0'.repeat(64) };
    for (let i = 0; i < RELAY_MAX_REFUSALS_PER_MIN; i++) assert.equal((await ack(bad)).status, 401);
    const limited = await ack(bad);
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) > 0);
    assert.equal((await ack({ raw: '{' })).status, 429, 'toute demande refusee compte, quelle que soit la raison');
    assert.equal((await ack()).status, 202, 'le tiers n a pas bloque l appareil legitime');
    assert.equal((await pull()).status, 200);
    assert.equal((await pull({ key: 'x'.repeat(64) })).status, 401, 'compteur separe pour la releve');
    assert.equal((await post(portal, { body: '{}' })).status, 400, 'ni l ingest');
    portal.setNow(NOW + MINUTE);
    assert.equal((await ack(bad)).status, 401, 'nouvelle fenetre');
  });

  it('debit : la releve a le meme plafond de refus, et un PSIM en regle n en souffre pas', async () => {
    for (let i = 0; i < RELAY_MAX_REFUSALS_PER_MIN; i++) assert.equal((await pull({ key: 'x'.repeat(64) })).status, 401);
    assert.equal((await pull({ key: 'x'.repeat(64) })).status, 429);
    assert.equal((await pull()).status, 200);
  });

  it('debit : un appareil ou un site authentifie est borne, sans gener les autres', async () => {
    for (let i = 0; i < RELAY_MAX_ACKS_PER_MIN; i++) assert.equal((await ack()).status, 202);
    assert.equal((await ack()).status, 429);
    assert.equal((await ack({ deviceId: 8 })).status, 202);
    for (let i = 0; i < RELAY_MAX_PULLS_PER_MIN; i++) assert.equal((await pull()).status, 200);
    assert.equal((await pull()).status, 429);
    assert.equal((await pull({ siteId: 'site-b' })).status, 200);
  });

  it('journaux : ni jeton ni signature ; un flot de refus n ecrit ni en base ni a chaque demande', async () => {
    const token = relayToken(key('site-a'), 'site-a', 7);
    const sig = ackSignature(deviceKeyHash(deviceKey(7)), 'site-a', 7, 42, NOW);
    const fakeToken = 'c'.repeat(64);
    const fakeSig = 'd'.repeat(64);
    await ack();
    const pullSignature = sign(key('site-a'), 'site-a', NOW, '{"done":[]}');
    await pull();
    assert.ok(logs.some((l) => /site-a.*appareil 7.*incident 42/.test(l)), 'la confirmation acceptee laisse une trace');

    const changes = () => (portal.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const before = changes();
    const linesBefore = logs.length;
    for (let i = 0; i < 100; i++) await ack({ token: fakeToken, sig: fakeSig, siteId: i % 2 ? 'site-a' : `site-${i}` });
    await ack({ raw: 'x'.repeat(5000) });
    await pull({ key: 'x'.repeat(64) });
    assert.equal(changes(), before, 'aucune ecriture en base');
    assert.ok(logs.length - linesBefore <= 2, 'une ligne par route et par minute au plus');

    // Une panne interne passe par le journal des erreurs : elle ne doit rien reveler non plus.
    portal.db.exec('ALTER TABLE relay_ack RENAME TO relay_ack_absente');
    const broken = await ack({ incidentId: 43 });
    assert.equal(broken.status, 500);
    assert.deepEqual(broken.json, { error: 'Erreur interne' });
    portal.db.exec('ALTER TABLE relay_ack_absente RENAME TO relay_ack');
    portal.setNow(NOW + 2 * RELAY_ACK_TTL_MS);
    purgeRelayAcks(portal.db, portal.now());

    const journal = `${logs.join('\n')}\n${JSON.stringify(portal.db.prepare('SELECT * FROM audit').all())}`;
    assert.match(journal, /relay_ack_expired/);
    for (const secret of [token, sig, fakeToken, fakeSig, pullSignature, key('site-a'), deviceKey(7)]) assert.ok(!journal.includes(secret));
  });
});

describe('relais : portail reel', () => {
  it('main.ts purge les confirmations perimees des le demarrage, dans une base existante', { timeout: 30_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'portail-relais-'));
    const file = join(dir, 'portal.db');
    const db = openPortalDb(file);
    provision(db, 'Client A', 'site-a', 'Entrepôt A');
    const insert = db.prepare('INSERT INTO relay_ack (site_id, device_id, incident_id, ts, sig) VALUES (?, ?, ?, ?, ?)');
    insert.run('site-a', 7, 1, Date.now() - 25 * HOUR, 'f'.repeat(64));
    insert.run('site-a', 7, 2, Date.now() - HOUR, 'f'.repeat(64));
    db.close();

    // Port libre choisi par le systeme : PORTAL_PORT n'accepte pas 0.
    const port = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const child = spawn(process.execPath, [join(ROOT, 'portal', 'server', 'main.ts')], {
      env: { ...process.env, PORTAL_ENV: 'test', PORTAL_HOST: '127.0.0.1', PORTAL_PORT: String(port), PORTAL_DATA_DIR: dir, PORTAL_MASTER_KEY: MASTER.toString('hex'), PORTAL_TRUST_PROXY: '', PORTAL_COOKIE_SECURE: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => child.once('exit', resolve));
    try {
      await new Promise<void>((resolve, reject) => {
        let out = '';
        const read = (chunk: Buffer) => {
          out += chunk;
          if (out.includes('[portail] http://')) resolve();
        };
        child.stdout.on('data', read);
        child.stderr.on('data', read);
        child.once('exit', () => reject(new Error(`le portail s'est arrete : ${out}`)));
      });
    } finally {
      child.kill();
      await exited;
    }
    const after = openPortalDb(file);
    assert.deepEqual((after.prepare('SELECT incident_id FROM relay_ack').all() as { incident_id: number }[]).map((r) => r.incident_id), [2]);
    after.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
