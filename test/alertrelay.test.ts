/**
 * Relais Internet des confirmations, cote PSIM : adresse annoncee, cadence, verification de ce que rend le portail, rejeu,
 * reprises et silence. Le portail est ici un faux `fetch` et l'horloge est injectee ; le parcours avec un vrai portail et un
 * vrai PSIM est dans test/e2e-alert-relay.test.ts.
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { RELAY_MAX_DONE, ackSignature, deviceKeyHash, relayToken } from '../portal/relayproto.ts';
import { createAlertDevices } from '../server/alertdevices.ts';
import { RELAY_IDLE_MS, RELAY_TICK_MS, announcedRelayUrl, createAlertRelay } from '../server/alertrelay.ts';
import type { AlertRelayDeps, RelayPortal } from '../server/alertrelay.ts';
import { createUser } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { createEngine } from '../server/engine.ts';
import { MAX_SKEW_MS, SIGNATURE_HEADER, SITE_HEADER, TIME_HEADER, sign } from '../server/portal.ts';
import { preflight } from '../server/preflight.ts';
import type { PreflightInput } from '../server/preflight.ts';
import { seedDemo } from '../server/seed.ts';
import { ADMIN_ONLY_DETAILS } from '../server/visibility.ts';

const T0 = 1_800_000_000_000;
const S = 1000;
const MIN = 60 * S;
const HOUR = 60 * MIN;
const SITE = 'site-essai';
const KEY = '0123456789abcdef'.repeat(4);
const PORTAL: RelayPortal = { url: 'https://suivi.example.org/suivi/api/ingest', siteId: SITE, key: KEY, everyS: 300 };

interface Entry {
  id?: unknown;
  deviceId?: unknown;
  incidentId?: unknown;
  ts?: unknown;
  sig?: unknown;
}

describe('relais : adresse annoncee aux appareils', () => {
  it('deduite du portail : la base, en https, sans barre finale', () => {
    assert.equal(announcedRelayUrl('https://x.example/suivi/api/ingest', ''), 'https://x.example/suivi');
    assert.equal(announcedRelayUrl('https://x.example/suivi/api/ingest/', ''), 'https://x.example/suivi');
    assert.equal(announcedRelayUrl('https://x.example/api/ingest', ''), 'https://x.example');
    assert.equal(announcedRelayUrl('https://x.example:8443/api/ingest?a=1', ''), 'https://x.example:8443');
  });

  it('jamais deduite vers cette machine ni en http : un telephone ne pourrait pas la joindre', () => {
    for (const host of ['localhost', 'localhost.', 'psim.localhost', '127.0.0.1', '127.9.8.7', '0.0.0.0', '[::1]', '[::]', '[::ffff:127.0.0.1]']) {
      assert.equal(announcedRelayUrl(`https://${host}/api/ingest`, ''), null, host);
    }
    assert.equal(announcedRelayUrl('http://127.0.0.1:1234/api/ingest', ''), null);
  });

  it('PSIM_ALERT_RELAY_URL prime ; invalide, il n y a aucune adresse (pas de repli)', () => {
    const portal = 'https://x.example/api/ingest';
    assert.equal(announcedRelayUrl(portal, 'https://relais.example/p/'), 'https://relais.example/p');
    assert.equal(announcedRelayUrl(portal, 'https://relais.example'), 'https://relais.example');
    assert.equal(announcedRelayUrl('http://127.0.0.1:1/api/ingest', 'http://127.0.0.1:2'), 'http://127.0.0.1:2');
    for (const bad of ['http://relais.example', 'ftp://relais.example', 'pas une adresse', 'https://u:p@relais.example', 'https://relais.example/?', 'https://relais.example/?a=1', 'https://relais.example/#x']) {
      assert.equal(announcedRelayUrl(portal, bad), null, bad);
    }
  });
});

describe('relais : controle de demarrage', () => {
  const base: PreflightInput = {
    production: true, host: '127.0.0.1', mqttHost: '127.0.0.1', tlsEnabled: false, mqttTlsEnabled: false, trustProxy: false, cookieSecure: false,
    simEnabled: false, demoLogin: false, adminPassword: 'un-mot-de-passe-1', operatorPassword: 'un-mot-de-passe-2', mqttPassword: 'un-mot-de-passe-3',
    notificationChannels: 1, escalationConfigured: true, detectorTimeoutS: 180, backupEveryH: 24, requireTotp: 'admin', heartbeatUrl: 'https://hc.example/x',
    portal: PORTAL,
  };
  const relay = (change: Partial<PreflightInput>) => preflight({ ...base, ...change }).filter((f) => f.message.includes('PSIM_ALERT_RELAY_URL'));

  it('avertit (jamais d erreur) si l adresse est invalide ou sans portail complet', () => {
    assert.deepEqual(relay({}), []);
    assert.deepEqual(relay({ alertRelayUrl: '' }), []);
    assert.deepEqual(relay({ alertRelayUrl: 'https://relais.example' }), []);
    for (const change of [
      { alertRelayUrl: 'http://relais.example' },
      { alertRelayUrl: 'https://relais.example/?a' },
      { alertRelayUrl: 'https://relais.example', portal: { url: '', siteId: '', key: '' } },
      { alertRelayUrl: 'https://relais.example', portal: { ...PORTAL, everyS: 0 } },
      { alertRelayUrl: 'https://relais.example', portal: { ...PORTAL, key: 'courte' } },
      { alertRelayUrl: 'https://relais.example', portal: undefined },
    ]) {
      const found = relay(change);
      assert.deepEqual(found.map((f) => f.level), ['warn'], JSON.stringify(change));
    }
  });
});

describe('relais : releve', () => {
  let output: string[];
  beforeEach(() => {
    output = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) mock.method(console, level, (...args: unknown[]) => void output.push(args.map(String).join(' ')));
  });
  afterEach(() => mock.restoreAll());

  function setup(overrides: Partial<AlertRelayDeps> = {}) {
    const db = openDb(':memory:');
    seedDemo(db, mkdtempSync(join(tmpdir(), 'psim-relais-')), join(import.meta.dirname, '..', 'seed'));
    createUser(db, 'oscar', 'operator', 'Mot-de-passe-oscar-1', T0);
    const clock = { t: T0 };
    const engine = createEngine(db, () => {}, () => clock.t, { confirmWindowMs: 0 });
    const devices = createAlertDevices({ db, audit: (a, action, ref) => engine.audit(a, action, ref), engine: () => engine, fcm: null, publicUrl: '', now: () => clock.t });

    /** Faux portail : memes regles de file que le vrai (done retire, 200 au plus), et de quoi le faire mentir. */
    const portal = {
      queue: [] as Entry[],
      calls: [] as { url: string; headers: Record<string, string>; body: string; redirect: string }[],
      /** Remplace la reponse du prochain appel (et des suivants) ; null = comportement normal. */
      reply: null as null | (() => Response | Promise<Response>),
      nextId: 1,
      push(e: Entry): Entry {
        const entry = { id: this.nextId++, ...e };
        this.queue.push(entry);
        return entry;
      },
    };
    const fakeFetch: NonNullable<AlertRelayDeps['fetch']> = async (url, init) => {
      portal.calls.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
      if (portal.reply) return portal.reply();
      const done = new Set((JSON.parse(init.body) as { done: unknown[] }).done);
      portal.queue = portal.queue.filter((e) => !done.has(e.id));
      return new Response(JSON.stringify({ acks: portal.queue.slice(0, 200) }));
    };
    const deps: AlertRelayDeps = { db, devices, audit: (a, action, ref) => engine.audit(a, action, ref), portal: PORTAL, relayUrl: '', now: () => clock.t, fetch: fakeFetch, ...overrides };
    const relay = createAlertRelay(deps);

    const device = (label: string, zones: string[] | null = null) => {
      const created = devices.create('admin', { label, level: 1, zones, platform: 'android' });
      const paired = devices.pair(created.pairCode, 'android');
      return { id: paired.deviceId, key: paired.deviceKey };
    };
    const alarm = (detector = 'D-06') => {
      engine.handleDetectorMessage(detector, { state: 'alarm' });
      return db.prepare('SELECT id FROM incident WHERE detector_id = ? ORDER BY id DESC LIMIT 1').get(detector) as { id: number };
    };
    /** Ce que signe l'application au moment du clic. */
    const signed = (d: { id: number; key: string }, incidentId: number, ts = clock.t): Entry => ({ deviceId: d.id, incidentId, ts, sig: ackSignature(deviceKeyHash(d.key), SITE, d.id, incidentId, ts) });
    const incident = (id: number) => db.prepare('SELECT status, acked_by AS ackedBy FROM incident WHERE id = ?').get(id) as { status: string; ackedBy: string | null };
    const audits = (action?: string) =>
      (db.prepare('SELECT actor, action, incident_id AS incidentId, details FROM audit_log ORDER BY id').all() as { actor: string; action: string; incidentId: number | null; details: string | null }[]).filter((e) => !action || e.action === action);
    /** Tous les identifiants rendus « done » au portail. */
    const sentDone = () => [...new Set(portal.calls.flatMap((c) => (JSON.parse(c.body) as { done: number[] }).done))].sort((a, b) => a - b);
    /** Avance l'horloge d'une periode lente et fait un tour. */
    const later = async (ms = RELAY_IDLE_MS) => {
      clock.t += ms;
      await relay.tick();
    };
    return { db, clock, engine, devices, portal, relay, deps, device, alarm, signed, incident, audits, sentDone, later };
  }

  it('jeton propre a chaque appareil, adresse du portail ; rien sans portail complet', async () => {
    const t = setup();
    assert.deepEqual(t.relay.deviceRelay(7), { url: 'https://suivi.example.org/suivi', siteId: SITE, token: relayToken(KEY, SITE, 7) });
    assert.deepEqual(t.relay.status(), { active: true, portalHost: 'suivi.example.org', announcedHost: 'suivi.example.org' });
    for (const portal of [{ ...PORTAL, everyS: 0 }, { ...PORTAL, url: '' }, { ...PORTAL, url: 'http://suivi.example.org/api/ingest' }, { ...PORTAL, siteId: 'A B' }, { ...PORTAL, key: 'x'.repeat(31) }]) {
      const off = setup({ portal });
      off.device('Garde');
      off.alarm();
      await off.relay.tick();
      off.relay.start();
      off.relay.stop();
      assert.equal(off.relay.deviceRelay(1), null);
      assert.deepEqual(off.relay.status(), { active: false, portalHost: null, announcedHost: null });
      assert.equal(off.portal.calls.length, 0);
    }
  });

  it('releve active mais non annoncee : portail local, ou PSIM_ALERT_RELAY_URL invalide ; la releve vise toujours le portail', async () => {
    const local = setup({ portal: { ...PORTAL, url: 'http://127.0.0.1:9/api/ingest' } });
    assert.equal(local.relay.deviceRelay(1), null);
    assert.equal(local.relay.status().active, true);
    local.device('Garde');
    await local.relay.tick();
    assert.equal(local.portal.calls[0].url, 'http://127.0.0.1:9/api/relay/pull');

    const other = setup({ relayUrl: 'https://autre.example' });
    other.device('Garde');
    await other.relay.tick();
    assert.equal(other.relay.deviceRelay(1)?.url, 'https://autre.example');
    assert.equal(other.portal.calls[0].url, 'https://suivi.example.org/suivi/api/relay/pull');
    assert.equal(setup({ relayUrl: 'http://autre.example' }).relay.deviceRelay(1), null);
  });

  it('aucune releve sans appareil actif et appaire', async () => {
    const t = setup();
    t.alarm();
    await t.relay.tick();
    t.devices.create('admin', { label: 'En attente', level: 1, zones: null, platform: 'android' });
    await t.later();
    const d = t.device('Garde');
    t.devices.update('admin', d.id, { active: false });
    await t.later();
    assert.equal(t.portal.calls.length, 0);
    t.devices.update('admin', d.id, { active: true });
    await t.later();
    assert.equal(t.portal.calls.length, 1);
  });

  it('envoi signe comme un resume, corps exactement {"done":[]}, redirections refusees', async () => {
    const t = setup();
    t.device('Garde');
    await t.relay.tick();
    const call = t.portal.calls[0];
    assert.equal(call.body, '{"done":[]}');
    assert.equal(call.redirect, 'error');
    assert.equal(call.headers[SITE_HEADER], SITE);
    assert.equal(call.headers[TIME_HEADER], String(T0));
    assert.equal(call.headers[SIGNATURE_HEADER], sign(KEY, SITE, T0, call.body));
  });

  it('cadence : 30 s au calme (gigue toleree), 5 s tant qu une alarme attend ; une horloge qui recule ne bloque pas', async () => {
    const t = setup();
    const d = t.device('Garde');
    const count = () => t.portal.calls.length;
    await t.relay.tick();
    assert.equal(count(), 1, 'au demarrage');
    for (let i = 0; i < 5; i++) await t.later(RELAY_TICK_MS);
    assert.equal(count(), 1);
    await t.later(RELAY_TICK_MS - 3);
    assert.equal(count(), 2, 'une minuterie en avance de 3 ms ne fait pas attendre 35 s');
    const incident = t.alarm();
    await t.later(RELAY_TICK_MS);
    await t.later(RELAY_TICK_MS);
    assert.equal(count(), 4);
    t.devices.acknowledge(d.id, incident.id);
    await t.later(RELAY_TICK_MS);
    assert.equal(count(), 4, 'alarme acquittee : de nouveau 30 s');
    await t.later(-HOUR);
    assert.equal(count(), 5);
  });

  it('start() releve tout de suite puis au rythme de la minuterie ; stop() arrete tout', async () => {
    mock.timers.enable({ apis: ['setInterval'] });
    const t = setup();
    t.device('Garde');
    t.alarm();
    const settle = () => new Promise((r) => setImmediate(r));
    t.relay.start();
    t.relay.start();
    await settle();
    assert.equal(t.portal.calls.length, 1);
    t.clock.t += RELAY_TICK_MS;
    mock.timers.tick(RELAY_TICK_MS);
    await settle();
    assert.equal(t.portal.calls.length, 2);
    t.relay.stop();
    t.clock.t += HOUR;
    mock.timers.tick(HOUR);
    t.relay.start();
    await t.relay.tick();
    assert.equal(t.portal.calls.length, 2);
    mock.timers.reset();
  });

  it('confirmation valide : acquitte au nom de l appareil, le journal dit « par le relais Internet », puis done', async () => {
    const t = setup();
    const d = t.device('Garde 1');
    const incident = t.alarm();
    t.clock.t += 10 * S;
    const entry = t.portal.push(t.signed(d, incident.id));
    await t.relay.tick();
    assert.deepEqual({ ...t.incident(incident.id) }, { status: 'acknowledged', ackedBy: 'Garde 1' });
    const [line] = t.audits('alert_device_ack');
    assert.deepEqual([line.actor, line.incidentId, line.details], ['Garde 1', incident.id, 'appareil n°1 « Garde 1 », par le relais Internet']);
    assert.equal(t.portal.calls.length, 2, 'une releve de plus tout de suite pour retirer l entree');
    assert.deepEqual(t.sentDone(), [entry.id]);
    assert.deepEqual(t.portal.queue, []);
    await t.later();
    assert.equal(t.portal.calls.at(-1)!.body, '{"done":[]}');
    assert.deepEqual(t.audits('alert_relay_refused'), []);
  });

  it('refus apres signature valide : une ligne avec le motif, entree marquee done, rien acquitte', async () => {
    const t = setup();
    const d = t.device('Garde');
    const office = t.device('Bureaux', ['Bureaux']);
    const incident = t.alarm();
    const cases: [string, Entry, RegExp][] = [
      ['hors zone', t.signed(office, incident.id), /Alarme introuvable/],
      ['incident inconnu', t.signed(d, 999), /Alarme introuvable/],
      ['perimee', t.signed(d, incident.id, T0 - 24 * HOUR), /perimee/],
      ['future', t.signed(d, incident.id, T0 + MAX_SKEW_MS + 1), /futur/],
      ['relance posterieure', t.signed(d, incident.id, T0 - S), /relancée/],
    ];
    for (const [, entry] of cases) t.portal.push(entry);
    await t.relay.tick();
    const lines = t.audits('alert_relay_refused');
    assert.equal(lines.length, cases.length);
    cases.forEach(([name, entry, reason], i) => {
      assert.match(lines[i].details!, reason, name);
      assert.match(lines[i].details!, new RegExp(`appareil n°${entry.deviceId as number}, incident n°${entry.incidentId as number} : `), name);
      assert.equal(lines[i].incidentId, entry.incidentId);
    });
    assert.deepEqual(t.sentDone(), [1, 2, 3, 4, 5]);
    assert.equal(t.incident(incident.id).status, 'open');

    t.engine.acknowledge(incident.id, 'oscar');
    t.portal.push(t.signed(d, incident.id, T0 + S));
    await t.later();
    assert.match(t.audits('alert_relay_refused').at(-1)!.details!, /deja acquitte/);
    assert.equal(t.incident(incident.id).ackedBy, 'oscar');
  });

  it('non verifiable : marquee done, une seule ligne groupee par 10 minutes', async () => {
    const t = setup();
    const d = t.device('Garde');
    const suspended = t.device('Suspendu');
    const gone = t.device('Revoque');
    t.devices.update('admin', suspended.id, { active: false });
    t.devices.remove('admin', gone.id);
    const waiting = t.devices.create('admin', { label: 'En attente', level: 1, zones: null, platform: 'android' }).device;
    const incident = t.alarm();
    const good = t.signed(d, incident.id);
    const bad: Entry[] = [
      { ...good, sig: 'a'.repeat(64) },
      { ...good, sig: (good.sig as string).toUpperCase() },
      { ...good, deviceId: String(d.id) },
      { ...good, incidentId: 0 },
      { ...good, ts: 1.5 },
      { ...good, ts: undefined },
      { ...good, sig: { toString: 'x' } },
      { ...good, deviceId: 999 },
      { ...good, deviceId: waiting.id },
      { ...good, incidentId: incident.id + 1 },
      t.signed(suspended, incident.id),
      t.signed(gone, incident.id),
    ];
    for (const e of bad) t.portal.push(e);
    await t.relay.tick();
    assert.deepEqual(t.sentDone(), bad.map((_, i) => i + 1));
    assert.equal(t.audits('alert_relay_refused').length, 1);
    assert.match(t.audits('alert_relay_refused')[0].details!, new RegExp(`${bad.length} confirmation`));
    assert.equal(t.incident(incident.id).status, 'open');

    for (let i = 0; i < 20; i++) {
      t.portal.push({ ...good, sig: 'b'.repeat(64) });
      await t.later(RELAY_TICK_MS);
    }
    assert.equal(t.audits('alert_relay_refused').length, 1);
    await t.later(10 * MIN);
    const lines = t.audits('alert_relay_refused');
    assert.equal(lines.length, 2);
    assert.match(lines[1].details!, /: 20 confirmation/);
  });

  it('reponse hostile : entrees sans identifiant ignorees, au plus 500 traitees, jamais d exception', async () => {
    const t = setup();
    t.device('Garde');
    const junk = [null, 3, 'x', [], {}, { id: '4' }, { id: -1 }, { id: 1.5 }];
    t.portal.reply = () => new Response(JSON.stringify({ acks: [...junk, ...Array.from({ length: 700 }, (_, i) => ({ id: i + 1 }))] }));
    await t.relay.tick();
    assert.equal(t.portal.calls.length, 3, 'releves enchainees bornees, meme si le portail repete tout');
    const sent = t.portal.calls.map((c) => (JSON.parse(c.body) as { done: number[] }).done);
    assert.deepEqual(sent.map((s) => s.length), [0, RELAY_MAX_DONE - junk.length, RELAY_MAX_DONE - junk.length]);
    assert.equal(t.audits('alert_relay_refused').length, 1);
  });

  it('une file de plus de 200 est videe en releves enchainees', async () => {
    const t = setup();
    t.device('Garde');
    for (let i = 0; i < 350; i++) t.portal.push({});
    await t.relay.tick();
    assert.equal(t.portal.calls.length, 3);
    assert.deepEqual(t.portal.queue, []);
  });

  it('anti-rejeu : une confirmation deja traitee ne repasse jamais, ni apres une relance ni apres un redemarrage', async () => {
    const t = setup();
    const d = t.device('Garde');
    const incident = t.alarm();
    // Horloge du telephone en avance : son ts reste posterieur a la relance, seul l'anti-rejeu l'arrete.
    const entry = t.signed(d, incident.id, T0 + 9 * MIN);
    t.portal.push(entry);
    await t.relay.tick();
    assert.equal(t.incident(incident.id).status, 'acknowledged');
    t.db.prepare("UPDATE incident SET status = 'open', acked_at = NULL, acked_by = NULL WHERE id = ?").run(incident.id);
    t.clock.t += MIN;
    t.engine.audit('systeme', 'incident_retriggered', { incidentId: incident.id });
    const before = t.audits().length;

    t.portal.push(entry); // meme signature, autre identifiant
    t.portal.push(entry);
    await t.later();
    const restarted = createAlertRelay(t.deps);
    t.portal.push(entry);
    await restarted.tick();
    assert.equal(t.incident(incident.id).status, 'open');
    assert.equal(t.audits().length, before, 'en silence');
    assert.deepEqual(t.portal.queue, []);
  });

  it('confirmation d un appareil suspendu : ne passe pas apres sa reactivation', async () => {
    const t = setup();
    const d = t.device('Garde');
    t.device('Autre');
    const incident = t.alarm();
    const entry = t.signed(d, incident.id);
    t.devices.update('admin', d.id, { active: false });
    t.portal.push(entry);
    await t.relay.tick();
    t.devices.update('admin', d.id, { active: true });
    t.portal.push(entry);
    await t.later();
    assert.equal(t.incident(incident.id).status, 'open');
  });

  it('memoire des signatures purgee apres 24 h 10 ; le rejeu d une tres vieille confirmation ne gonfle pas le journal', async () => {
    const t = setup();
    const d = t.device('Garde');
    const incident = t.alarm();
    const entry = t.signed(d, incident.id);
    t.portal.push(entry);
    await t.relay.tick();
    const remembered = () => (t.db.prepare('SELECT COUNT(*) AS n FROM alert_relay_seen').get() as { n: number }).n;
    assert.equal(remembered(), 1);
    await t.later(24 * HOUR);
    assert.equal(remembered(), 1);
    await t.later(MAX_SKEW_MS);
    assert.equal(remembered(), 0);
    for (let i = 0; i < 10; i++) {
      t.portal.push(entry);
      await t.later(RELAY_IDLE_MS);
    }
    assert.equal(t.audits('alert_relay_refused').length, 1, 'une ligne groupee seulement');
  });

  it('erreur imprevue (base occupee) : ni done ni memorisee, reessayee au tour suivant', async () => {
    let failures = 1;
    const t = setup();
    const relay = createAlertRelay({
      ...t.deps,
      devices: {
        acknowledge: (...args) => {
          if (failures-- > 0) throw new Error('database is locked');
          return t.devices.acknowledge(...args);
        },
      },
    });
    const d = t.device('Garde');
    const incident = t.alarm();
    const entry = t.portal.push(t.signed(d, incident.id));
    await relay.tick();
    assert.equal(t.portal.calls.length, 1);
    assert.deepEqual(t.sentDone(), []);
    assert.equal(t.incident(incident.id).status, 'open');
    t.clock.t += RELAY_TICK_MS;
    await relay.tick();
    assert.equal(t.incident(incident.id).status, 'acknowledged');
    assert.deepEqual(t.sentDone(), [entry.id]);
    assert.equal(output.length, 1);
  });

  it('releve suivante en echec : les done sont gardes jusqu a la reussite', async () => {
    const t = setup();
    const d = t.device('Garde');
    const incident = t.alarm();
    const entry = t.portal.push(t.signed(d, incident.id));
    let first = true;
    t.portal.reply = () => {
      if (!first) return new Response('panne', { status: 500 });
      first = false;
      return new Response(JSON.stringify({ acks: [entry] }));
    };
    await t.relay.tick();
    t.portal.reply = () => new Response('pas du JSON');
    await t.later();
    t.portal.reply = null;
    await t.later();
    await t.later();
    const sent = t.portal.calls.map((c) => c.body);
    assert.deepEqual(sent, ['{"done":[]}', '{"done":[1]}', '{"done":[1]}', '{"done":[1]}', '{"done":[]}']);
  });

  it('portail injoignable, refusant ou illisible : silence complet, nouvel essai ensuite', async () => {
    const t = setup();
    t.device('Garde');
    t.alarm();
    const before = t.audits().length;
    const replies: (() => Response | Promise<Response>)[] = [
      () => Promise.reject(new TypeError('fetch failed')),
      () => new Response('non', { status: 401 }),
      () => new Response(null, { status: 404 }),
      () => new Response(null),
      () => new Response('<html>'),
      () => new Response('null'),
      () => new Response('{"acks":{}}'),
      () => new Response(`{"acks":[${' '.repeat(300 * 1024)}{"id":1}]}`),
    ];
    for (const reply of replies) {
      t.portal.reply = reply;
      await t.later(RELAY_TICK_MS);
    }
    assert.equal(t.portal.calls.length, replies.length);
    assert.ok(t.portal.calls.every((c) => c.body === '{"done":[]}'));
    assert.equal(t.audits().length, before);
    assert.deepEqual(output, []);
  });

  it('une seule releve a la fois ; portail muet abandonne au delai', async () => {
    let started = 0;
    const hang: NonNullable<AlertRelayDeps['fetch']> = (_url, init) => {
      started++;
      return new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('abandon'))));
    };
    const t = setup({ fetch: hang, timeoutMs: 20 });
    t.device('Garde');
    const pending = t.relay.tick();
    t.clock.t += HOUR;
    await t.relay.tick();
    assert.equal(started, 1);
    await pending;
    await t.relay.tick();
    assert.equal(started, 2);
  });

  it('stop() : une reponse tardive ne touche plus la base', async () => {
    let answer!: (r: Response) => void;
    let aborted = false;
    const t = setup({
      fetch: (_url, init) => {
        init.signal.addEventListener('abort', () => (aborted = true));
        return new Promise((resolve) => (answer = resolve));
      },
    });
    const d = t.device('Garde');
    const incident = t.alarm();
    const pending = t.relay.tick();
    t.relay.stop();
    t.db.close();
    answer(new Response(JSON.stringify({ acks: [{ id: 1, ...t.signed(d, incident.id) }] })));
    await pending;
    assert.equal(aborted, true);
    assert.deepEqual(output, []);
  });

  it('aucun secret (cle du site, jeton, signature, cle ou empreinte d appareil) au journal ni a la console', async () => {
    const t = setup();
    const d = t.device('Garde');
    const office = t.device('Bureaux', ['Bureaux']);
    const incident = t.alarm();
    const entries = [t.signed(office, incident.id), t.signed(d, incident.id), { ...t.signed(d, incident.id), sig: 'c'.repeat(64) }];
    for (const e of entries) t.portal.push(e);
    await t.relay.tick();
    const everything = JSON.stringify(t.audits()) + output.join('\n');
    const secrets = [KEY, d.key, deviceKeyHash(d.key), deviceKeyHash(office.key), relayToken(KEY, SITE, d.id), ...entries.map((e) => e.sig as string)];
    for (const secret of secrets) assert.ok(!everything.includes(secret), 'secret trouve');
    assert.ok(ADMIN_ONLY_DETAILS.has('alert_relay_refused'));
  });
});
