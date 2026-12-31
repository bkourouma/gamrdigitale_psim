/** Clôture forcée par l'API, contre le vrai serveur : administrateurs seulement, commentaire obligatoire, ligne au journal. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const ADMIN_PW = 'Mot-de-passe-admin-solide-1';
const OPERATOR_PW = 'Mot-de-passe-operateur-2';

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => r(port));
    });
  });

describe('clôture forcée (processus réel)', { timeout: 120_000 }, () => {
  let server: ChildProcess;
  let base = '';
  let output = '';

  async function call(method: string, path: string, body?: unknown, cookie = ''): Promise<{ status: number; body: any; cookie: string }> {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, cookie: res.headers.getSetCookie()[0]?.split(';')[0] ?? '' };
  }

  before(async () => {
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = {};
    for (const k of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'USERPROFILE']) if (process.env[k]) env[k] = process.env[k];
    Object.assign(env, {
      PSIM_DATA_DIR: join(mkdtempSync(join(tmpdir(), 'psim-force-')), 'data'),
      PSIM_PORT: String(port),
      PSIM_MQTT_PORT: String(await freePort()),
      PSIM_ADMIN_PASSWORD: ADMIN_PW,
      PSIM_OPERATOR_PASSWORD: OPERATOR_PW,
      PSIM_MQTT_PASSWORD: 'Mot-de-passe-mqtt-solide-3',
      PSIM_REQUIRE_2FA: 'none',
      PSIM_SIM_ENABLED: '1',
    });
    server = spawn(process.execPath, ['server/index.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout!.on('data', (d) => (output += d));
    server.stderr!.on('data', (d) => (output += d));
    for (let i = 0; i < 160; i++) {
      try {
        if ((await fetch(`${base}/healthz`)).status === 200) return;
      } catch {
        // pas encore pret
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`serveur non demarre :\n${output}`);
  });

  after(() => server?.kill());

  it("l'opérateur est refusé ; l'administrateur clôture avec un commentaire, et le journal le dit", async () => {
    const admin = (await call('POST', '/api/login', { username: 'admin', password: ADMIN_PW })).cookie;
    const operator = (await call('POST', '/api/login', { username: 'operateur', password: OPERATOR_PW })).cookie;
    assert.equal((await call('GET', '/api/me', undefined, admin)).body.canForceClose, true);
    assert.equal((await call('GET', '/api/me', undefined, operator)).body.canForceClose, false);

    assert.ok((await call('POST', '/api/sim/detectors/D-01', { state: 'alarm' }, admin)).status < 300);
    const find = async () => (await call('GET', '/api/state', undefined, admin)).body.incidents.find((i: any) => i.detectorId === 'D-01');
    let incident = await find();
    for (let i = 0; i < 40 && !incident; i++) {
      await new Promise((r) => setTimeout(r, 100));
      incident = await find();
    }
    assert.ok(incident, 'incident ouvert');
    const url = `/api/incidents/${incident.id}/close`;
    const force = { qualification: 'false_alarm', comment: 'capteur debranche, porte verifiee', force: true };

    assert.equal((await call('POST', url, force, admin)).status, 409, 'pas encore acquittee');
    assert.equal((await call('POST', `/api/incidents/${incident.id}/ack`, undefined, operator)).status, 200);
    assert.equal((await call('POST', url, force)).status, 401);
    assert.equal((await call('POST', url, force, operator)).status, 403);
    assert.equal((await call('POST', url, { ...force, force: 'true' }, operator)).status, 400);
    assert.equal((await call('POST', url, { ...force, force: false }, admin)).status, 409, 'sans forcer : la regle ne change pas');
    assert.equal((await call('POST', url, { ...force, comment: '   ' }, admin)).status, 400);

    const closed = await call('POST', url, force, admin);
    assert.equal(closed.status, 200);
    assert.equal(closed.body.status, 'closed');
    const line = (await call('GET', '/api/audit?limit=50', undefined, operator)).body.find((e: any) => e.action === 'incident_force_closed');
    assert.equal(line.actor, 'admin');
    assert.equal(line.incidentId, incident.id);
    assert.match(line.details, /motif : capteur debranche, porte verifiee$/);
  });
});
