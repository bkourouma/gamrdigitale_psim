/**
 * Application d'alerte : appairage, cle d'appareil, portee par zones, acquittement, canal de notification et envoi par Google
 * (faux client). Les routes passent par un vrai serveur HTTP local, avec l'administration sous une garde de test ; la matrice
 * d'autorisations contre le vrai PSIM est dans test/e2e-attack.test.ts.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { countAlertDevices, createAlertDevices } from '../server/alertdevices.ts';
import type { FcmClient } from '../server/fcm.ts';
import { openDb } from '../server/db.ts';
import { PsimError, createEngine } from '../server/engine.ts';
import { createNotifier } from '../server/notifications.ts';
import type { Channel, Kind, Level, Message, Scope } from '../server/notifications.ts';
import { seedDemo } from '../server/seed.ts';
import type { MountContext } from '../server/types.ts';
import { createUser } from '../server/auth.ts';
import { ADMIN_ONLY_DETAILS } from '../server/visibility.ts';

const T0 = 1_800_000_000_000;
const S = 1000;
const MIN = 60 * S;
const PUBLIC_CONFIG = { projectId: 'projet-essai', appId: '1:2:android:3', apiKey: 'cle-publique-essai', senderId: '42' };
/** La seule « session » de ce serveur de test. */
const ADMIN = { 'X-Test-Admin': '1' };

interface FakeFcm extends FcmClient {
  sent: { token: string; data: Record<string, string> }[];
  /** Comportement du prochain envoi. */
  fail: ((token: string) => unknown) | null;
}

function fakeFcm(): FakeFcm {
  const client: FakeFcm = {
    publicConfig: PUBLIC_CONFIG,
    sent: [],
    fail: null,
    async send(token, data) {
      const error = client.fail?.(token);
      if (error) throw error;
      client.sent.push({ token, data });
    },
  };
  return client;
}

const servers: Server[] = [];
after(() => {
  for (const s of servers) s.close();
});
let nextIp = 1;

interface Reply {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/** `db` et `clock` : ceux d'un premier montage, pour simuler un redemarrage du PSIM sur la meme base. */
async function setup(opts: { fcm?: FakeFcm; publicUrl?: string; others?: Channel[]; db?: ReturnType<typeof openDb>; clock?: { t: number } } = {}) {
  const db = opts.db ?? openDb(':memory:');
  if (!opts.db) {
    seedDemo(db, mkdtempSync(join(tmpdir(), 'psim-alerte-')), join(import.meta.dirname, '..', 'seed'));
    createUser(db, 'oscar', 'operator', 'Mot-de-passe-oscar-1', T0);
  }
  const clock = opts.clock ?? { t: T0 };
  const engine = createEngine(db, () => {}, () => clock.t, { confirmWindowMs: 0 });
  const devices = createAlertDevices({
    db,
    audit: (actor, action, ref) => engine.audit(actor, action, ref),
    engine: () => engine,
    fcm: opts.fcm ?? null,
    publicUrl: opts.publicUrl ?? 'https://psim.test:3443',
    now: () => clock.t,
  });
  const notifier = createNotifier({
    db,
    engine,
    channels: [...(opts.others ?? []), devices.channel],
    now: () => clock.t,
    escalateAfterMs: 180 * S,
    reminderMs: 300 * S,
    maxReminders: 2,
    retryDelaysMs: [0, 0],
  });

  const app = express();
  app.set('trust proxy', true);
  const ctx = {
    adminOnly: (req: Request, res: Response, next: NextFunction) => (req.headers['x-test-admin'] === '1' ? next() : void res.status(401).json({ error: 'Non authentifie' })),
    actorOf: () => 'admin',
    json: (limit: string) => express.json({ limit }),
    originOf: (req: Request) => (opts.publicUrl === '' ? `http://${req.headers.host}` : (opts.publicUrl ?? 'https://psim.test:3443')),
  } as unknown as MountContext;
  devices.mount(app, ctx);
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof PsimError) return void res.status(err.status).json({ error: err.message });
    const code = (err as { status?: number }).status;
    res.status(code && code < 500 ? code : 500).json({ error: String(err) });
  });
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, opt: { key?: string; json?: unknown; headers?: Record<string, string> } = {}): Promise<Reply> {
    const res = await fetch(base + path, {
      method,
      headers: { ...(opt.json !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opt.key ? { Authorization: `Bearer ${opt.key}` } : {}), ...opt.headers },
      body: opt.json !== undefined ? JSON.stringify(opt.json) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const adminCall = (method: string, path: string, json?: unknown) => call(method, path, { json, headers: ADMIN });
  const pair = (code: unknown, platform: unknown = 'android', ip = `10.1.0.${nextIp++}`) => call('POST', '/api/alert/pair', { json: { code, platform }, headers: { 'X-Forwarded-For': ip } });
  /** Un appareil cree et appaire. */
  const device = async (label: string, extra: { level?: Level; zones?: string[] | null; platform?: string } = {}) => {
    const created = await adminCall('POST', '/api/alert-devices', { label, level: 1, zones: null, platform: 'android', ...extra });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const paired = await pair(created.body.pairCode, extra.platform ?? 'android');
    assert.equal(paired.status, 200, JSON.stringify(paired.body));
    return { id: paired.body.deviceId as number, key: paired.body.deviceKey as string, code: created.body.pairCode as string, url: `/api/alert-devices/${paired.body.deviceId}` };
  };
  const alarms = async (key: string) => (await call('GET', '/api/alert/alarms', { key })).body;
  const alarm = (detector: string) => {
    engine.handleDetectorMessage(detector, { state: 'alarm' });
    return engine.getSnapshot().incidents.find((i) => i.detectorId === detector && i.status !== 'closed')!;
  };
  const auditRows = () => db.prepare('SELECT actor, action, details, incident_id FROM audit_log ORDER BY id').all() as { actor: string; action: string; details: string | null; incident_id: number | null }[];
  const log = () => db.prepare("SELECT kind, recipient, level, status, error FROM notification_log WHERE channel = 'app' ORDER BY id").all() as { kind: string; recipient: string; level: number; status: string; error: string | null }[];
  return { db, clock, engine, devices, notifier, call, adminCall, pair, device, alarms, alarm, auditRows, log };
}

const message = (kind: Kind, incidentId: number | null, extra: Partial<Message> = {}): Message => ({ kind, incidentId, subject: '[PSIM] ALARME - Detecteur atelier', text: 'Zone : Atelier', data: {}, ...extra });

describe("application d'alerte : administration", () => {
  it('cree un appareil : code unique, adresse, QR, et aucun secret dans la liste', async () => {
    const t = await setup();
    const r = await t.adminCall('POST', '/api/alert-devices', { label: '  Téléphone   de garde ', level: 2, zones: ['atelier', 'Atelier'], platform: 'android' });
    assert.equal(r.status, 201);
    assert.match(r.body.pairCode, /^[A-Z2-7]{10}$/);
    assert.equal(r.body.pairUrl, `psimalerte://pair?url=${encodeURIComponent('https://psim.test:3443')}&code=${r.body.pairCode}`);
    assert.equal(r.body.expiresAt, T0 + 15 * MIN);
    assert.match(r.body.qrSvg, /^<svg/);
    assert.equal(r.body.urlWarning, null);
    const expected = { id: 1, label: 'Téléphone de garde', level: 2, zones: ['Atelier'], platform: 'android', active: true, createdAt: T0, lastSeenAt: null, paired: false, pairExpiresAt: T0 + 15 * MIN, push: false };
    assert.deepEqual(r.body.device, expected, 'zone ramenee a son ecriture exacte');
    assert.deepEqual((await t.adminCall('GET', '/api/alert-devices')).body, [expected]);
    const row = t.db.prepare('SELECT pair_hash FROM alert_device').get() as { pair_hash: string };
    assert.equal(row.pair_hash, createHash('sha256').update(r.body.pairCode).digest('hex'), 'seule l empreinte du code est gardee');
  });

  it('avertit quand le telephone ne pourra pas joindre l adresse', async () => {
    const body = { label: 'A', level: 1, zones: null, platform: 'android' };
    for (const url of ['http://localhost:3000', 'https://127.0.0.1:3000', 'https://[::1]:3000']) {
      const t = await setup({ publicUrl: url });
      assert.match((await t.adminCall('POST', '/api/alert-devices', body)).body.urlWarning, /téléphone ne pourra pas la joindre/, url);
    }
    const t = await setup({ publicUrl: '' });
    const r = await t.adminCall('POST', '/api/alert-devices', body);
    assert.match(r.body.urlWarning, /PSIM_PUBLIC_URL/);
    assert.match(r.body.pairUrl, /url=http%3A%2F%2F127\.0\.0\.1%3A\d+&code=/, "a defaut, l'adresse de la requete");
  });

  it('refuse les saisies invalides, et un libelle qui designerait quelqu un d autre au journal', async () => {
    const t = await setup();
    const good = { label: 'Garde', level: 1, zones: null, platform: 'android' };
    const post = async (patch: object) => (await t.adminCall('POST', '/api/alert-devices', { ...good, ...patch })).status;
    for (const bad of [{ label: '' }, { label: 'x'.repeat(81) }, { label: 'a\u202eb' }, { label: 5 }, { level: 3 }, { level: '1' }, { zones: [] }, { zones: 'Atelier' }, { zones: ['Nulle part'] }, { zones: [null] }, { platform: 'ios' }]) {
      assert.equal(await post(bad), 400, JSON.stringify(bad));
    }
    for (const label of ['oscar', 'OSCAR', 'systeme', 'Système']) assert.equal(await post({ label }), 409, label);
    assert.equal(t.devices.list().length, 0);
    assert.equal(await post({}), 201);
    assert.equal(await post({ label: 'GARDÉ' }), 409, 'unique parmi les appareils');
    assert.equal((await t.adminCall('PATCH', '/api/alert-devices/1', { label: 'oscar' })).status, 409);
    for (let i = 2; i <= 100; i++) t.devices.create('admin', { ...good, label: `Poste ${i}` });
    assert.equal(await post({ label: 'De trop' }), 409, 'plafond');
  });

  it('modifie, et ne change rien si une valeur est refusee ; 404 si inconnu', async () => {
    const t = await setup();
    await t.device('Garde');
    assert.equal((await t.adminCall('PATCH', '/api/alert-devices/1', { level: 2, zones: [] })).status, 400);
    assert.equal(t.devices.list()[0].level, 1, 'rien ecrit');
    const r = await t.adminCall('PATCH', '/api/alert-devices/1', { label: 'Garde de nuit', level: 2, zones: ['Atelier'], active: false });
    assert.deepEqual([r.body.label, r.body.level, r.body.zones, r.body.active], ['Garde de nuit', 2, ['Atelier'], false]);
    assert.deepEqual((await t.adminCall('PATCH', '/api/alert-devices/1', { zones: null })).body.zones, null);
    const before = t.auditRows().length;
    assert.equal((await t.adminCall('PATCH', '/api/alert-devices/1', {})).status, 200);
    assert.equal(t.auditRows().length, before, 'sans changement, rien au journal');
    for (const id of ['9', 'x', '-1', '1e3']) {
      assert.equal((await t.adminCall('PATCH', `/api/alert-devices/${id}`, {})).status, 404, id);
      assert.equal((await t.adminCall('DELETE', `/api/alert-devices/${id}`)).status, 404, id);
      assert.equal((await t.adminCall('POST', `/api/alert-devices/${id}/test`)).status, 404, id);
    }
  });
});

describe("application d'alerte : appairage et cle", () => {
  it('echange le code contre une cle, une seule fois ; la plate-forme de l application est retenue', async () => {
    const t = await setup();
    const { body } = await t.adminCall('POST', '/api/alert-devices', { label: 'Poste', level: 1, zones: null, platform: 'android' });
    assert.equal((await t.pair(body.pairCode, 'ios')).status, 400, 'plate-forme refusee : code non consomme');
    const r = await t.pair(` ${body.pairCode.toLowerCase().slice(0, 5)}-${body.pairCode.slice(5)} `, 'windows');
    assert.equal(r.status, 200);
    assert.match(r.body.deviceKey, /^pad_1_[A-Za-z0-9_-]{43}$/);
    assert.deepEqual([r.body.deviceId, r.body.label, typeof r.body.siteName], [1, 'Poste', 'string']);
    const row = t.db.prepare('SELECT * FROM alert_device').get() as Record<string, unknown>;
    assert.equal(row.key_hash, createHash('sha256').update(r.body.deviceKey).digest('hex'));
    assert.deepEqual([row.pair_hash, row.pair_expires_at, row.platform], [null, null, 'windows']);
    assert.equal((await t.pair(body.pairCode)).status, 401, 'usage unique');
  });

  it('deux appairages simultanes : un seul reussit', async () => {
    const t = await setup();
    const { body } = await t.adminCall('POST', '/api/alert-devices', { label: 'Poste', level: 1, zones: null, platform: 'android' });
    const results = await Promise.all([t.pair(body.pairCode), t.pair(body.pairCode), t.pair(body.pairCode)]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 401, 401]);
  });

  it('refuse un code expire, faux, ou celui d un appareil suspendu ou revoque', async () => {
    const t = await setup();
    const create = async (label: string) => (await t.adminCall('POST', '/api/alert-devices', { label, level: 1, zones: null, platform: 'android' })).body;
    const late = await create('A');
    t.clock.t += 15 * MIN + 1;
    assert.equal((await t.pair(late.pairCode)).status, 401);
    const off = await create('B');
    await t.adminCall('PATCH', `/api/alert-devices/${off.device.id}`, { active: false });
    assert.equal((await t.pair(off.pairCode)).status, 401);
    const gone = await create('C');
    await t.adminCall('DELETE', `/api/alert-devices/${gone.device.id}`);
    assert.equal((await t.pair(gone.pairCode)).status, 401);
    for (const code of ['AAAAAAAAAA', '', null, 12, { $ne: '' }, 'x'.repeat(5000)]) assert.equal((await t.pair(code)).status, 401, String(code).slice(0, 20));
  });

  it('limite a 10 essais rates par minute et par adresse, meme avec le bon code ensuite', async () => {
    const t = await setup();
    const { body } = await t.adminCall('POST', '/api/alert-devices', { label: 'Poste', level: 1, zones: null, platform: 'android' });
    for (let i = 0; i < 10; i++) assert.equal((await t.pair('AAAAAAAAAA', 'android', '10.9.9.9')).status, 401);
    assert.equal((await t.pair(body.pairCode, 'android', '10.9.9.9')).status, 429);
    t.clock.t += MIN;
    assert.equal((await t.pair(body.pairCode, 'android', '10.9.9.9')).status, 200, 'une minute plus tard');
  });

  it('cle absente, fausse, sans « Bearer », en cookie, suspendue ou revoquee : 401 partout', async () => {
    const t = await setup();
    const d = await t.device('Poste');
    const routes: [string, string][] = [['GET', '/api/alert/me'], ['PUT', '/api/alert/push-token'], ['GET', '/api/alert/alarms'], ['POST', '/api/alert/alarms/1/ack']];
    const refused = async (why: string, opt: { key?: string; headers?: Record<string, string> }) => {
      for (const [method, path] of routes) assert.equal((await t.call(method, path, opt)).status, 401, `${why} : ${method} ${path}`);
    };
    await refused('sans cle', {});
    await refused('administrateur', { headers: ADMIN });
    await refused('sans Bearer', { headers: { Authorization: d.key } });
    await refused('cookie', { headers: { Cookie: `psim_session=${d.key}; deviceKey=${d.key}` } });
    await refused('autre appareil', { key: d.key.replace('pad_1_', 'pad_2_') });
    await refused('un caractere change', { key: d.key.slice(0, -1) + (d.key.endsWith('A') ? 'B' : 'A') });
    await refused('geante', { key: 'pad_1_' + 'A'.repeat(4000) });
    assert.equal((await t.call('GET', '/api/alert/me', { key: d.key })).status, 200);
    await t.adminCall('PATCH', d.url, { active: false });
    await refused('suspendu', { key: d.key });
    await t.adminCall('PATCH', d.url, { active: true });
    assert.equal((await t.call('GET', '/api/alert/me', { key: d.key })).status, 200, 'la suspension est reversible');
    assert.equal((await t.adminCall('DELETE', d.url)).status, 204);
    await refused('revoque', { key: d.key });
  });

  it('GET /me : configuration Google pour Android seulement ; derniere connexion notee au plus toutes les 5 s', async () => {
    const t = await setup({ fcm: fakeFcm() });
    const a = await t.device('Tel');
    const w = await t.device('PC', { platform: 'windows', level: 2 });
    const me = (await t.call('GET', '/api/alert/me', { key: a.key })).body;
    assert.deepEqual({ ...me, siteName: '' }, { deviceId: 1, label: 'Tel', level: 1, siteName: '', push: PUBLIC_CONFIG, relay: null });
    assert.equal((await t.call('GET', '/api/alert/me', { key: w.key })).body.push, null);
    assert.equal((await t.call('PUT', '/api/alert/push-token', { key: w.key, json: { pushToken: 'x' } })).status, 409);
    const without = await setup();
    assert.equal((await without.call('GET', '/api/alert/me', { key: (await without.device('Tel')).key })).body.push, null);

    const seen = () => t.devices.list()[0].lastSeenAt;
    assert.equal(seen(), T0);
    t.clock.t += 4 * S;
    await t.alarms(a.key);
    assert.equal(seen(), T0);
    t.clock.t += S;
    await t.alarms(a.key);
    assert.equal(seen(), T0 + 5 * S);
  });

  it('jeton push : borne, sans caractere de controle ; un telephone appaire de nouveau quitte son ancien appareil', async () => {
    const t = await setup({ fcm: fakeFcm() });
    const a = await t.device('Ancien');
    const b = await t.device('Nouveau');
    const put = (key: string, pushToken: unknown) => t.call('PUT', '/api/alert/push-token', { key, json: { pushToken } });
    for (const bad of ['', null, 5, 'a\nb', 'a b', 'é', 'x'.repeat(4097)]) assert.equal((await put(a.key, bad)).status, 400, String(bad).slice(0, 10));
    assert.equal((await put(a.key, 'jeton-du-telephone:1')).status, 204);
    assert.equal(t.devices.list()[0].push, true);
    assert.equal((await put(b.key, 'jeton-du-telephone:1')).status, 204);
    assert.deepEqual(t.devices.list().map((d) => d.push), [false, true]);
  });
});

describe("application d'alerte : alarmes et acquittement", () => {
  it('chaque appareil voit les alarmes de ses zones, avec un titre lisible', async () => {
    const t = await setup();
    const all = await t.device('Tout');
    const workshop = await t.device('Atelier seul', { zones: ['Atelier'] });
    const offices = await t.device('Bureaux seul', { zones: ['Bureaux'] });
    const fire = t.alarm('D-06');
    t.engine.handleDetectorMessage('I-01', { state: 'alarm' });
    const r = await t.alarms(workshop.key);
    assert.equal(r.serverTime, T0);
    assert.equal(r.test, null);
    assert.equal(r.alarms.length, 1);
    assert.deepEqual({ ...r.alarms[0], floor: '' }, { id: fire.id, severity: 'critical', title: 'ALARME INCENDIE - Detecteur atelier', zone: 'Atelier', floor: '', category: 'fire', openedAt: T0, status: 'open', ackedAt: null, ackedBy: null, ring: true });
    assert.equal(r.alarms[0].floor, fire.floor);
    assert.equal((await t.alarms(all.key)).alarms.length, 2);
    assert.deepEqual((await t.alarms(offices.key)).alarms, []);
    assert.equal((await t.call('POST', `/api/alert/alarms/${fire.id}/ack`, { key: offices.key })).status, 404, 'hors de ses zones');
    for (const id of ['999', 'x', '0']) assert.equal((await t.call('POST', `/api/alert/alarms/${id}/ack`, { key: all.key })).status, 404);
  });

  it('acquitte au nom de l appareil ; deux fois : 409 ; alarme close : 404', async () => {
    const t = await setup();
    const a = await t.device('Garde 1');
    const b = await t.device('Garde 2');
    const incident = t.alarm('D-06');
    t.clock.t += 10 * S;
    const r = await t.call('POST', `/api/alert/alarms/${incident.id}/ack`, { key: a.key });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.alarm.status, r.body.alarm.ring, r.body.alarm.ackedBy, r.body.alarm.ackedAt], ['acknowledged', false, 'Garde 1', T0 + 10 * S]);
    assert.equal((await t.call('POST', `/api/alert/alarms/${incident.id}/ack`, { key: b.key })).status, 409);
    assert.equal((await t.alarms(b.key)).alarms[0].ackedBy, 'Garde 1', 'les autres voient qui a repondu');
    assert.ok(t.auditRows().some((e) => e.action === 'incident_acked' && e.actor === 'Garde 1' && e.incident_id === incident.id));
    assert.ok(t.auditRows().some((e) => e.action === 'alert_device_ack' && e.actor === 'Garde 1' && e.incident_id === incident.id && e.details === 'appareil n°1 « Garde 1 »'));
    t.engine.handleDetectorMessage('D-06', { state: 'normal' });
    t.engine.close(incident.id, 'oscar', 'false_alarm', null);
    assert.deepEqual((await t.alarms(a.key)).alarms, []);
    assert.equal((await t.call('POST', `/api/alert/alarms/${incident.id}/ack`, { key: a.key })).status, 404);
  });

  it('ts du clic : perime apres une relance ou une aggravation : 409 sans rien acquitter ; egal ou posterieur : 200', async () => {
    const t = await setup();
    const d = await t.device('Garde');
    const incident = t.alarm('D-06');
    const ack = (ts: unknown) => t.call('POST', `/api/alert/alarms/${incident.id}/ack`, { key: d.key, json: { ts } });
    for (const action of ['incident_escalated', 'incident_confirmed', 'incident_retriggered']) {
      const clicked = t.clock.t;
      t.clock.t += 10 * S;
      t.engine.audit('systeme', action, { incidentId: incident.id });
      const r = await ack(clicked);
      assert.deepEqual([r.status, r.body.error], [409, 'Alarme relancée depuis'], action);
      assert.throws(() => t.devices.acknowledge(d.id, incident.id, clicked), (e) => e instanceof PsimError && e.status === 409, action);
    }
    assert.equal((await t.alarms(d.key)).alarms[0].status, 'open');
    assert.ok(!t.auditRows().some((e) => e.action === 'incident_acked' || e.action === 'alert_device_ack'));
    for (const bad of [0, -1, 1.5, '1800000000000', true, {}, 1e300]) assert.equal((await ack(bad)).status, 400, JSON.stringify(bad));
    assert.equal((await t.alarms(d.key)).alarms[0].status, 'open');
    assert.equal((await ack(t.clock.t)).status, 200, 'ts egal a la derniere relance');
    const again = await ack(T0);
    assert.equal(again.status, 409);
    assert.notEqual(again.body.error, 'Alarme relancée depuis', 'deja acquittee : le 409 habituel');
  });

  it('ts posterieur, nul ou sans corps : acquittement normal', async () => {
    const t = await setup();
    const d = await t.device('Garde');
    for (const [detector, json] of [['D-06', { ts: T0 + S }], ['D-07', { ts: null }], ['I-01', undefined]] as const) {
      const incident = t.alarm(detector);
      const r = await t.call('POST', `/api/alert/alarms/${incident.id}/ack`, { key: d.key, json });
      assert.deepEqual([r.status, r.body.alarm?.status], [200, 'acknowledged'], detector);
    }
  });

  it('repli : un appareil prevenu hors de ses zones voit et acquitte ; changer ses zones retire ce droit', async () => {
    const t = await setup();
    const d = await t.device('Bureaux', { zones: ['Bureaux'] });
    const workshop = t.alarm('D-06');
    const storage = t.alarm('D-07');
    assert.deepEqual((await t.alarms(d.key)).alarms, [], 'pas encore prevenu');
    await t.notifier.notifyIncident(workshop, 'opened');
    await t.notifier.notifyIncident(storage, 'opened');
    assert.deepEqual(t.log().map((l) => l.status), ['sent', 'sent'], 'personne ne couvre la zone : tout le niveau est prevenu');
    assert.equal((await t.alarms(d.key)).alarms.length, 2);
    assert.equal((await t.call('POST', `/api/alert/alarms/${workshop.id}/ack`, { key: d.key })).status, 200);
    await t.adminCall('PATCH', d.url, { level: 2 });
    assert.equal((await t.alarms(d.key)).alarms.length, 2, 'memes zones : trace gardee');
    await t.adminCall('PATCH', d.url, { zones: ['Accueil'] });
    assert.deepEqual((await t.alarms(d.key)).alarms, []);
    assert.equal((await t.call('POST', `/api/alert/alarms/${storage.id}/ack`, { key: d.key })).status, 404);
  });

  it('une reprise d envoi apres un changement de zones ne redonne pas l acces, et n est pas dite envoyee', async () => {
    const t = await setup();
    const d = await t.device('Bureaux', { zones: ['Bureaux'] });
    const incident = t.alarm('D-06');
    await t.alarms(d.key);
    const m = message('opened', incident.id);
    await t.devices.channel.send(m, String(d.id));
    await t.adminCall('PATCH', d.url, { zones: ['Accueil'] });
    await assert.rejects(t.devices.channel.send(m, String(d.id)), /plus dans les zones/);
    assert.deepEqual((await t.alarms(d.key)).alarms, []);
  });

  it('la suppression efface les traces, et celles des incidents clos ne s accumulent pas', async () => {
    const t = await setup();
    const d = await t.device('Bureaux', { zones: ['Bureaux'] });
    const count = () => (t.db.prepare('SELECT COUNT(*) AS n FROM alert_device_incident').get() as { n: number }).n;
    const first = t.alarm('D-06');
    await t.notifier.notifyIncident(first, 'opened');
    t.engine.acknowledge(first.id, 'oscar');
    t.engine.handleDetectorMessage('D-06', { state: 'normal' });
    t.engine.close(first.id, 'oscar', 'false_alarm', null);
    await t.notifier.notifyIncident(t.alarm('D-07'), 'opened');
    assert.equal(count(), 1);
    await t.adminCall('DELETE', d.url);
    assert.equal(count(), 0);
  });
});

describe("application d'alerte : sonnerie par niveau", () => {
  type Setup = Awaited<ReturnType<typeof setup>>;
  /** « sonne ? » de chaque alarme que l'appareil voit. */
  const rings = async (t: Setup, key: string) => ((await t.alarms(key)).alarms as { ring: boolean }[]).map((a) => a.ring);
  /** Le delai d'escalade passe sans acquittement, et le notificateur fait son tour. */
  const escalate = (t: Setup) => {
    t.clock.t += 180 * S;
    t.notifier.tick();
  };

  it('niveau 1 : sonne des l ouverture', async () => {
    const t = await setup();
    const d = await t.device('Garde');
    await t.notifier.notifyIncident(t.alarm('D-06'), 'opened');
    assert.deepEqual(await rings(t, d.key), [true]);
  });

  it('niveau 2 : visible sans sonner avant l escalade, puis sonne, meme apres redemarrage et aggravation', async () => {
    const t = await setup();
    const chief = await t.device('Chef', { level: 2 });
    const incident = t.alarm('D-06');
    await t.notifier.notifyIncident(incident, 'opened');
    assert.deepEqual(await rings(t, chief.key), [false], 'visible, sans sonner');
    t.clock.t += 179 * S;
    t.notifier.tick();
    assert.deepEqual(await rings(t, chief.key), [false]);
    t.clock.t += S;
    t.notifier.tick();
    assert.deepEqual(await rings(t, chief.key), [true]);

    // Redemarrage : service et notificateur neufs, l'escalade se relit en base.
    const after = await setup({ db: t.db, clock: t.clock });
    assert.deepEqual(await rings(after, chief.key), [true], 'apres redemarrage');

    after.clock.t += S;
    after.engine.audit('systeme', 'incident_escalated', { incidentId: incident.id });
    assert.deepEqual(await rings(after, chief.key), [true], 'une aggravation posterieure ne le fait pas taire');
  });

  it('niveau 2 : apres acquittement puis nouveau declenchement, attend la nouvelle escalade', async () => {
    const t = await setup();
    const chief = await t.device('Chef', { level: 2 });
    const incident = t.alarm('D-06');
    escalate(t);
    t.clock.t += S;
    const acked = await t.call('POST', `/api/alert/alarms/${incident.id}/ack`, { key: chief.key });
    assert.equal(acked.body.alarm.ring, false);
    // Nouveau declenchement : le moteur leve l'acquittement et le journalise.
    t.clock.t += 10 * MIN;
    t.db.prepare("UPDATE incident SET status = 'open', acked_at = NULL, acked_by = NULL WHERE id = ?").run(incident.id);
    t.engine.audit('systeme', 'incident_retriggered', { incidentId: incident.id });
    t.notifier.tick();
    assert.deepEqual(await rings(t, chief.key), [false]);
    escalate(t);
    assert.deepEqual(await rings(t, chief.key), [true]);
  });

  it('personne de niveau 1 ne couvre la zone : le niveau 2 ne sonne qu apres l escalade', async () => {
    const t = await setup();
    const office = await t.device('Bureaux', { zones: ['Bureaux'] });
    const chief = await t.device('Chef', { level: 2 });
    await t.notifier.notifyIncident(t.alarm('D-06'), 'opened');
    assert.deepEqual(t.log().map((l) => l.level), [1], 'le repli reste au niveau 1');
    assert.deepEqual(await rings(t, office.key), [true]);
    assert.deepEqual(await rings(t, chief.key), [false]);
    escalate(t);
    assert.deepEqual(await rings(t, chief.key), [true]);
  });
});

describe("application d'alerte : canal de notification", () => {
  it('destinataires : actifs et appaires, par niveau et par zone', async () => {
    const t = await setup();
    await t.device('Tout');
    await t.device('Atelier', { zones: ['Atelier'] });
    await t.device('Chef', { level: 2 });
    const off = await t.device('Suspendu');
    await t.adminCall('PATCH', off.url, { active: false });
    await t.adminCall('POST', '/api/alert-devices', { label: 'En attente', level: 1, zones: null, platform: 'android' });
    const to = (level: Level, scope?: Scope) => t.devices.channel.recipients(level, scope);
    assert.deepEqual(to(1), ['1', '2']);
    assert.deepEqual(to(1, { zone: 'Atelier' }), ['1', '2']);
    assert.deepEqual(to(1, { zone: 'Bureaux' }), ['1']);
    assert.deepEqual(to(1, { zone: null }), ['1']);
    assert.deepEqual(to(2), ['3']);
    assert.equal(t.devices.channel.mask('2'), 'Atelier');
    assert.equal(t.devices.channel.label, "Application d'alerte");
    assert.deepEqual(countAlertDevices(t.db), { 1: 2, 2: 1 });
    assert.deepEqual(countAlertDevices(openDb(':memory:')), { 1: 0, 2: 0 }, 'table absente');
  });

  it('sans appareil : aucun effet sur le notificateur', async () => {
    const sent: string[] = [];
    const mail: Channel = { id: 'mail', label: 'mail', recipients: (level, scope) => (level === 1 && (!scope || scope.zone === 'Bureaux') ? ['a'] : []), mask: (r) => r, send: async (m) => void sent.push(m.kind) };
    const t = await setup({ others: [mail] });
    await t.notifier.notifyIncident(t.alarm('D-06'), 'opened');
    t.clock.t += 10 * MIN;
    t.notifier.tick();
    assert.deepEqual(sent, ['opened'], 'repli inchange ; toujours pas de niveau 2, donc pas d escalade');
    const s = t.notifier.status();
    assert.equal(s.activeChannels, 1);
    assert.deepEqual(s.channels.find((c) => c.id === 'app'), { id: 'app', label: "Application d'alerte", level1: 0, level2: 0 });
    assert.deepEqual(t.log(), []);
    assert.ok(!t.auditRows().some((e) => e.action === 'notification_failed'));
  });

  it('sans jeton push : reussit si l appareil a interroge le PSIM depuis moins de 60 s, sinon echec journalise', async () => {
    const t = await setup();
    const d = await t.device('Poste');
    const incident = t.alarm('D-06');
    await t.notifier.notifyIncident(incident, 'opened');
    assert.deepEqual(t.log().map((l) => [l.status, l.error]), [['failed', 'appareil non joignable']], 'appaire, mais jamais venu interroger');
    await t.alarms(d.key);
    t.clock.t += 59_999;
    await t.notifier.notifyIncident(incident, 'confirmed');
    assert.equal(t.log()[1].status, 'sent');
    t.clock.t += 1;
    await t.notifier.notifyIncident(incident, 'confirmed');
    assert.equal(t.log()[2].status, 'failed');
    assert.ok(t.auditRows().some((e) => e.action === 'notification_failed' && /Application d'alerte Poste : appareil non joignable/.test(e.details ?? '')));
  });

  it('sans jeton push : ce que l interrogation ne porte pas n est jamais dit envoye', async () => {
    const t = await setup();
    const d = await t.device('Poste');
    const incident = t.alarm('D-06');
    await t.alarms(d.key);
    for (const kind of ['silent', 'restart', 'integrity', 'security'] as Kind[]) {
      await assert.rejects(t.devices.channel.send(message(kind, null), '1'), /appareil non joignable .*Google/, kind);
    }
    t.engine.acknowledge(incident.id, 'oscar');
    t.engine.handleDetectorMessage('D-06', { state: 'normal' });
    t.engine.close(incident.id, 'oscar', 'false_alarm', null);
    await assert.rejects(t.devices.channel.send(message('confirmed', incident.id), '1'), /deja close/);
  });

  it('message general : un appareil qui ne peut pas le recevoir n empeche pas de prevenir les autres', async () => {
    const sent: string[] = [];
    const mail: Channel = { id: 'mail', label: 'mail', recipients: (level, scope) => (level === 1 && (!scope || scope.zone === 'Bureaux') ? ['a'] : []), mask: (r) => r, send: async (m) => void sent.push(m.kind) };
    const fcm = fakeFcm();
    const t = await setup({ others: [mail], fcm });
    const d = await t.device('Poste');
    assert.equal(t.notifier.status().generalFallback, false, 'un appareil « toutes les alarmes », meme sans Google, n est pas un manque');
    const restart = () => t.notifier.notifyRestart({ from: 0, to: 1, durationMs: 60_000, clean: false }, 0);
    await restart();
    assert.deepEqual(sent, ['restart'], 'repli : le destinataire limite a une zone est prevenu quand meme');
    await t.call('PUT', '/api/alert/push-token', { key: d.key, json: { pushToken: 'jeton-1' } });
    await restart();
    assert.deepEqual(sent, ['restart'], "joint par Google, l'appareil couvre les messages generaux");
    assert.equal(fcm.sent.at(-1)!.data.ring, '0');
  });

  it('essai : visible 60 s par interrogation, numero croissant ; refus clairs', async () => {
    const t = await setup();
    const waiting = await t.adminCall('POST', '/api/alert-devices', { label: 'En attente', level: 1, zones: null, platform: 'android' });
    assert.deepEqual((await t.adminCall('POST', `/api/alert-devices/${waiting.body.device.id}/test`)).body, { ok: false, error: 'appareil pas encore appaire' });
    const d = await t.device('Poste');
    assert.deepEqual((await t.adminCall('POST', `${d.url}/test`)).body, { ok: false, error: 'appareil non joignable' });
    await t.alarms(d.key);
    assert.deepEqual((await t.adminCall('POST', `${d.url}/test`)).body, { ok: true, error: null });
    const first = (await t.alarms(d.key)).test;
    assert.deepEqual(first, { id: 2, sentAt: T0 });
    await t.notifier.test();
    assert.equal((await t.alarms(d.key)).test.id, 3, 'essai general des canaux');
    t.clock.t += MIN;
    assert.equal((await t.alarms(d.key)).test, null);
    await t.adminCall('PATCH', d.url, { active: false });
    assert.deepEqual((await t.adminCall('POST', `${d.url}/test`)).body, { ok: false, error: 'appareil suspendu' });
  });
});

describe("application d'alerte : messages que seul Google porte (detecteur muet, redemarrage, securite)", () => {
  /** Faux canal limite a la zone Bureaux ; les appareils, eux, couvrent l'Atelier (zone de D-01) ou tout. */
  async function withMail(zones: string[] | null, fcm?: FakeFcm) {
    const sent: Kind[] = [];
    const mail: Channel = { id: 'mail', label: 'mail', recipients: (level, scope) => (level === 1 && (!scope || scope.zone === 'Bureaux') ? ['a'] : []), mask: (r) => r, send: async (m) => void sent.push(m.kind) };
    const t = await setup({ others: [mail], fcm });
    const d = await t.device('Poste', { zones, platform: 'windows' });
    const detector = { ...t.engine.getDevice('D-01')!, zone: 'Atelier' };
    await t.alarms(d.key); // present : il interroge le PSIM en ce moment
    const all = async () => {
      await t.notifier.notifySilent(detector);
      await t.notifier.notifyRestart({ from: 0, to: 1, durationMs: 60_000, clean: false }, 0);
      await t.notifier.notifySecurity('admin', 'user_created', 'essai');
    };
    const failures = () => t.auditRows().filter((e) => e.action === 'notification_failed').length;
    return { ...t, d, sent, detector, all, failures };
  }

  for (const [name, zones] of [['limite a la zone du detecteur', ['Atelier']], ['toutes les alarmes', null]] as const) {
    it(`appareil sans jeton push, ${name} : pas destinataire, les autres sont prevenus par repli`, async () => {
      const t = await withMail(zones ? [...zones] : null);
      await t.all();
      assert.deepEqual(t.sent, ['silent', 'restart', 'security']);
      assert.deepEqual(t.log(), [], 'rien de tente vers l appareil');
      assert.equal(t.failures(), 0);
      assert.equal(t.notifier.status().failedLast24h, 0);
    });

    it(`appareil sans jeton push, ${name} : les alarmes lui parviennent toujours`, async () => {
      const t = await withMail(zones ? [...zones] : null);
      await t.notifier.notifyIncident(t.alarm('D-06'), 'opened');
      assert.deepEqual(t.log().map((l) => [l.kind, l.status]), [['opened', 'sent']]);
      assert.deepEqual(t.sent, [], 'l appareil couvre la zone : pas de repli');
    });
  }

  it('avec jeton push et Google : l appareil recoit, sans repli indu', async () => {
    const fcm = fakeFcm();
    const t = await withMail(['Atelier'], fcm);
    t.db.prepare("UPDATE alert_device SET push_token = 'jeton-1' WHERE id = ?").run(t.d.id);
    await t.notifier.notifySilent(t.detector);
    assert.deepEqual(t.sent, []);
    assert.deepEqual(t.log().map((l) => [l.kind, l.status]), [['silent', 'sent']]);
    assert.equal(fcm.sent.length, 1);
  });

  it('jeton push sans Google configure : pas destinataire', async () => {
    const t = await withMail(['Atelier']);
    t.db.prepare("UPDATE alert_device SET push_token = 'jeton-1' WHERE id = ?").run(t.d.id);
    await t.notifier.notifySilent(t.detector);
    assert.deepEqual(t.sent, ['silent']);
    assert.deepEqual(t.log(), []);
  });

  it('journal altere : meme regle aux deux niveaux ; les appels sans type gardent tous les appareils', async () => {
    const t = await withMail(null);
    await t.device('Chef', { level: 2 });
    await t.notifier.notifyIntegrity([{ id: 1, reason: 'essai' }]);
    assert.deepEqual(t.log(), []);
    assert.deepEqual(t.sent, ['integrity']);
    assert.deepEqual(t.devices.channel.recipients(1), [String(t.d.id)]);
    assert.equal(t.devices.channel.recipients(2).length, 1);
    assert.equal(t.notifier.status().generalFallback, false);
  });
});

describe("application d'alerte : envoi par Google (faux client)", () => {
  async function withPush() {
    const fcm = fakeFcm();
    const t = await setup({ fcm });
    const d = await t.device('Tel');
    assert.equal((await t.call('PUT', '/api/alert/push-token', { key: d.key, json: { pushToken: 'jeton-push-secret' } })).status, 204);
    return { ...t, fcm, d };
  }

  it('message « data » conforme au contrat, meme appareil absent ; sonnerie selon le type', async () => {
    const t = await withPush();
    t.clock.t += 60 * MIN;
    const incident = t.alarm('D-06');
    await t.notifier.notifyIncident(incident, 'opened');
    assert.equal(t.log()[0].status, 'sent');
    const { token, data } = t.fcm.sent[0];
    assert.equal(token, 'jeton-push-secret');
    assert.deepEqual(Object.keys(data).sort(), ['body', 'incidentId', 'kind', 'ring', 'sentAt', 'severity', 'title', 'v', 'zone']);
    assert.deepEqual([data.v, data.kind, data.incidentId, data.ring, data.severity, data.zone, data.sentAt], ['1', 'opened', String(incident.id), '1', 'critical', 'Atelier', String(t.clock.t)]);
    assert.equal(data.title, 'ALARME - a confirmer - Detecteur atelier');
    assert.match(data.body, /Zone : Atelier/);
    const ring = async (kind: Kind) => {
      await t.devices.channel.send(message(kind, null), '1');
      return t.fcm.sent.at(-1)!.data;
    };
    for (const kind of ['opened', 'escalated', 'confirmed', 'retriggered', 'unacked', 'reminder', 'test'] as Kind[]) assert.equal((await ring(kind)).ring, '1', kind);
    for (const kind of ['silent', 'restart', 'integrity', 'security'] as Kind[]) assert.equal((await ring(kind)).ring, '0', kind);
    const bare = await ring('security');
    assert.deepEqual([bare.incidentId, bare.severity, bare.zone], ['', '', '']);
  });

  it('un texte enorme reste sous la limite de 4 Ko, en octets, sans caractere coupe', async () => {
    const t = await withPush();
    await t.devices.channel.send(message('opened', 1, { subject: `[PSIM] ${'é🔥'.repeat(3000)}`, text: '🔥é'.repeat(5000), data: { zone: 'é'.repeat(5000), severity: 'critical' } }), '1');
    const { data } = t.fcm.sent[0];
    const bytes = Object.entries(data).reduce((n, [k, v]) => n + Buffer.byteLength(k) + Buffer.byteLength(v), 0);
    assert.ok(bytes < 3500, `${bytes} octets`);
    for (const v of Object.values(data)) assert.doesNotThrow(() => encodeURIComponent(v), 'aucune moitie de caractere');
    assert.match(data.body, /\.\.\.$/);
  });

  it('UNREGISTERED : jeton efface et journalise, envoi en echec si l appareil est absent', async () => {
    const t = await withPush();
    t.clock.t += 5 * MIN;
    t.fcm.fail = (token) => Object.assign(new Error(`jeton ${token} inconnu`), { unregistered: true });
    const r = await t.adminCall('POST', `${t.d.url}/test`);
    assert.deepEqual(r.body, { ok: false, error: 'jeton *** inconnu' });
    assert.equal(t.devices.list()[0].push, false);
    assert.equal(t.auditRows().filter((e) => e.action === 'alert_device_push_cleared').length, 1);
    assert.deepEqual((await t.adminCall('POST', `${t.d.url}/test`)).body, { ok: false, error: 'appareil non joignable' });
  });

  it('une autre erreur garde le jeton ; un jeton renouvele pendant l envoi n est pas efface', async () => {
    const t = await withPush();
    t.fcm.fail = () => new Error('FCM injoignable');
    assert.deepEqual((await t.adminCall('POST', `${t.d.url}/test`)).body, { ok: false, error: 'FCM injoignable' });
    assert.equal(t.devices.list()[0].push, true);
    t.fcm.fail = () => {
      t.db.prepare("UPDATE alert_device SET push_token = 'jeton-neuf' WHERE id = 1").run();
      return Object.assign(new Error('perime'), { unregistered: true });
    };
    assert.equal((await t.adminCall('POST', `${t.d.url}/test`)).body.ok, false);
    assert.equal(t.devices.list()[0].push, true);
  });

  it('aucun secret (code, cle, jeton push) dans le journal, les envois ni les reponses d administration', async () => {
    const t = await withPush();
    t.fcm.fail = (token) => Object.assign(new Error(`refus de ${token}`), { unregistered: true });
    await t.notifier.notifyIncident(t.alarm('D-06'), 'opened');
    await t.adminCall('PATCH', t.d.url, { label: 'Autre', zones: ['Atelier'] });
    await t.adminCall('POST', `${t.d.url}/test`);
    const listed = JSON.stringify((await t.adminCall('GET', '/api/alert-devices')).body);
    await t.adminCall('DELETE', t.d.url);
    const actions = t.auditRows().filter((e) => e.action.startsWith('alert_device_'));
    assert.deepEqual([...new Set(actions.map((e) => e.action))].sort(), ['alert_device_created', 'alert_device_paired', 'alert_device_push_cleared', 'alert_device_removed', 'alert_device_test', 'alert_device_updated']);
    for (const e of actions) {
      assert.match(e.details ?? '', /appareil n°1 « (Tel|Autre) »/, e.action);
      assert.ok(ADMIN_ONLY_DETAILS.has(e.action), e.action);
    }
    const everything = JSON.stringify([t.auditRows(), t.db.prepare('SELECT * FROM notification_log').all()]) + listed;
    for (const secret of [t.d.code, t.d.key, t.d.key.split('_').slice(2).join('_'), 'jeton-push-secret', createHash('sha256').update(t.d.key).digest('hex')]) {
      assert.ok(!everything.includes(secret), 'secret trouve');
    }
  });
});
