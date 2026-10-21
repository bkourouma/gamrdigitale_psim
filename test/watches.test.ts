import assert from 'node:assert/strict';
import { connect } from 'node:net';
import { describe, it } from 'node:test';
import { AGENT_SCHEMA, createAgents } from '../server/agents.ts';
import { createUser, setSessionValidator, useSessionStore } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { PsimError, createEngine } from '../server/engine.ts';
import { createUsersService } from '../server/users.ts';
import { isSosStatus, parseFrames, parseLocation, reply, createWatches, STATUS_LOW_BATTERY, STATUS_SOS } from '../server/watches.ts';

const T0 = Date.UTC(2026, 9, 20, 13, 5, 0); // 20/10/2026 13:05:00 UTC
const IMEI = '8800000015';
const frame = (content: string, imei = IMEI, vendor = '3G') => `[${vendor}*${imei}*${content.length.toString(16).padStart(4, '0')}*${content}]`;
const UD = (status = '00000000', valid = 'A') => `UD,201026,130457,${valid},5.345300,N,4.024400,W,0.00,0,0,8,100,72,0,0,${status},7,0,460,0,9360,4073,0`;

function setup() {
  const db = openDb(':memory:');
  const clock = { t: T0 };
  const engine = createEngine(db, () => {}, () => clock.t, { virtualDetector: () => true });
  const users = createUsersService({ db, key: Buffer.alloc(32, 5), now: () => clock.t, audit: (a, b, c) => engine.audit(a, b, c) });
  createUser(db, 'admin', 'admin', 'Mot-de-passe-admin-1', clock.t);
  useSessionStore(db);
  setSessionValidator(users.validateSession);
  const agents = createAgents({ db, engine, users, now: () => clock.t, certPath: null, readSnapshot: () => null, liveStream: () => {} });
  agents.createAgent('admin', { username: 'moussa', displayName: 'Moussa Traore', pin: '90817', zones: [] });
  const watches = createWatches({ db, engine, agents, now: () => clock.t });
  return { db, clock, engine, agents, watches };
}
const enrolled = () => {
  const h = setup();
  h.watches.enrol('admin', { imei: IMEI, label: 'Montre 1', username: 'moussa' });
  return h;
};
const f = (content: string) => parseFrames(frame(content)).frames[0];

describe('trames des montres', () => {
  it('decoupe un flux : trames collees, trame coupee, octets parasites', () => {
    const a = frame('LK,0,0,100');
    const b = frame(UD());
    const cut = a + b.slice(0, 20);
    const r1 = parseFrames('xx' + cut);
    assert.equal(r1.frames.length, 1);
    assert.equal(r1.frames[0].content, 'LK,0,0,100');
    const r2 = parseFrames(r1.rest + b.slice(20));
    assert.equal(r2.frames.length, 1);
    assert.equal(r2.frames[0].imei, IMEI);
    assert.equal(parseFrames(a + b).frames.length, 2);
  });
  it('ecarte une longueur fausse sans perdre la trame suivante', () => {
    const bad = '[3G*8800000015*0099*LK]';
    assert.deepEqual(parseFrames(bad + frame('LK')).frames.map((x) => x.content), ['LK']);
  });
  it('lit la position, l hemisphere et la batterie', () => {
    const loc = parseLocation(UD('00010000'))!;
    assert.equal(loc.at, Date.UTC(2026, 9, 20, 13, 4, 57));
    assert.equal(loc.lat, 5.3453);
    assert.equal(loc.lon, -4.0244);
    assert.equal(loc.battery, 72);
    assert.equal(loc.status, STATUS_SOS);
    assert.equal(parseLocation('UD,xx'), null);
  });
  it('SOS : bit SOS ou cause inconnue, jamais pour une pile faible seule', () => {
    assert.equal(isSosStatus(STATUS_SOS), true);
    assert.equal(isSosStatus(0), true);
    assert.equal(isSosStatus(STATUS_LOW_BATTERY), false);
  });
  it('reponse bien formee', () => {
    assert.equal(reply(f('LK'), 'LK'), '[3G*8800000015*0002*LK]');
  });
});

describe('montres : enrolement et reception', () => {
  it('ignore une montre inconnue', () => {
    const h = setup();
    assert.equal(h.watches.handle(f('LK,0,0,50')), null);
  });
  it('montre inconnue : listee pour l enrolement, retiree une fois enrolee', () => {
    const h = setup();
    h.watches.handle(f('LK,0,0,50'));
    h.watches.handle(f('LK,0,0,50'));
    assert.equal(h.watches.unknown().length, 1);
    assert.equal(h.watches.unknown()[0].frames, 2);
    h.watches.enrol('admin', { imei: IMEI, label: 'M', username: 'moussa' });
    assert.equal(h.watches.unknown().length, 0);
  });
  it('enrolement : IMEI, agent connu, pas de doublon', () => {
    const h = setup();
    assert.throws(() => h.watches.enrol('admin', { imei: '12', label: 'x', username: 'moussa' }), (e) => e instanceof PsimError && e.status === 400);
    assert.throws(() => h.watches.enrol('admin', { imei: IMEI, label: 'x', username: 'nobody' }), (e) => e instanceof PsimError && e.status === 400);
    h.watches.enrol('admin', { imei: IMEI, label: 'Montre 1', username: 'moussa' });
    assert.throws(() => h.watches.enrol('admin', { imei: IMEI, label: 'y', username: 'moussa' }), (e) => e instanceof PsimError && e.status === 409);
  });
  it('battement et position : en ligne, dernier point, batterie', () => {
    const h = enrolled();
    assert.equal(h.watches.handle(f('LK,0,0,88')), '[3G*8800000015*0002*LK]');
    assert.equal(h.watches.handle(f(UD())), '[3G*8800000015*0002*UD]'.replace('0002', '0002'));
    const w = h.watches.list()[0];
    assert.equal(w.online, true);
    assert.equal(w.battery, 72);
    assert.deepEqual(w.position, { lat: 5.3453, lon: -4.0244, at: Date.UTC(2026, 9, 20, 13, 4, 57), valid: true });
    h.clock.t += 11 * 60_000;
    assert.equal(h.watches.list()[0].online, false);
  });
  it('point non valide (V) : le dernier bon point reste', () => {
    const h = enrolled();
    h.watches.handle(f(UD()));
    h.watches.handle(f(UD('00000000', 'V').replace('5.345300', '9.000000')));
    assert.equal(h.watches.list()[0].position?.lat, 5.3453);
  });
  it('SOS : un incident au nom de l agent, avec le point GPS ; repetitions dedoublonnees ; nouvel incident apres 2 min', () => {
    const h = enrolled();
    h.watches.handle(f(UD()));
    const al = f(UD('00010000').replace('UD,', 'AL,'));
    assert.equal(h.watches.handle(al), '[3G*8800000015*0002*AL]');
    h.watches.handle(al);
    h.clock.t += 30_000;
    h.watches.handle(al);
    const sos = h.engine.listAudit(500).filter((a) => a.action === 'sos_sent');
    assert.equal(sos.length, 1);
    assert.match(sos[0].details ?? '', /montre « Montre 1 »/);
    h.clock.t += 2 * 60_000;
    h.watches.handle(al);
    assert.equal(h.engine.listAudit(500).filter((a) => a.action === 'sos_sent').length, 2);
  });
  it('alarme de pile faible seule : pas de SOS', () => {
    const h = enrolled();
    h.watches.handle(f(UD('00000001').replace('UD,', 'AL,')));
    assert.equal(h.engine.listAudit(500).filter((a) => a.action === 'sos_sent').length, 0);
  });
  it('suppression', () => {
    const h = enrolled();
    h.watches.remove('admin', IMEI);
    assert.equal(h.watches.handle(f('LK,0,0,50')), null);
  });
});

describe('montres : connexion TCP reelle', () => {
  it('repond au battement et enregistre un SOS envoye en deux morceaux', async () => {
    const h = enrolled();
    const server = await h.watches.listen(0, '127.0.0.1');
    const port = (server.address() as { port: number }).port;
    const socket = connect(port, '127.0.0.1');
    let got = '';
    socket.setEncoding('latin1').on('data', (d: string) => (got += d));
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await new Promise((r) => socket.once('connect', r));
    socket.write(frame('LK,0,0,90'));
    const al = frame(UD('00010000').replace('UD,', 'AL,'));
    socket.write(al.slice(0, 25));
    await wait(30);
    socket.write(al.slice(25));
    await wait(100);
    socket.destroy();
    server.close();
    assert.equal(got, '[3G*8800000015*0002*LK][3G*8800000015*0002*AL]');
    assert.equal(h.engine.listAudit(500).filter((a) => a.action === 'sos_sent').length, 1);
  });
});

describe('montres : equipement distinct, affectation a un agent', () => {
  it('enrolement sans agent ; affectation, changement et liberation journalises', () => {
    const h = setup();
    h.agents.createAgent('admin', { username: 'awa', displayName: 'Awa Kone', pin: '90817', zones: [] });
    const w = h.watches.enrol('admin', { imei: IMEI, label: 'Montre 1' });
    assert.equal(w.username, null);
    assert.equal(w.displayName, null);
    assert.equal(h.watches.update('admin', IMEI, { username: 'moussa' }).displayName, 'Moussa Traore');
    assert.ok(h.watches.list()[0].assignedAt !== null);
    assert.equal(h.watches.update('admin', IMEI, { username: 'awa' }).username, 'awa');
    assert.equal(h.watches.update('admin', IMEI, { username: null }).username, null);
    assert.equal(h.watches.update('admin', IMEI, { label: 'Montre rouge' }).label, 'Montre rouge');
    assert.deepEqual(h.engine.listAudit(500).filter((a) => a.action === 'agent_watch_assigned').map((a) => a.details).reverse(), [
      'montre « Montre 1 » : aucun agent -> agent moussa',
      'montre « Montre 1 » : agent moussa -> agent awa',
      'montre « Montre 1 » : agent awa -> aucun agent',
    ]);
    assert.throws(() => h.watches.update('admin', IMEI, { username: 'inconnu' }), (e) => e instanceof PsimError && e.status === 400);
    assert.throws(() => h.watches.update('admin', IMEI, {}), (e) => e instanceof PsimError && e.status === 400);
    assert.throws(() => h.watches.update('admin', '99999999', { label: 'x' }), (e) => e instanceof PsimError && e.status === 404);
  });
  it('SOS d une montre sans agent : incident au nom de la montre, GPS dans le texte', () => {
    const h = setup();
    h.watches.enrol('admin', { imei: IMEI, label: 'Montre libre' });
    h.watches.handle(f(UD()));
    h.watches.handle(f(UD('00010000').replace('UD,', 'AL,')));
    const sos = h.engine.listAudit(500).filter((a) => a.action === 'sos_sent');
    assert.equal(sos.length, 1);
    assert.match(sos[0].details ?? '', /montre « Montre libre »/);
    const dev = h.engine.getDevice('A-watch-' + IMEI);
    assert.equal(dev?.name, 'Montre Montre libre');
    // La meme montre, affectee ensuite, alerte au nom de l agent.
    h.clock.t += 3 * 60_000;
    h.watches.update('admin', IMEI, { username: 'moussa' });
    h.watches.handle(f(UD('00010000').replace('UD,', 'AL,')));
    assert.equal(h.engine.listAudit(500).filter((a) => a.action === 'sos_sent').length, 2);
  });
  it('agent affecte supprime : le SOS part quand meme', () => {
    const h = enrolled();
    h.db.prepare('DELETE FROM agent_profile WHERE username = ?').run('moussa');
    h.watches.handle(f(UD('00010000').replace('UD,', 'AL,')));
    assert.equal(h.engine.listAudit(500).filter((a) => a.action === 'sos_sent').length, 1);
  });
  it('ancienne table (agent obligatoire) : migree sans perdre la montre', () => {
    const db = openDb(':memory:');
    db.exec(AGENT_SCHEMA);
    db.exec('DROP TABLE IF EXISTS agent_watch');
    db.exec('CREATE TABLE agent_watch (imei TEXT PRIMARY KEY, label TEXT NOT NULL, username TEXT NOT NULL, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, last_seen_at INTEGER, battery INTEGER, lat REAL, lon REAL, fix_at INTEGER, fix_valid INTEGER, last_sos_at INTEGER)');
    db.prepare("INSERT INTO agent_watch (imei, label, username, created_at, created_by) VALUES ('8800000015', 'Vieille', 'moussa', 5, 'admin')").run();
    const engine = createEngine(db, () => {}, () => T0);
    const w = createWatches({ db, engine, agents: { sos: () => ({ incidentId: 1 }) } as never, now: () => T0 });
    assert.equal(w.list()[0].label, 'Vieille');
    assert.equal(w.list()[0].username, 'moussa');
    assert.equal(w.update('admin', IMEI, { username: null }).username, null);
  });
});
