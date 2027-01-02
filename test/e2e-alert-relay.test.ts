/**
 * Confirmation hors du site, de bout en bout : un vrai portail, le vrai PSIM en sous-processus, et un « telephone » qui ne
 * parle qu'au portail. L'incident doit finir acquitte au nom de l'appareil, et la file du portail se vider.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import type { Server } from 'node:http';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { RELAY_ACK_PATH, RELAY_TOKEN_HEADER, ackSignature, deviceKeyHash } from '../portal/relayproto.ts';
import { createPortalApp } from '../portal/server/api.ts';
import { openPortalDb } from '../portal/server/db.ts';
import { siteKey } from '../portal/server/keys.ts';
import { MASTER, provision } from './portal/helpers.ts';

const ROOT = resolve(import.meta.dirname, '..');
const ADMIN_PW = 'Mot-de-passe-admin-solide-1';
const SITE = 'site-a';

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => r(port));
    });
  });

describe('relais des confirmations (portail et PSIM reels)', { timeout: 120_000 }, () => {
  const portalDb = openPortalDb(':memory:');
  let portalServer: Server;
  let portalBase = '';
  let psim: ChildProcess;
  let base = '';
  let output = '';

  async function call(method: string, path: string, opt: { json?: unknown; cookie?: string; key?: string } = {}): Promise<{ status: number; body: any; cookie: string }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(opt.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(opt.cookie ? { Cookie: opt.cookie } : {}),
        ...(opt.key ? { Authorization: `Bearer ${opt.key}` } : {}),
      },
      body: opt.json !== undefined ? JSON.stringify(opt.json) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.getSetCookie()[0]?.split(';')[0] ?? '' };
  }

  async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>, ms = 30_000): Promise<T> {
    const end = Date.now() + ms;
    for (;;) {
      const value = await probe().catch(() => null);
      if (value) return value;
      if (Date.now() > end) throw new Error(`delai depasse : ${what}\n${output}`);
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  before(async () => {
    provision(portalDb, 'Client A', SITE, 'Entrepot A');
    const app = createPortalApp({ db: portalDb, master: MASTER, staleAfterMs: 900_000, webDir: join(ROOT, 'portal', 'web') });
    portalServer = await new Promise((r) => {
      const s = app.listen(0, '127.0.0.1', () => r(s));
    });
    portalBase = `http://127.0.0.1:${(portalServer.address() as AddressInfo).port}`;

    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {};
    for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']) if (process.env[k]) env[k] = process.env[k];
    Object.assign(env, {
      PSIM_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'psim-e2e-relais-')), 'data'),
      PSIM_PORT: String(port),
      PSIM_MQTT_PORT: String(await freePort()),
      PSIM_ADMIN_PASSWORD: ADMIN_PW,
      PSIM_OPERATOR_PASSWORD: 'Mot-de-passe-operateur-2',
      PSIM_MQTT_PASSWORD: 'Mot-de-passe-mqtt-solide-3',
      PSIM_REQUIRE_2FA: 'none',
      PSIM_SIM_ENABLED: '1',
      PSIM_PORTAL_URL: `${portalBase}/api/ingest`,
      PSIM_PORTAL_SITE_ID: SITE,
      PSIM_PORTAL_KEY: siteKey(MASTER, SITE, 1),
      PSIM_ALERT_RELAY_URL: portalBase,
    });
    psim = spawn(process.execPath, ['server/index.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    psim.stdout!.on('data', (d) => (output += d));
    psim.stderr!.on('data', (d) => (output += d));
    await until('PSIM demarre', async () => (await fetch(`${base}/healthz`)).status === 200, 40_000);
  });

  after(() => {
    psim?.kill();
    portalServer?.close();
    portalServer?.closeAllConnections();
  });

  it('appairer, ouvrir une alarme, confirmer par le portail : le PSIM acquitte au nom de l appareil', async () => {
    const admin = (await call('POST', '/api/login', { json: { username: 'admin', password: ADMIN_PW } })).cookie;
    const created = await call('POST', '/api/alert-devices', { cookie: admin, json: { label: 'Telephone du chef', level: 1, zones: null, platform: 'android' } });
    assert.equal(created.status, 201);
    const paired = await call('POST', '/api/alert/pair', { json: { code: created.body.pairCode, platform: 'android' } });
    const { deviceKey, deviceId } = paired.body as { deviceKey: string; deviceId: number };

    assert.ok((await call('POST', '/api/sim/detectors/D-01', { cookie: admin, json: { state: 'alarm' } })).status < 300);
    const incident = await until('incident ouvert', async () => (await call('GET', '/api/alert/alarms', { key: deviceKey })).body.alarms[0]);
    assert.equal(incident.status, 'open');

    const { relay } = (await call('GET', '/api/alert/me', { key: deviceKey })).body;
    assert.equal(relay.url, portalBase);
    assert.equal(relay.siteId, SITE);

    // Hors du site : le telephone ne parle qu'au portail.
    const ts = Date.now();
    const sig = ackSignature(deviceKeyHash(deviceKey), relay.siteId, deviceId, incident.id, ts);
    const sent = await fetch(`${relay.url}${RELAY_ACK_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [RELAY_TOKEN_HEADER]: relay.token },
      body: JSON.stringify({ siteId: relay.siteId, deviceId, incidentId: incident.id, ts, sig }),
    });
    assert.equal(sent.status, 202);

    const acked = await until('incident acquitte', async () => {
      const found = (await call('GET', '/api/state', { cookie: admin })).body.incidents.find((i: any) => i.id === incident.id);
      return found.status === 'acknowledged' && found;
    });
    assert.equal(acked.ackedBy, 'Telephone du chef');
    await until('file du portail vide', async () => (portalDb.prepare('SELECT COUNT(*) AS n FROM relay_ack').get() as { n: number }).n === 0);

    const journal = (await call('GET', '/api/audit?limit=100', { cookie: admin })).body as { action: string; details: string | null }[];
    assert.match(journal.find((e) => e.action === 'alert_device_ack')!.details!, /par le relais Internet$/);
    assert.match(output, /relais d'alerte : releve sur 127\.0\.0\.1:\d+, annonce aux appareils/);
    for (const secret of [relay.token, sig, deviceKey, deviceKeyHash(deviceKey), siteKey(MASTER, SITE, 1)]) assert.ok(!(output + JSON.stringify(journal)).includes(secret), 'secret trouve');
  });
});
