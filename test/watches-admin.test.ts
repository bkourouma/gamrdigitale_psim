/**
 * Ecran « Rondes », rubrique Montres (web/watches-admin.js, web/watches-admin.css).
 *
 * Trois niveaux :
 *  1. les fonctions PURES (validation, textes « il y a N min », lien OpenStreetMap, normalisation, tri), executees telles
 *     quelles sous Node, horloge injectee ; la validation est confrontee au VRAI serveur (server/watches.ts) : ce que le
 *     formulaire accepte, le serveur l'accepte, et inversement ;
 *  2. l'ecran lui-meme, execute sur un faux DOM minimal (aucune page n'est necessaire) : reponses tardives ignorees,
 *     deconnexion, role operateur en lecture seule, enrolement, retrait, rafraichissement qui echoue ;
 *  3. le code servi : CSP stricte (aucun HTML construit, aucun style en ligne), aucun stockage ni journal de console,
 *     lien de carte ouvert avec rel="noopener noreferrer", aucune ressource externe, feuille de style et page branchees.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, it } from 'node:test';
import { createAgents } from '../server/agents.ts';
import { createUser, setSessionValidator, useSessionStore } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { PsimError, createEngine } from '../server/engine.ts';
import { createUsersService } from '../server/users.ts';
import { createWatches } from '../server/watches.ts';

const ROOT = join(import.meta.dirname, '..');
const WEB = join(ROOT, 'web');
// Fins de ligne normalisees : le depot est extrait en CRLF sous Windows (core.autocrlf), les motifs ci-dessous sont ecrits en LF.
const read = (file: string) => readFileSync(join(WEB, file), 'utf8').replace(/\r\n/g, '\n');

interface Problem {
  key: string;
  message: string;
}
interface Watch {
  imei: string;
  label: string;
  username: string | null;
  displayName: string | null;
  assignedAt: number | null;
  online: boolean;
  lastSeenAt: number | null;
  battery: number | null;
  position: { lat: number; lon: number; at: number; valid: boolean } | null;
  lastSosAt: number | null;
}
interface Seen {
  imei: string;
  firstAt: number | null;
  lastAt: number | null;
  frames: number;
}
interface Mod {
  WATCH_IMEI: RegExp;
  MAX_WATCH_LABEL: number;
  LOW_BATTERY: number;
  normalizeImei: (v: unknown) => string;
  imeiProblem: (v: unknown) => string | null;
  watchLabelProblem: (v: unknown) => string | null;
  watchAgentProblem: (v: unknown, list?: string[] | null) => string | null;
  watchProblems: (form: unknown, opts?: { agents?: string[] | null }) => Problem[];
  buildWatchPayload: (form: unknown) => { imei: string; label: string; username: string | null };
  serverProblemKey: (m: unknown) => string | null;
  serverMessage: (m: unknown) => string;
  sinceText: (ts: unknown, now?: number) => string;
  agoText: (ts: unknown, now?: number) => string;
  watchState: (w: unknown, now?: number) => { key: string; label: string; detail: string };
  batteryInfo: (v: unknown) => { known: boolean; percent: number | null; text: string; low: boolean };
  osmLink: (lat: unknown, lon: unknown) => string | null;
  positionInfo: (p: unknown, now?: number) => { known: boolean; text: string; url: string | null };
  sosInfo: (ts: unknown, now?: number) => { key: string; text: string };
  seenText: (s: unknown, now?: number) => string;
  framesText: (n: unknown) => string;
  normalizeWatch: (raw: unknown) => Watch | null;
  normalizeSeen: (raw: unknown) => Seen | null;
  sortWatches: (list: Watch[], now?: number) => Watch[];
  pendingSeen: (list: Seen[], enrolled?: Set<string>) => Seen[];
  agentChoiceLabel: (a: { username: string; displayName: string }) => string;
  buildPatchPayload: (current: unknown, next: unknown) => Record<string, unknown> | null;
  reassignMessage: (before: unknown, after: unknown, label: string) => string | null;
  changeToast: (label: string, body: unknown, agentName?: string | null) => string;
  assignmentInfo: (w: unknown, now?: number) => { key: string; name: string; since: string };
  retireMessage: (w: unknown) => string;
  createWatchesAdmin: (deps: Record<string, unknown>) => { loadWatches: (o?: { background?: boolean }) => Promise<void>; hide: () => void; reset: () => void };
}
const W = (await import(pathToFileURL(join(WEB, 'watches-admin.js')).href)) as Mod;

const NOW = Date.UTC(2026, 9, 20, 13, 5, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;

// ====================================================================================== 1. fonctions pures

describe('montres : numero (IMEI)', () => {
  it('accepte 8 a 20 chiffres, avec ou sans separateurs de recopie', () => {
    for (const ok of ['12345678', '8800000015', '867890123456789', '12345678901234567890', ' 8800000015 ', '86 7890-1234.5678', 867890123456789]) assert.equal(W.imeiProblem(ok), null, String(ok));
  });
  it('refuse le vide, les lettres, les chiffres non latins, trop court, trop long', () => {
    assert.match(W.imeiProblem('') ?? '', /Indiquez le numéro/);
    assert.match(W.imeiProblem(null) ?? '', /Indiquez le numéro/);
    assert.match(W.imeiProblem('   ') ?? '', /Indiquez le numéro/);
    assert.match(W.imeiProblem('86789012345678A') ?? '', /que des chiffres/);
    assert.match(W.imeiProblem('٨٨٠٠٠٠٠٠١٥') ?? '', /que des chiffres/, 'chiffres arabes : le serveur les refuse');
    assert.match(W.imeiProblem('1234567') ?? '', /trop court.*8 chiffres.*vous en avez saisi 7/);
    assert.match(W.imeiProblem('123456789012345678901') ?? '', /trop long.*20 chiffres/);
  });
  it('normalizeImei : chiffres seulement', () => {
    assert.equal(W.normalizeImei(' 86 7890-1234.5678 '), '86789012345678');
    assert.equal(W.normalizeImei(null), '');
    assert.equal(W.normalizeImei(undefined), '');
    assert.equal(W.normalizeImei(12345678), '12345678');
  });
});

describe('montres : nom, agent et formulaire', () => {
  it('nom : 1 a 60 caracteres', () => {
    assert.match(W.watchLabelProblem('') ?? '', /Donnez un nom/);
    assert.match(W.watchLabelProblem('   ') ?? '', /Donnez un nom/);
    assert.match(W.watchLabelProblem(undefined) ?? '', /Donnez un nom/);
    assert.equal(W.watchLabelProblem('M'), null);
    assert.equal(W.watchLabelProblem('x'.repeat(60)), null);
    assert.match(W.watchLabelProblem('x'.repeat(61)) ?? '', /trop long.*60/);
    assert.equal(W.watchLabelProblem('  Montre du portail nord  '), null);
  });
  it('nom : la forme normalisee (NFC) compte, pas le nombre de points de code saisis', () => {
    const decomposed = 'é'.repeat(60); // 120 points de code, 60 caracteres une fois composes
    assert.equal(W.watchLabelProblem(decomposed), null);
    assert.equal(W.buildWatchPayload({ imei: '8800000015', label: decomposed, username: 'a' }).label, 'é'.repeat(60));
  });
  it('nom : refuse caracteres de controle, separateurs de ligne et caracteres invisibles (bidi, largeur nulle)', () => {
    for (const bad of ['Mon\u0007tre', 'Mon\ntre', 'Mon\u2028tre', 'Mon\u202etre', 'Mon\u200btre', 'Mon\u0085tre']) assert.match(W.watchLabelProblem(bad) ?? '', /n’accepte pas/, JSON.stringify(bad));
  });
  it('agent : facultatif, mais connu quand la liste l’est', () => {
    assert.equal(W.watchAgentProblem(''), null, 'montre libre : pas d’agent');
    assert.equal(W.watchAgentProblem(undefined), null);
    assert.equal(W.watchAgentProblem('   ', ['moussa']), null);
    assert.equal(W.watchAgentProblem('moussa'), null);
    assert.equal(W.watchAgentProblem('moussa', ['moussa', 'awa']), null);
    assert.match(W.watchAgentProblem('inconnu', ['moussa']) ?? '', /n’existe pas/);
    assert.match(W.watchAgentProblem('moussa', []) ?? '', /n’existe pas/);
    assert.equal(W.watchAgentProblem('moussa', null), null, 'liste inconnue : le serveur tranchera');
  });
  it('formulaire : problemes dans l’ordre des champs, vide si tout est bon', () => {
    assert.deepEqual(W.watchProblems({ imei: '8800000015', label: 'Montre 1', username: 'moussa' }, { agents: ['moussa'] }), []);
    assert.deepEqual(W.watchProblems({ imei: '', label: '', username: '' }).map((p) => p.key), ['imei', 'label']);
    assert.deepEqual(W.watchProblems({ imei: '8800000015', label: 'M', username: '' }, { agents: ['moussa'] }), [], 'sans agent : accepté');
    assert.deepEqual(W.watchProblems({ imei: '8800000015', label: 'M', username: 'fantome' }, { agents: ['moussa'] }).map((p) => p.key), ['username']);
    assert.deepEqual(W.watchProblems({ imei: '12', label: 'ok', username: 'x' }).map((p) => p.key), ['imei']);
    assert.deepEqual(W.watchProblems(null).map((p) => p.key), ['imei', 'label']);
    assert.deepEqual(W.watchProblems('hostile').map((p) => p.key), ['imei', 'label']);
  });
  it('corps envoye : IMEI en chiffres, nom normalise et rogne, agent rogne', () => {
    assert.deepEqual(W.buildWatchPayload({ imei: ' 88 0000-0015 ', label: '  Montre 1  ', username: ' moussa ' }), { imei: '8800000015', label: 'Montre 1', username: 'moussa' });
    assert.deepEqual(W.buildWatchPayload(null), { imei: '', label: '', username: null });
    assert.equal(W.buildWatchPayload({ imei: '8800000015', label: 'M', username: '  ' }).username, null, 'montre libre : null');
  });
});

describe('montres : messages du serveur remis en francais courant', () => {
  it('reconnait chaque message de server/watches.ts et vise le bon champ', () => {
    const server = readFileSync(join(ROOT, 'server', 'watches.ts'), 'utf8');
    const cases: [string, RegExp, string | null, string][] = [
      ['IMEI : 8 a 20 chiffres', /8 à 20 chiffres/, 'imei', 'IMEI : 8 a 20 chiffres'],
      ['Nom de la montre : 1 a 60 caracteres', /1 à 60 caractères/, 'label', 'Nom de la montre : 1 a ${MAX_LABEL} caracteres'],
      ['Agent inconnu', /n’existe pas/, 'username', 'Agent inconnu'],
      ['Cette montre est deja enrolee', /déjà enrôlée/, 'imei', 'Cette montre est deja enrolee'],
      ['200 montres au plus', /plus de 200 montres/, null, '${MAX_WATCHES} montres au plus'],
      ['Montre introuvable', /n’existe plus/, null, 'Montre introuvable'],
      ['Rien a modifier', /Rien n’a changé/, null, 'Rien a modifier'],
    ];
    for (const [raw, expected, key, fragment] of cases) {
      assert.ok(server.includes(fragment), `message absent de server/watches.ts : ${fragment}`);
      assert.match(W.serverMessage(raw), expected, raw);
      assert.equal(W.serverProblemKey(raw), key, raw);
    }
    assert.equal(W.serverMessage('Session expirée, reconnectez-vous'), 'Session expirée, reconnectez-vous', 'message inconnu : tel quel');
    assert.equal(W.serverMessage(undefined), '');
    assert.equal(W.serverProblemKey(null), null);
  });
});

/** Banc d'essai du vrai serveur : même montage que test/watches.test.ts. */
function realServer() {
  const db = openDb(':memory:');
  const t = NOW;
  const engine = createEngine(db, () => {}, () => t, { virtualDetector: () => true });
  const users = createUsersService({ db, key: Buffer.alloc(32, 5), now: () => t, audit: (a, b, c) => engine.audit(a, b, c) });
  createUser(db, 'admin', 'admin', 'Mot-de-passe-admin-1', t);
  useSessionStore(db);
  setSessionValidator(users.validateSession);
  const agents = createAgents({ db, engine, users, now: () => t, certPath: null, readSnapshot: () => null, liveStream: () => {} });
  agents.createAgent('admin', { username: 'moussa', displayName: 'Moussa Traore', pin: '90817', zones: [] });
  agents.createAgent('admin', { username: 'awa', displayName: 'Awa Kone', pin: '73190', zones: [] });
  return createWatches({ db, engine, agents, now: () => t });
}

describe('montres : le formulaire et le serveur sont d’accord', () => {
  it('ce que le formulaire accepte, le serveur l’accepte ; ce qu’il refuse, le serveur le refuse (400)', () => {
    const server = realServer();
    let n = 0;
    const uniqueImei = () => `88${String(++n).padStart(8, '0')}`;
    const samples: { imei: string; label: string; username: string }[] = [
      { imei: uniqueImei(), label: 'Montre 1', username: 'moussa' },
      { imei: '12345678', label: 'M', username: 'moussa' },
      { imei: '12345678901234567890', label: 'x'.repeat(60), username: 'moussa' },
      { imei: ' 86 7890-1234.5678 ', label: '  Montre rognée  ', username: 'moussa' },
      { imei: '99999999', label: 'é'.repeat(60), username: 'moussa' },
      { imei: '1234567', label: 'Montre', username: 'moussa' },
      { imei: '123456789012345678901', label: 'Montre', username: 'moussa' },
      { imei: '8800abc015', label: 'Montre', username: 'moussa' },
      { imei: '', label: 'Montre', username: 'moussa' },
      { imei: uniqueImei(), label: '', username: 'moussa' },
      { imei: uniqueImei(), label: 'x'.repeat(61), username: 'moussa' },
      { imei: uniqueImei(), label: 'Mon\u202etre', username: 'moussa' },
      { imei: uniqueImei(), label: 'Mon\u200btre', username: 'moussa' },
      { imei: uniqueImei(), label: 'Mon\u0007tre', username: 'moussa' },
      { imei: uniqueImei(), label: 'Montre', username: 'inconnu' },
      { imei: uniqueImei(), label: 'Montre', username: '' }, // libre : acceptée des deux côtés
    ];
    for (const sample of samples) {
      const problems = W.watchProblems(sample, { agents: ['moussa'] });
      const body = W.buildWatchPayload(sample);
      if (problems.length === 0) {
        const view = server.enrol('admin', body);
        assert.equal(view.imei, body.imei, JSON.stringify(sample));
      } else {
        assert.throws(() => server.enrol('admin', body), (e) => e instanceof PsimError && e.status === 400, `${JSON.stringify(sample)} : ${problems.map((p) => p.key)}`);
      }
    }
  });

  it('un doublon est un 409 : son message est traduit et vise le champ du numero', () => {
    const server = realServer();
    server.enrol('admin', { imei: '8800000015', label: 'Une', username: 'moussa' });
    try {
      server.enrol('admin', { imei: '8800000015', label: 'Deux', username: 'moussa' });
      assert.fail('doublon accepte');
    } catch (e) {
      assert.ok(e instanceof PsimError && e.status === 409);
      assert.equal(W.serverProblemKey(e.message), 'imei');
      assert.match(W.serverMessage(e.message), /déjà enrôlée/);
    }
  });

  it('chaque message d’erreur reel du serveur est traduit (aucun reste sans accent)', () => {
    const server = realServer();
    const messages: string[] = [];
    for (const body of [{ imei: '1', label: 'a', username: 'moussa' }, { imei: '12345678', label: '', username: 'moussa' }, { imei: '12345678', label: 'a', username: 'zz' }]) {
      try {
        server.enrol('admin', body);
      } catch (e) {
        messages.push((e as Error).message);
      }
    }
    assert.equal(messages.length, 3);
    for (const m of messages) {
      assert.notEqual(W.serverMessage(m), m, `message non traduit : ${m}`);
      assert.notEqual(W.serverProblemKey(m), null, `champ non repere : ${m}`);
    }
  });
});

describe('montres : affectation, le formulaire et le serveur sont d’accord', () => {
  it('une montre libre est acceptée, puis affectée, changée, libérée et renommée avec les corps que le client construit', () => {
    const server = realServer();
    const created = server.enrol('admin', W.buildWatchPayload({ imei: '8800000015', label: 'Montre 1', username: '' }));
    assert.equal(created.username, null);
    assert.equal(created.displayName, null);
    assert.equal(created.assignedAt, null);
    const steps: { to: string; label: string; expectUser: string | null }[] = [
      { to: 'moussa', label: 'Montre 1', expectUser: 'moussa' },
      { to: 'awa', label: 'Montre 1', expectUser: 'awa' },
      { to: 'awa', label: 'Montre renommée', expectUser: 'awa' },
      { to: '', label: 'Montre renommée', expectUser: null },
    ];
    let current = created as unknown as Watch;
    for (const step of steps) {
      const body = W.buildPatchPayload(current, { label: step.label, username: step.to });
      assert.ok(body, JSON.stringify(step));
      const view = server.update('admin', current.imei, body) as unknown as Watch;
      assert.equal(view.username, step.expectUser, JSON.stringify(step));
      assert.equal(view.label, step.label);
      assert.equal(view.assignedAt === null, step.expectUser === null, 'date d’affectation posée avec l’agent, effacée avec lui');
      current = view;
      assert.equal(W.buildPatchPayload(current, { label: step.label, username: step.to }), null, 'plus rien à changer : aucun appel');
    }
  });

  it('les refus du serveur sont ceux que le client prévoit, et leurs messages sont traduits', () => {
    const server = realServer();
    server.enrol('admin', { imei: '8800000015', label: 'M', username: null });
    assert.notEqual(W.watchAgentProblem('zz', ['moussa', 'awa']), null);
    for (const [body, expected] of [[{ username: 'zz' }, /n’existe pas/], [{}, /Rien n’a changé/], [{ label: '' }, /1 à 60/]] as [Record<string, unknown>, RegExp][]) {
      try {
        server.update('admin', '8800000015', body);
        assert.fail(JSON.stringify(body));
      } catch (e) {
        assert.ok(e instanceof PsimError && e.status === 400, JSON.stringify(body));
        assert.match(W.serverMessage(e.message), expected);
      }
    }
    try {
      server.update('admin', '8800000099', { label: 'x' });
      assert.fail('montre inconnue');
    } catch (e) {
      assert.ok(e instanceof PsimError && e.status === 404);
      assert.match(W.serverMessage(e.message), /n’existe plus/);
    }
  });
});

describe('montres : affectation (textes et corps)', () => {
  const assigned = { imei: '8800000015', label: 'Montre 1', username: 'moussa', displayName: 'Moussa Traore', assignedAt: NOW - 3 * HOUR };
  it('assignmentInfo : affectée (avec la date) ou non affectée (ce n’est pas une anomalie)', () => {
    const a = W.assignmentInfo(assigned, NOW);
    assert.equal(a.key, 'assigned');
    assert.equal(a.name, 'Moussa Traore');
    assert.match(a.since, /^depuis (aujourd’hui|hier|le )/);
    assert.deepEqual(W.assignmentInfo({ ...assigned, username: null, displayName: null, assignedAt: null }, NOW), { key: 'free', name: 'Non affectée', since: '' });
    assert.equal(W.assignmentInfo({ ...assigned, displayName: null }, NOW).name, 'moussa');
    assert.equal(W.assignmentInfo({ ...assigned, assignedAt: Number.NaN }, NOW).since, '');
    assert.equal(W.assignmentInfo(null, NOW).key, 'free');
    assert.equal(W.assignmentInfo({ username: '  ' }, NOW).key, 'free');
  });
  it('retireMessage : dit ce que coûte le retrait, avec ou sans agent', () => {
    assert.match(W.retireMessage(assigned), /si Moussa Traore appuie sur le bouton SOS, personne ne sera prévenu/);
    assert.match(W.retireMessage({ displayName: null, username: null }), /si quelqu’un appuie sur le bouton SOS de la montre, personne ne sera prévenu/);
    assert.match(W.retireMessage(null), /personne ne sera prévenu/);
  });
  it('buildPatchPayload : seulement ce qui change ; null pour libérer ; rien = null', () => {
    assert.deepEqual(W.buildPatchPayload(assigned, { label: 'Montre 1', username: 'awa' }), { username: 'awa' });
    assert.deepEqual(W.buildPatchPayload(assigned, { label: 'Montre 1', username: '' }), { username: null });
    assert.deepEqual(W.buildPatchPayload(assigned, { label: '  Nouveau  ', username: 'moussa' }), { label: 'Nouveau' });
    assert.deepEqual(W.buildPatchPayload(assigned, { label: 'Nouveau', username: 'awa' }), { label: 'Nouveau', username: 'awa' });
    assert.equal(W.buildPatchPayload(assigned, { label: ' Montre 1 ', username: ' moussa ' }), null);
    assert.deepEqual(W.buildPatchPayload({ ...assigned, username: null }, { label: 'Montre 1', username: 'awa' }), { username: 'awa' });
    assert.equal(W.buildPatchPayload({ ...assigned, username: null }, { label: 'Montre 1', username: '' }), null, 'libre reste libre');
    assert.equal(W.buildPatchPayload({ label: 'e\u0301' }, { label: 'é', username: '' }), null, 'même nom une fois normalisé');
    assert.equal(W.buildPatchPayload(null, null), null);
  });
  it('reassignMessage : confirme ce qui retire ou remplace un agent, pas une première affectation', () => {
    assert.equal(W.reassignMessage(null, 'Awa Kone', 'M'), null);
    assert.equal(W.reassignMessage(null, null, 'M'), null);
    assert.equal(W.reassignMessage('Awa Kone', 'Awa Kone', 'M'), null);
    assert.match(W.reassignMessage('Moussa Traore', 'Awa Kone', 'Montre 1') ?? '', /Le SOS et la position de la montre « Montre 1 » seront désormais attribués à Awa Kone, et plus à Moussa Traore/);
    assert.match(W.reassignMessage('Moussa Traore', null, 'Montre 1') ?? '', /ne sera plus attribuée à Moussa Traore.*au nom de la montre seule, sans agent/);
  });
  it('changeToast : dit ce qui a été fait', () => {
    assert.equal(W.changeToast('M', { username: 'awa' }, 'Awa Kone'), 'Montre « M » affectée à Awa Kone');
    assert.equal(W.changeToast('M', { username: 'awa' }), 'Montre « M » affectée à awa');
    assert.equal(W.changeToast('M', { username: null }), 'Montre « M » libérée (plus aucun agent)');
    assert.equal(W.changeToast('N', { label: 'N' }), 'Montre « N » renommée');
    assert.equal(W.changeToast('N', { label: 'N', username: 'awa' }, 'Awa Kone'), 'Montre « N » affectée à Awa Kone et renommée');
    assert.equal(W.changeToast('M', null), 'Montre « M » inchangée');
  });
  it('normalizeWatch : sans agent, ni nom d’agent ni date d’affectation', () => {
    const w = W.normalizeWatch({ imei: '8800000015', label: 'M', username: '', displayName: 'Fantôme', assignedAt: NOW }) as Watch;
    assert.equal(w.username, null);
    assert.equal(w.displayName, null);
    assert.equal(w.assignedAt, null);
    const n = W.normalizeWatch({ imei: '8800000015', label: 'M', username: null }) as Watch;
    assert.deepEqual([n.username, n.displayName, n.assignedAt], [null, null, null]);
    assert.equal((W.normalizeWatch({ imei: '8800000015', username: 'moussa', assignedAt: 'x' }) as Watch).assignedAt, null);
  });
});

describe('montres : durees et textes (horloge injectee)', () => {
  it('sinceText : « depuis … »', () => {
    assert.equal(W.sinceText(NOW - 30_000, NOW), 'depuis moins d’une minute');
    assert.equal(W.sinceText(NOW - MIN, NOW), 'depuis 1 min');
    assert.equal(W.sinceText(NOW - 12 * MIN, NOW), 'depuis 12 min');
    assert.equal(W.sinceText(NOW - 59 * MIN - 59_000, NOW), 'depuis 59 min');
    assert.equal(W.sinceText(NOW - HOUR, NOW), 'depuis 1 h');
    assert.equal(W.sinceText(NOW - 3 * HOUR - 20 * MIN, NOW), 'depuis 3 h');
    assert.equal(W.sinceText(NOW - 24 * HOUR, NOW), 'depuis 1 jour');
    assert.equal(W.sinceText(NOW - 49 * HOUR, NOW), 'depuis 2 jours');
    assert.equal(W.sinceText(NOW + 5 * MIN, NOW), 'depuis moins d’une minute', 'heure dans le futur (horloges decalees)');
  });
  it('sinceText : heure absente ou absurde = vide', () => {
    for (const bad of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, '12', {}, 9e15]) assert.equal(W.sinceText(bad, NOW), '', String(bad));
  });
  it('agoText : « Il y a … », majuscule en tete', () => {
    assert.equal(W.agoText(NOW - 4 * MIN, NOW), 'Il y a 4 min');
    assert.equal(W.agoText(NOW - 2 * HOUR, NOW), 'Il y a 2 h');
    assert.equal(W.agoText(NOW - 3 * 24 * HOUR, NOW), 'Il y a 3 jours');
    assert.equal(W.agoText(NOW - 10_000, NOW), "À l'instant");
    assert.equal(W.agoText(NOW + HOUR, NOW), "À l'instant");
    assert.equal(W.agoText(null, NOW), 'Jamais');
  });
  it('watchState : en ligne, hors ligne depuis N min, jamais vue', () => {
    assert.deepEqual(W.watchState({ online: true, lastSeenAt: NOW - 2 * MIN }, NOW), { key: 'online', label: 'En ligne', detail: 'Dernier signal il y a 2 min' });
    assert.deepEqual(W.watchState({ online: true, lastSeenAt: null }, NOW), { key: 'online', label: 'En ligne', detail: '' });
    assert.deepEqual(W.watchState({ online: false, lastSeenAt: NOW - 12 * MIN }, NOW), { key: 'offline', label: 'Hors ligne depuis 12 min', detail: '' });
    assert.equal(W.watchState({ online: false, lastSeenAt: NOW - 5 * HOUR }, NOW).label, 'Hors ligne depuis 5 h');
    assert.deepEqual(W.watchState({ online: false, lastSeenAt: null }, NOW), { key: 'never', label: 'Jamais connectée', detail: '' });
    assert.equal(W.watchState(null, NOW).key, 'never');
    assert.equal(W.watchState({ online: 'true', lastSeenAt: NOW }, NOW).key, 'offline', 'seul le booleen vrai compte');
  });
  it('batteryInfo : pourcentage, faible a 15 % et moins, jamais inventee', () => {
    assert.deepEqual(W.batteryInfo(72), { known: true, percent: 72, text: '72 %', low: false });
    assert.equal(W.batteryInfo(16).low, false);
    assert.equal(W.batteryInfo(15).low, true);
    assert.deepEqual(W.batteryInfo(0), { known: true, percent: 0, text: '0 %', low: true });
    assert.equal(W.batteryInfo(100.4).text, '100 %');
    assert.equal(W.batteryInfo(250).text, '100 %');
    assert.equal(W.batteryInfo(72.6).percent, 73);
    for (const bad of [null, undefined, Number.NaN, -1, Number.POSITIVE_INFINITY, '50', {}]) assert.deepEqual(W.batteryInfo(bad), { known: false, percent: null, text: 'Inconnue', low: false }, String(bad));
  });
  it('seenText et framesText', () => {
    assert.equal(W.seenText({ lastAt: NOW - 4 * MIN }, NOW), 'Vue il y a 4 min');
    assert.equal(W.seenText({ lastAt: NOW - 5_000 }, NOW), "Vue à l'instant");
    assert.equal(W.seenText({ lastAt: null }, NOW), 'Vue à une heure inconnue');
    assert.equal(W.seenText(null, NOW), 'Vue à une heure inconnue');
    assert.equal(W.framesText(1), '1 message reçu');
    assert.equal(W.framesText(12), '12 messages reçus');
    assert.equal(W.framesText(0), '0 message reçu');
    assert.equal(W.framesText(Number.NaN), '0 message reçu');
    assert.equal(W.framesText('7'), '0 message reçu');
  });
});

describe('montres : position et lien OpenStreetMap', () => {
  it('lien : format exact, sans notation scientifique ni zero negatif', () => {
    assert.equal(W.osmLink(5.3453, -4.0244), 'https://www.openstreetmap.org/?mlat=5.3453&mlon=-4.0244#map=17/5.3453/-4.0244');
    assert.equal(W.osmLink(48.8566, 2.3522), 'https://www.openstreetmap.org/?mlat=48.8566&mlon=2.3522#map=17/48.8566/2.3522');
    assert.equal(W.osmLink(5.12345678, -4.98765432), 'https://www.openstreetmap.org/?mlat=5.123457&mlon=-4.987654#map=17/5.123457/-4.987654');
    assert.equal(W.osmLink(0, 0), 'https://www.openstreetmap.org/?mlat=0&mlon=0#map=17/0/0');
    assert.equal(W.osmLink(1e-9, -1e-9), 'https://www.openstreetmap.org/?mlat=0&mlon=0#map=17/0/0');
    assert.equal(W.osmLink(-90, 180), 'https://www.openstreetmap.org/?mlat=-90&mlon=180#map=17/-90/180');
    assert.equal(W.osmLink(90, -180), 'https://www.openstreetmap.org/?mlat=90&mlon=-180#map=17/90/-180');
    assert.equal(W.osmLink(5, 4), 'https://www.openstreetmap.org/?mlat=5&mlon=4#map=17/5/4');
  });
  it('lien : coordonnees hors bornes ou qui ne sont pas des nombres = aucun lien', () => {
    for (const [lat, lon] of [[90.0001, 0], [-91, 0], [0, 180.5], [0, -181], [Number.NaN, 1], [1, Number.NaN], [Number.POSITIVE_INFINITY, 1], [1, Number.NEGATIVE_INFINITY], ['5.3', '-4.0'], [null, null], [undefined, 1], [{}, []]] as [unknown, unknown][]) assert.equal(W.osmLink(lat, lon), null, `${String(lat)}, ${String(lon)}`);
  });
  it('lien : ne contient que des chiffres, un point et un signe moins apres l’origine (rien d’injectable)', () => {
    const url = W.osmLink(-33.918861, 18.4233) as string;
    assert.match(url, /^https:\/\/www\.openstreetmap\.org\/\?mlat=-?\d+(?:\.\d+)?&mlon=-?\d+(?:\.\d+)?#map=17\/-?\d+(?:\.\d+)?\/-?\d+(?:\.\d+)?$/);
  });
  it('positionInfo : age, lien, point incertain, absence', () => {
    const p = { lat: 5.3453, lon: -4.0244, at: NOW - 4 * MIN, valid: true };
    assert.deepEqual(W.positionInfo(p, NOW), { known: true, text: 'Il y a 4 min', url: 'https://www.openstreetmap.org/?mlat=5.3453&mlon=-4.0244#map=17/5.3453/-4.0244' });
    assert.match(W.positionInfo({ ...p, valid: false }, NOW).text, /Il y a 4 min \(point GPS incertain\)/);
    assert.equal(W.positionInfo({ ...p, at: Number.NaN }, NOW).text, 'Heure inconnue');
    assert.deepEqual(W.positionInfo(null, NOW), { known: false, text: 'Aucune position reçue', url: null });
    assert.deepEqual(W.positionInfo({ lat: 'x', lon: 1, at: NOW }, NOW), { known: false, text: 'Aucune position reçue', url: null });
    assert.equal(W.positionInfo({ lat: 120, lon: 1, at: NOW }, NOW).known, false);
  });
  it('sosInfo : aucun, recent (moins d’une heure), ancien (date)', () => {
    assert.deepEqual(W.sosInfo(null, NOW), { key: 'none', text: 'Aucun SOS' });
    assert.deepEqual(W.sosInfo(NOW - 4 * MIN, NOW), { key: 'recent', text: 'SOS il y a 4 min' });
    assert.deepEqual(W.sosInfo(NOW - 10_000, NOW), { key: 'recent', text: "SOS à l'instant" });
    assert.equal(W.sosInfo(NOW - HOUR + 1, NOW).key, 'recent');
    assert.equal(W.sosInfo(NOW - HOUR, NOW).key, 'old');
    const old = W.sosInfo(NOW - 30 * HOUR, NOW);
    assert.equal(old.key, 'old');
    assert.match(old.text, /^(Hier|Le |Aujourd’hui) ?/);
    assert.match(old.text, /\d{2}:\d{2}$/);
    assert.equal(W.sosInfo(Number.NaN, NOW).key, 'none');
  });
});

describe('montres : normalisation des reponses du serveur', () => {
  const good = {
    imei: '8800000015',
    label: ' Montre 1 ',
    username: 'moussa',
    displayName: 'Moussa Traore',
    assignedAt: NOW - 2 * HOUR,
    online: true,
    lastSeenAt: NOW - MIN,
    battery: 72,
    position: { lat: 5.3453, lon: -4.0244, at: NOW - 2 * MIN, valid: true },
    lastSosAt: NOW - HOUR * 5,
  };
  it('une montre complete est gardee telle quelle (nom rogne)', () => {
    assert.deepEqual(W.normalizeWatch(good), { ...good, label: 'Montre 1' });
  });
  it('champs absents : valeurs par defaut honnetes', () => {
    assert.deepEqual(W.normalizeWatch({ imei: '8800000015' }), { imei: '8800000015', label: 'Montre sans nom', username: null, displayName: null, assignedAt: null, online: false, lastSeenAt: null, battery: null, position: null, lastSosAt: null });
    assert.equal(W.normalizeWatch({ imei: '8800000015', label: '', username: 'moussa' })?.displayName, 'moussa', 'agent sans nom connu : son identifiant');
  });
  it('donnees hostiles : IMEI non conforme = ignoree, le reste est ramene a une forme sure', () => {
    for (const bad of [null, undefined, 'x', 12, [], {}, { imei: 8800000015 }, { imei: '12' }, { imei: '88000000150000000000000' }, { imei: '8800000015<script>' }, { imei: '٨٨٠٠٠٠٠٠١٥' }]) assert.equal(W.normalizeWatch(bad), null, JSON.stringify(bad));
    const w = W.normalizeWatch({ ...good, online: 'yes', lastSeenAt: 'hier', battery: '72', position: { lat: 'a', lon: 1, at: NOW }, lastSosAt: -5 }) as Watch;
    assert.equal(w.online, false);
    assert.equal(w.lastSeenAt, null);
    assert.equal(w.battery, null);
    assert.equal(w.position, null);
    assert.equal(w.lastSosAt, null);
    assert.equal(W.normalizeWatch({ ...good, battery: 400 })?.battery, 100);
    assert.equal(W.normalizeWatch({ ...good, battery: -3 })?.battery, null);
    assert.equal(W.normalizeWatch({ ...good, position: { lat: 91, lon: 0, at: NOW } })?.position, null, 'latitude impossible');
    assert.equal(W.normalizeWatch({ ...good, position: { lat: 1, lon: 1, at: 'x' } })?.position, null, 'point sans heure : inutilisable');
    assert.equal(W.normalizeWatch({ ...good, position: { lat: 1, lon: 1, at: NOW, valid: false } })?.position?.valid, false);
    assert.equal(W.normalizeWatch({ ...good, label: 'x'.repeat(5000) })?.label.length, 200, 'nom demesure borne');
  });
  it('montres vues : IMEI conforme, nombres surs', () => {
    assert.deepEqual(W.normalizeSeen({ imei: '8800000015', firstAt: NOW - HOUR, lastAt: NOW - MIN, frames: 12.7, sample: 'LK,0,0,100' }), { imei: '8800000015', firstAt: NOW - HOUR, lastAt: NOW - MIN, frames: 12 });
    assert.deepEqual(W.normalizeSeen({ imei: '8800000015', firstAt: 'x', lastAt: null, frames: -3 }), { imei: '8800000015', firstAt: null, lastAt: null, frames: 0 });
    for (const bad of [null, 'x', {}, { imei: 'abc' }, { imei: '1' }]) assert.equal(W.normalizeSeen(bad), null);
  });
});

describe('montres : tri et choix', () => {
  const mk = (label: string, imei: string, lastSosAt: number | null = null): Watch => ({ imei, label, username: 'a', displayName: 'A', assignedAt: null, online: true, lastSeenAt: NOW, battery: 50, position: null, lastSosAt });
  it('un SOS recent d’abord, puis par nom (accents et casse ignores), sans modifier la liste recue', () => {
    const list = [mk('Zebre', '10000001'), mk('école', '10000002'), mk('Alpha', '10000003', NOW - HOUR * 3), mk('Beta', '10000004', NOW - MIN)];
    const before = list.map((w) => w.label);
    assert.deepEqual(W.sortWatches(list, NOW).map((w) => w.label), ['Beta', 'Alpha', 'école', 'Zebre']);
    assert.deepEqual(list.map((w) => w.label), before);
  });
  it('a nom egal, l’IMEI departage (ordre stable d’un rafraichissement a l’autre)', () => {
    assert.deepEqual(W.sortWatches([mk('M', '10000009'), mk('M', '10000001')], NOW).map((w) => w.imei), ['10000001', '10000009']);
  });
  it('montres detectees : les plus recentes d’abord, sans celles deja enrolees', () => {
    const seen: Seen[] = [
      { imei: '10000001', firstAt: 1, lastAt: NOW - HOUR, frames: 1 },
      { imei: '10000002', firstAt: 1, lastAt: NOW - MIN, frames: 1 },
      { imei: '10000003', firstAt: 1, lastAt: NOW - 5 * MIN, frames: 1 },
    ];
    assert.deepEqual(W.pendingSeen(seen, new Set(['10000003'])).map((s) => s.imei), ['10000002', '10000001']);
    assert.equal(W.pendingSeen(seen).length, 3);
    assert.equal(seen.length, 3);
  });
  it('libelle d’un agent dans la liste de choix', () => {
    assert.equal(W.agentChoiceLabel({ username: 'marie-dupont', displayName: 'Marie Dupont' }), 'Marie Dupont (marie-dupont)');
    assert.equal(W.agentChoiceLabel({ username: 'moussa', displayName: 'moussa' }), 'moussa');
    assert.equal(W.agentChoiceLabel({ username: 'moussa', displayName: '' }), 'moussa');
  });
});

// ====================================================================================== 2. l'ecran, sur un faux DOM

type Handler = (e: { preventDefault: () => void }) => unknown;
class FakeEl {
  tagName: string;
  attrs = new Map<string, string>();
  children: (FakeEl | string)[] = [];
  parent: FakeEl | null = null;
  listeners = new Map<string, Handler[]>();
  className = '';
  hidden = false;
  disabled = false;
  value = '';
  constructor(tag: string) {
    this.tagName = tag;
  }
  get isConnected() {
    return true;
  }
  get dataset(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.attrs) if (k.startsWith('data-')) out[k.slice(5)] = v;
    return out;
  }
  get textContent(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }
  set textContent(v: string) {
    this.replaceChildren(v);
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  toggleAttribute(k: string, on: boolean) {
    if (on) this.attrs.set(k, '');
    else this.attrs.delete(k);
  }
  get classList() {
    return { toggle: () => undefined };
  }
  addEventListener(type: string, fn: Handler) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  append(...nodes: (FakeEl | string)[]) {
    for (const n of nodes) {
      if (typeof n !== 'string') n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes: (FakeEl | string)[]) {
    for (const c of this.children) if (typeof c !== 'string') c.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  contains(other: FakeEl | null): boolean {
    for (let e: FakeEl | null = other; e; e = e.parent) if (e === this) return true;
    return false;
  }
  closest(sel: string): FakeEl | null {
    for (let e: FakeEl | null = this; e; e = e.parent) if (sel === '[hidden]' && e.hidden) return e;
    return null;
  }
  focus() {
    fakeDoc.activeElement = this;
  }
  scrollIntoView() {}
  select() {}
  querySelector(sel: string): FakeEl | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
  querySelectorAll(sel: string): FakeEl[] {
    const key = /^\[data-key="(.*)"\]$/.exec(sel);
    const attr = /^\[([a-z-]+)\]$/.exec(sel);
    return all(this, (e) => e !== this && (key ? e.attrs.get('data-key') === key[1] : attr ? e.attrs.has(attr[1]) : e.tagName === sel));
  }
  fire(type: string) {
    for (const fn of this.listeners.get(type) ?? []) void fn({ preventDefault() {} });
  }
}
function walk(el: FakeEl, fn: (e: FakeEl) => void) {
  fn(el);
  for (const c of el.children) if (typeof c !== 'string') walk(c, fn);
}
function all(root: FakeEl, pred: (e: FakeEl) => boolean): FakeEl[] {
  const out: FakeEl[] = [];
  walk(root, (e) => {
    if (pred(e)) out.push(e);
  });
  return out;
}
const fakeDoc: { activeElement: FakeEl | null; hidden: boolean; getElementById: (id: string) => FakeEl | null } = { activeElement: null, hidden: false, getElementById: () => null };
function h(tag: string, attrs: Record<string, unknown> = {}, ...children: unknown[]): FakeEl {
  const el = new FakeEl(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'text') el.textContent = String(v);
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v as Handler);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c) el.append(c as FakeEl | string);
  return el;
}
const icon = (name: string) => h('svg', { 'data-icon': name });
const ui = {
  field: (hh: typeof h, label: string, input: FakeEl) => hh('label', { class: 'field' }, hh('span', { text: label }), input),
  setBusy: (b: FakeEl, busy: boolean) => {
    b.disabled = busy;
  },
  markInvalid: (input: FakeEl | null, err: FakeEl, message: string) => {
    err.textContent = message;
    input?.setAttribute('aria-invalid', 'true');
    input?.focus();
  },
  clearInvalid: (form: FakeEl, err: FakeEl) => {
    err.textContent = '';
    for (const e of all(form, (x) => x.attrs.has('aria-invalid'))) e.removeAttribute('aria-invalid');
  },
};
const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

interface Call {
  path: string;
  method: string;
  body?: unknown;
}
type Route = (call: Call) => unknown;

const WATCH = {
  imei: '8800000015',
  label: 'Montre du portail',
  username: 'moussa',
  displayName: 'Moussa Traore',
  assignedAt: NOW - 3 * HOUR,
  online: true,
  lastSeenAt: NOW - 2 * MIN,
  battery: 72,
  position: { lat: 5.3453, lon: -4.0244, at: NOW - 4 * MIN, valid: true },
  lastSosAt: null,
};
const AGENTS = [
  { username: 'moussa', displayName: 'Moussa Traore' },
  { username: 'awa', displayName: 'Awa Kone' },
];

const created: { hide: () => void }[] = [];
function mount({ role = 'admin', username = 'chef', routes = {}, confirm = async () => true }: { role?: string; username?: string; routes?: Record<string, Route>; confirm?: (o: { onConfirm?: () => Promise<unknown> }) => Promise<boolean> } = {}) {
  const panel = new FakeEl('section');
  fakeDoc.activeElement = null;
  fakeDoc.hidden = false;
  fakeDoc.getElementById = (id) => (id === 'pt-panel-watches' ? panel : null);
  const calls: Call[] = [];
  const toasts: string[] = [];
  const me = { role, username };
  const table: Record<string, Route> = {
    'GET /api/watches': () => [WATCH],
    'GET /api/watches/unknown': () => [],
    'GET /api/agents': () => AGENTS,
    ...routes,
  };
  const api = async (path: string, opts: { method?: string; body?: unknown } = {}) => {
    const call = { path, method: opts.method ?? 'GET', body: opts.body };
    calls.push(call);
    const route = table[`${call.method} ${path}`];
    if (!route) throw new Error(`route absente : ${call.method} ${path}`);
    return route(call);
  };
  const dialogRoot = new FakeEl('div');
  let dialogClose: (() => void) | undefined;
  const dialogs = {
    open: (heading: string, content: FakeEl | FakeEl[], opts?: { onClose?: () => void }) => {
      dialogRoot.setAttribute('data-heading', heading);
      dialogRoot.replaceChildren(...[content].flat());
      dialogClose = opts?.onClose;
    },
    close: () => {
      dialogRoot.replaceChildren();
      const done = dialogClose;
      dialogClose = undefined;
      done?.();
    },
    confirm: async (o: { onConfirm?: () => Promise<unknown> }) => {
      if (!(await confirm(o))) return false;
      await o.onConfirm?.();
      return true;
    },
  };
  const view = W.createWatchesAdmin({ api, h, icon, toast: (m: string) => toasts.push(m), dialogs, ui, getMe: () => me, now: () => NOW });
  created.push(view);
  const q = {
    panel,
    dialog: dialogRoot,
    dkey: (k: string) => all(dialogRoot, (e) => e.attrs.get('data-key') === k)[0],
    dtext: () => dialogRoot.textContent,
    dheading: () => dialogRoot.attrs.get('data-heading') ?? '',
    dform: () => all(dialogRoot, (e) => e.tagName === 'form')[0],
    doptions: () => all(dialogRoot, (e) => e.tagName === 'option').map((o) => o.textContent),
    calls,
    toasts,
    me,
    view,
    section: (labelledby: string) => all(panel, (e) => e.tagName === 'section' && e.attrs.get('aria-labelledby') === labelledby)[0],
    rows: (cls: string) => all(panel, (e) => e.tagName === 'table' && e.className.includes(cls)).flatMap((t) => all(t, (e) => e.tagName === 'tbody').flatMap((b) => b.children.filter((c): c is FakeEl => typeof c !== 'string'))),
    key: (k: string) => all(panel, (e) => e.attrs.get('data-key') === k)[0],
    button: (label: string) => all(panel, (e) => e.tagName === 'button' && e.textContent.includes(label))[0],
    text: () => panel.textContent,
  };
  return q;
}
afterEach(() => {
  for (const v of created.splice(0)) v.hide(); // arrete le rafraichissement automatique : le processus de test doit pouvoir s'arreter
  Reflect.deleteProperty(globalThis, 'document');
  Reflect.deleteProperty(globalThis, 'CSS');
});
const install = () => {
  Object.assign(globalThis, { document: fakeDoc, CSS: { escape: (s: string) => s } });
};

describe('ecran Montres : administrateur', () => {
  it('charge la liste, les montres detectees et les agents ; affiche l’etat, la batterie, la position et le lien de carte', async () => {
    install();
    const s = mount({ routes: { 'GET /api/watches/unknown': () => [{ imei: '8800000099', firstAt: NOW - HOUR, lastAt: NOW - 3 * MIN, frames: 4, sample: 'LK' }, { imei: WATCH.imei, firstAt: 1, lastAt: NOW, frames: 1, sample: '' }] } });
    await s.view.loadWatches();
    await settle();
    assert.deepEqual(s.calls.map((c) => `${c.method} ${c.path}`).sort(), ['GET /api/agents', 'GET /api/watches', 'GET /api/watches/unknown']);
    const [row] = s.rows('wa-table');
    const text = row.textContent;
    for (const expected of ['Montre du portail', 'IMEI 8800000015', 'Moussa Traore', 'En ligne', 'Dernier signal il y a 2 min', '72 %', 'Il y a 4 min', 'Voir sur la carte', 'Aucun SOS', 'Retirer']) assert.ok(text.includes(expected), `« ${expected} » absent de : ${text}`);
    const link = all(row, (e) => e.tagName === 'a')[0];
    assert.equal(link.attrs.get('href'), 'https://www.openstreetmap.org/?mlat=5.3453&mlon=-4.0244#map=17/5.3453/-4.0244');
    assert.equal(link.attrs.get('target'), '_blank');
    assert.equal(link.attrs.get('rel'), 'noopener noreferrer');
    assert.match(link.textContent, /s’ouvre dans un nouvel onglet/);
    assert.match(s.text(), /Mis à jour à \d{2}:\d{2}/);
    // La montre deja enrolee n'est plus proposee dans « detectees » ; l'autre l'est, avec son âge.
    const seen = s.rows('wa-seen');
    assert.equal(seen.length, 1);
    assert.ok(seen[0].textContent.includes('8800000099') && seen[0].textContent.includes('Vue il y a 3 min') && seen[0].textContent.includes('4 messages reçus'));
    assert.equal(s.section('wa-seen-title').hidden, false);
    assert.equal(s.section('wa-enrol-title').hidden, false);
    const options = all(s.panel, (e) => e.tagName === 'option').map((o) => o.textContent);
    assert.deepEqual(options, ['Aucun agent (montre libre)', 'Awa Kone (awa)', 'Moussa Traore (moussa)']);
  });

  it('hors ligne depuis N min, batterie faible, jamais de position et SOS recent : dit en mots', async () => {
    install();
    const s = mount({
      routes: {
        'GET /api/watches': () => [
          { ...WATCH, online: false, lastSeenAt: NOW - 25 * MIN, battery: 9, position: null, lastSosAt: NOW - 5 * MIN },
          { ...WATCH, imei: '8800000016', label: 'Neuve', online: false, lastSeenAt: null, battery: null, position: null },
        ],
      },
    });
    await s.view.loadWatches();
    await settle();
    const rows = s.rows('wa-table');
    assert.equal(rows.length, 2);
    assert.ok(rows[0].textContent.includes('Montre du portail'), 'le SOS recent passe en tete');
    for (const expected of ['Hors ligne depuis 25 min', '9 %', 'Batterie faible', 'Aucune position reçue', 'SOS il y a 5 min']) assert.ok(rows[0].textContent.includes(expected), `« ${expected} » absent`);
    assert.equal(all(rows[0], (e) => e.tagName === 'a').length, 0, 'pas de position, pas de lien');
    assert.equal(rows[0].className, 'wa-sos');
    for (const expected of ['Jamais connectée', 'Inconnue', 'Aucune position reçue', 'Aucun SOS']) assert.ok(rows[1].textContent.includes(expected), `« ${expected} » absent`);
  });

  it('liste vide : invitation a enrôler, qui mene au formulaire', async () => {
    install();
    const s = mount({ routes: { 'GET /api/watches': () => [] } });
    await s.view.loadWatches();
    await settle();
    assert.match(s.text(), /Aucune montre pour l’instant/);
    s.key('w:empty-add').fire('click');
    assert.equal(fakeDoc.activeElement, s.key('w:new:imei'));
  });

  it('« Enrôler » recopie l’IMEI dans le formulaire et passe au nom', async () => {
    install();
    const s = mount({ routes: { 'GET /api/watches/unknown': () => [{ imei: '8800000099', firstAt: 1, lastAt: NOW - MIN, frames: 2, sample: '' }] } });
    await s.view.loadWatches();
    await settle();
    s.key('w:seen:8800000099:enrol').fire('click');
    assert.equal(s.key('w:new:imei').value, '8800000099');
    assert.equal(fakeDoc.activeElement, s.key('w:new:label'));
  });

  it('enrolement invalide : rien n’est envoye, le premier champ fautif est signale', async () => {
    install();
    const s = mount();
    await s.view.loadWatches();
    await settle();
    const before = s.calls.length;
    s.key('w:new:imei').value = '123';
    s.key('w:new:label').value = '';
    const form = all(s.panel, (e) => e.tagName === 'form')[0];
    form.fire('submit');
    await settle();
    assert.equal(s.calls.length, before, 'aucun appel');
    assert.equal(s.key('w:new:imei').attrs.get('aria-invalid'), 'true');
    assert.equal(fakeDoc.activeElement, s.key('w:new:imei'));
    assert.match(all(s.panel, (e) => e.attrs.get('role') === 'alert' && e.className === 'form-error')[0].textContent, /trop court/);
    // Agent hors liste : refuse cote client aussi.
    s.key('w:new:imei').value = '8800000015';
    s.key('w:new:label').value = 'Montre';
    s.key('w:new:agent').value = 'fantome';
    form.fire('submit');
    await settle();
    assert.equal(s.calls.length, before);
    assert.equal(fakeDoc.activeElement, s.key('w:new:agent'));
  });

  it('enrolement valide : corps exact, formulaire vide ensuite, liste rechargee', async () => {
    install();
    let enrolled = false;
    const s = mount({
      routes: {
        'GET /api/watches': () => (enrolled ? [WATCH] : []),
        'POST /api/watches': () => {
          enrolled = true;
          return WATCH;
        },
      },
    });
    await s.view.loadWatches();
    await settle();
    s.key('w:new:imei').value = ' 88 0000-0015 ';
    s.key('w:new:label').value = '  Montre du portail  ';
    s.key('w:new:agent').value = 'moussa';
    all(s.panel, (e) => e.tagName === 'form')[0].fire('submit');
    await settle();
    const post = s.calls.find((c) => c.method === 'POST');
    assert.deepEqual(post, { path: '/api/watches', method: 'POST', body: { imei: '8800000015', label: 'Montre du portail', username: 'moussa' } });
    assert.deepEqual(s.toasts, ['Montre « Montre du portail » enrôlée']);
    assert.equal(s.key('w:new:imei').value, '');
    assert.equal(s.key('w:new:label').value, '');
    assert.equal(s.key('w:new:agent').value, '');
    assert.equal(s.rows('wa-table').length, 1, 'la liste est rechargee');
    assert.equal(s.key('w:new:submit').disabled, false);
  });

  it('erreur du serveur (doublon) : message en francais, sur le champ du numero, saisie conservee', async () => {
    install();
    const s = mount({ routes: { 'POST /api/watches': () => Promise.reject(new Error('Cette montre est deja enrolee')) } });
    await s.view.loadWatches();
    await settle();
    s.key('w:new:imei').value = '8800000015';
    s.key('w:new:label').value = 'Montre';
    s.key('w:new:agent').value = 'moussa';
    all(s.panel, (e) => e.tagName === 'form')[0].fire('submit');
    await settle();
    assert.match(all(s.panel, (e) => e.attrs.get('role') === 'alert' && e.className === 'form-error')[0].textContent, /^Cette montre est déjà enrôlée\.$/);
    assert.equal(s.key('w:new:imei').attrs.get('aria-invalid'), 'true');
    assert.equal(s.key('w:new:imei').value, '8800000015', 'la saisie reste');
    assert.equal(s.key('w:new:submit').disabled, false, 'le bouton est libere');
    assert.deepEqual(s.toasts, []);
  });

  it('retrait : confirmation, puis DELETE sur l’IMEI encode ; refus = aucun appel', async () => {
    install();
    const asked: { heading?: string; message?: string; confirmLabel?: string }[] = [];
    let answer = false;
    const s = mount({
      routes: { 'DELETE /api/watches/8800000015': () => ({ ok: true }) },
      confirm: async (o) => {
        asked.push(o as never);
        return answer;
      },
    });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:retire').fire('click');
    await settle();
    assert.equal(asked.length, 1);
    assert.equal(asked[0].heading, 'Retirer la montre « Montre du portail »');
    assert.match(asked[0].message ?? '', /personne ne sera prévenu/, 'on dit ce que le retrait coute');
    assert.equal(s.calls.some((c) => c.method === 'DELETE'), false, 'refus : rien ne part');
    assert.deepEqual(s.toasts, []);
    answer = true;
    s.key('w:8800000015:retire').fire('click');
    await settle();
    assert.ok(s.calls.some((c) => c.method === 'DELETE' && c.path === '/api/watches/8800000015'));
    assert.deepEqual(s.toasts, ['Montre « Montre du portail » retirée']);
  });

  it('une reponse tardive n’ecrase jamais la plus recente', async () => {
    install();
    const pending: ((v: unknown) => void)[] = [];
    const s = mount({ routes: { 'GET /api/watches': () => new Promise((resolve) => pending.push(resolve)) } });
    const first = s.view.loadWatches();
    const second = s.view.loadWatches();
    await settle();
    assert.equal(pending.length, 2);
    pending[1]([{ ...WATCH, label: 'Recente' }]); // la seconde arrive d'abord
    await settle();
    pending[0]([{ ...WATCH, label: 'Ancienne' }]); // la premiere arrive apres : ignoree
    await Promise.all([first, second]);
    await settle();
    assert.ok(s.text().includes('Recente'));
    assert.ok(!s.text().includes('Ancienne'));
  });

  it('une reponse qui arrive apres la deconnexion n’affiche rien', async () => {
    install();
    let release: (v: unknown) => void = () => {};
    const s = mount({ routes: { 'GET /api/watches': () => new Promise((resolve) => (release = resolve)) } });
    const loading = s.view.loadWatches();
    await settle();
    s.view.reset();
    release([WATCH]);
    await loading;
    await settle();
    assert.ok(!s.text().includes('Montre du portail'));
    assert.match(s.text(), /Chargement…/);
    assert.equal(s.section('wa-seen-title').hidden, true, 'rubrique d’administration refermee avec la session');
    assert.equal(s.section('wa-enrol-title').hidden, true);
  });

  it('un autre compte sur le poste : liste, formulaire et agents du precedent disparaissent', async () => {
    install();
    const s = mount();
    await s.view.loadWatches();
    await settle();
    s.key('w:new:imei').value = '8800000015';
    s.key('w:new:label').value = 'Brouillon';
    s.me.username = 'autre';
    s.me.role = 'operator';
    s.calls.length = 0;
    await s.view.loadWatches();
    await settle();
    assert.equal(s.key('w:new:imei').value, '', 'le brouillon du precedent est efface');
    assert.equal(s.key('w:new:label').value, '');
    assert.deepEqual(all(s.panel, (e) => e.tagName === 'option').map((o) => o.textContent), ['Aucun agent (montre libre)']);
    assert.equal(s.section('wa-enrol-title').hidden, true);
  });

  it('un rafraichissement qui echoue garde la liste et dit de quand elle date', async () => {
    install();
    let fail = false;
    const s = mount({ routes: { 'GET /api/watches': () => (fail ? Promise.reject(new Error('Serveur injoignable')) : [WATCH]) } });
    await s.view.loadWatches();
    await settle();
    fail = true;
    await s.view.loadWatches({ background: true });
    await settle();
    assert.ok(s.text().includes('Montre du portail'), 'la liste reste');
    assert.match(s.text(), /Mise à jour impossible \(Serveur injoignable\)\. Les états affichés datent de \d{2}:\d{2}\./);
  });

  it('premier chargement impossible : message d’erreur et « Réessayer » qui relance', async () => {
    install();
    let fail = true;
    const s = mount({ routes: { 'GET /api/watches': () => (fail ? Promise.reject(new Error('Serveur injoignable')) : [WATCH]) } });
    await s.view.loadWatches();
    await settle();
    assert.match(s.text(), /Liste des montres illisible\. Serveur injoignable\./);
    fail = false;
    s.button('Réessayer').fire('click');
    await settle();
    assert.ok(s.text().includes('Montre du portail'));
  });

  it('la liste des agents ou des montres detectees illisible ne bloque pas la liste principale', async () => {
    install();
    const s = mount({ routes: { 'GET /api/agents': () => Promise.reject(new Error('Agents indisponibles')), 'GET /api/watches/unknown': () => Promise.reject(new Error('Détection indisponible')) } });
    await s.view.loadWatches();
    await settle();
    assert.equal(s.rows('wa-table').length, 1);
    assert.match(s.text(), /Montres détectées illisibles\. Détection indisponible/);
    assert.match(s.text(), /Liste des agents illisible \(Agents indisponibles\)/);
  });

  it('aucun agent : le formulaire dit quoi faire', async () => {
    install();
    const s = mount({ routes: { 'GET /api/agents': () => [] } });
    await s.view.loadWatches();
    await settle();
    assert.match(s.text(), /la montre sera enrôlée sans agent/);
    assert.deepEqual(all(s.panel, (e) => e.tagName === 'option').map((o) => o.textContent), ['Aucun agent (montre libre)']);
  });

  it('accepte aussi les listes enveloppees (« { watches: [...] } ») et ignore les elements hostiles', async () => {
    install();
    const s = mount({ routes: { 'GET /api/watches': () => ({ watches: [WATCH, null, 'x', { imei: 'pas-un-imei' }, { ...WATCH, imei: '8800000017', label: '<img src=x onerror=alert(1)>' }] }) } });
    await s.view.loadWatches();
    await settle();
    assert.equal(s.rows('wa-table').length, 2);
    assert.ok(s.text().includes('<img src=x onerror=alert(1)>'), 'affiche tel quel, comme du texte');
    assert.equal(all(s.panel, (e) => e.tagName === 'img').length, 0, 'jamais interprete comme du HTML');
  });
});

describe('ecran Montres : affectation, changement d’agent, liberation', () => {
  const FREE = { ...WATCH, username: null, displayName: null, assignedAt: null };
  /** Montre dont l'état suit les PATCH reçus, comme le serveur. */
  function stateful(initial: typeof WATCH | typeof FREE, patch?: (body: Record<string, unknown>) => unknown) {
    let current: Record<string, unknown> = { ...initial };
    return {
      'GET /api/watches': () => [current],
      'PATCH /api/watches/8800000015': (call: Call) => {
        const body = call.body as Record<string, unknown>;
        const result = patch?.(body);
        if (result instanceof Promise) return result;
        current = { ...current, ...('label' in body ? { label: body.label } : {}), ...('username' in body ? { username: body.username, displayName: body.username === 'awa' ? 'Awa Kone' : body.username === 'moussa' ? 'Moussa Traore' : null, assignedAt: body.username ? NOW : null } : {}) };
        return current;
      },
    };
  }
  const pick = (s: ReturnType<typeof mount>, username: string) => {
    s.dkey('w:8800000015:assign-agent').value = username;
  };

  it('liste : « Affectée à … depuis … » ou « Non affectée » (distinct d’une erreur)', async () => {
    install();
    const s = mount({ routes: { 'GET /api/watches': () => [WATCH, { ...FREE, imei: '8800000016', label: 'Libre' }] } });
    await s.view.loadWatches();
    await settle();
    const [free, assigned] = s.rows('wa-table'); // tri par nom : « Libre » avant « Montre du portail »
    assert.match(assigned.textContent, /Moussa Traore/);
    assert.match(assigned.textContent, /depuis (aujourd’hui|hier|le )/);
    assert.ok(assigned.textContent.includes('Changer d’agent'));
    assert.ok(free.textContent.includes('Non affectée') && free.textContent.includes('Son SOS est traité quand même.'));
    assert.ok(free.textContent.includes('Affecter'));
    const tag = all(free, (e) => e.className.includes('tag'))[0];
    assert.ok(tag.className.includes('is-info') && !tag.className.includes('is-alarm'), 'information, pas alarme');
    assert.ok(s.text().includes('Affectation'), 'colonne Affectation');
  });

  it('affecter une montre libre : pas de confirmation, PATCH {username}, liste rechargée', async () => {
    install();
    const s = mount({ routes: stateful(FREE) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    assert.equal(s.dheading(), 'Affecter la montre « Montre du portail »');
    assert.deepEqual(s.doptions(), ['Aucun agent (montre libre)', 'Awa Kone (awa)', 'Moussa Traore (moussa)']);
    assert.equal(s.dkey('w:8800000015:assign-agent').value, '');
    pick(s, 'awa');
    s.dform().fire('submit');
    await settle();
    assert.deepEqual(s.calls.filter((c) => c.method === 'PATCH').map((c) => c.body), [{ username: 'awa' }]);
    assert.equal(s.dialog.children.length, 0, 'fenêtre fermée');
    assert.deepEqual(s.toasts, ['Montre « Montre du portail » affectée à Awa Kone']);
    assert.ok(s.rows('wa-table')[0].textContent.includes('Awa Kone'), 'liste rechargée');
  });

  it('changer d’agent : confirmation qui dit ce que ça change, puis PATCH ; « Retour » garde la saisie', async () => {
    install();
    const s = mount({ routes: stateful(WATCH) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    assert.equal(s.dheading(), 'Changer l’agent de la montre « Montre du portail »');
    assert.deepEqual(s.doptions(), ['Aucun agent (libérer la montre)', 'Moussa Traore (moussa)', 'Awa Kone (awa)']);
    assert.equal(s.dkey('w:8800000015:assign-agent').value, 'moussa');
    pick(s, 'awa');
    s.dform().fire('submit');
    await settle();
    assert.equal(s.calls.some((c) => c.method === 'PATCH'), false, 'rien ne part avant la confirmation');
    assert.equal(s.dheading(), 'Changer d’agent ?');
    assert.match(s.dtext(), /attribués à Awa Kone, et plus à Moussa Traore/);
    // Retour : la saisie est rendue.
    s.dkey('w:8800000015:assign-back').fire('click');
    assert.equal(s.dkey('w:8800000015:assign-agent').value, 'awa');
    s.dform().fire('submit');
    await settle();
    s.dkey('w:8800000015:assign-confirm').fire('click');
    await settle();
    assert.deepEqual(s.calls.filter((c) => c.method === 'PATCH').map((c) => c.body), [{ username: 'awa' }]);
    assert.deepEqual(s.toasts, ['Montre « Montre du portail » affectée à Awa Kone']);
    assert.equal(s.dialog.children.length, 0);
  });

  it('libérer : confirmation (montre seule, sans agent), PATCH {username: null}', async () => {
    install();
    const s = mount({ routes: stateful(WATCH) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    pick(s, '');
    s.dform().fire('submit');
    await settle();
    assert.equal(s.dheading(), 'Libérer la montre ?');
    assert.match(s.dtext(), /ne sera plus attribuée à Moussa Traore.*au nom de la montre seule/);
    s.dkey('w:8800000015:assign-confirm').fire('click');
    await settle();
    assert.deepEqual(s.calls.filter((c) => c.method === 'PATCH').map((c) => c.body), [{ username: null }]);
    assert.deepEqual(s.toasts, ['Montre « Montre du portail » libérée (plus aucun agent)']);
    assert.ok(s.rows('wa-table')[0].textContent.includes('Non affectée'));
  });

  it('renommer seulement : pas de confirmation, PATCH {label}', async () => {
    install();
    const s = mount({ routes: stateful(WATCH) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    s.dkey('w:8800000015:assign-label').value = '  Montre du portail sud  ';
    s.dform().fire('submit');
    await settle();
    assert.deepEqual(s.calls.filter((c) => c.method === 'PATCH').map((c) => c.body), [{ label: 'Montre du portail sud' }]);
    assert.deepEqual(s.toasts, ['Montre « Montre du portail sud » renommée']);
    assert.ok(s.rows('wa-table')[0].textContent.includes('Montre du portail sud'));
  });

  it('rien de changé ou nom invalide : aucun appel, message sur place', async () => {
    install();
    const s = mount({ routes: stateful(WATCH) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    s.dform().fire('submit');
    await settle();
    assert.equal(s.calls.some((c) => c.method === 'PATCH'), false);
    assert.match(s.dtext(), /Rien n’a changé/);
    s.dkey('w:8800000015:assign-label').value = '   ';
    s.dform().fire('submit');
    await settle();
    assert.equal(s.calls.some((c) => c.method === 'PATCH'), false);
    assert.match(s.dtext(), /Donnez un nom à la montre/);
    assert.equal(s.dkey('w:8800000015:assign-label').attrs.get('aria-invalid'), 'true');
    s.dkey('w:8800000015:assign-label').value = 'x'.repeat(61);
    s.dform().fire('submit');
    await settle();
    assert.match(s.dtext(), /trop long/);
  });

  it('erreur du serveur : message en français dans la fenêtre, saisie gardée, bouton libéré ; montre disparue : liste actualisée', async () => {
    install();
    const s = mount({ routes: stateful(FREE, () => Promise.reject(new Error('Agent inconnu'))) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    pick(s, 'awa');
    s.dform().fire('submit');
    await settle();
    assert.match(s.dtext(), /Cet agent n’existe pas \(ou plus\)/);
    assert.equal(s.dkey('w:8800000015:assign-agent').attrs.get('aria-invalid'), 'true');
    assert.equal(s.dkey('w:8800000015:assign-agent').value, 'awa', 'la saisie reste');
    assert.equal(s.dkey('w:8800000015:assign-save').disabled, false);
    assert.notEqual(s.dialog.children.length, 0, 'la fenêtre reste ouverte');
    assert.deepEqual(s.toasts, []);
  });

  it('erreur à la confirmation : affichée dans la confirmation, qui reste utilisable ; « Montre introuvable » recharge la liste', async () => {
    install();
    const s = mount({ routes: stateful(WATCH, () => Promise.reject(new Error('Montre introuvable'))) });
    await s.view.loadWatches();
    await settle();
    const before = s.calls.filter((c) => c.path === '/api/watches' && c.method === 'GET').length;
    s.key('w:8800000015:assign').fire('click');
    pick(s, '');
    s.dform().fire('submit');
    await settle();
    s.dkey('w:8800000015:assign-confirm').fire('click');
    await settle();
    assert.match(s.dtext(), /Cette montre n’existe plus/);
    assert.equal(s.dkey('w:8800000015:assign-confirm').disabled, false);
    assert.ok(s.calls.filter((c) => c.path === '/api/watches' && c.method === 'GET').length > before, 'la liste est actualisée');
  });

  it('la liste des agents n’est pas encore connue : la fenêtre le dit, et l’agent actuel reste proposé', async () => {
    install();
    const s = mount({ routes: { 'GET /api/agents': () => Promise.reject(new Error('Agents indisponibles')) } });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    assert.deepEqual(s.doptions(), ['Aucun agent (libérer la montre)', 'Moussa Traore (moussa)']);
    assert.match(s.dtext(), /La liste des agents n’est pas chargée/);
  });

  it('une déconnexion ferme la fenêtre ; une réponse partie avant ne change rien', async () => {
    install();
    let release: (v: unknown) => void = () => {};
    const s = mount({ routes: stateful(FREE, () => new Promise((resolve) => (release = resolve))) });
    await s.view.loadWatches();
    await settle();
    s.key('w:8800000015:assign').fire('click');
    pick(s, 'awa');
    s.dform().fire('submit');
    await settle();
    s.view.reset();
    assert.equal(s.dialog.children.length, 0, 'fenêtre fermée');
    release({});
    await settle();
    assert.deepEqual(s.toasts, [], 'aucun message pour une session close');
  });

  it('enrôler sans agent : accepté, corps avec username null', async () => {
    install();
    const s = mount({ routes: { 'POST /api/watches': () => FREE } });
    await s.view.loadWatches();
    await settle();
    s.key('w:new:imei').value = '8800000016';
    s.key('w:new:label').value = 'Montre de réserve';
    all(s.panel, (e) => e.tagName === 'form')[0].fire('submit');
    await settle();
    assert.deepEqual(s.calls.find((c) => c.method === 'POST')?.body, { imei: '8800000016', label: 'Montre de réserve', username: null });
    assert.equal(s.key('w:new:imei').attrs.get('aria-invalid'), undefined);
  });
});

describe('ecran Montres : chef de poste (lecture seule)', () => {
  it('voit la liste mais ni montres detectees, ni formulaire, ni « Retirer » ; n’appelle que ce qu’il peut lire', async () => {
    install();
    const s = mount({ role: 'operator', username: 'chef-poste' });
    await s.view.loadWatches();
    await settle();
    assert.deepEqual(s.calls.map((c) => `${c.method} ${c.path}`), ['GET /api/watches'], 'ni /unknown ni /agents : reserves a l’administrateur');
    assert.equal(s.section('wa-seen-title').hidden, true);
    assert.equal(s.section('wa-enrol-title').hidden, true);
    const [row] = s.rows('wa-table');
    assert.ok(row.textContent.includes('Montre du portail'));
    assert.ok(!row.textContent.includes('Retirer'));
    assert.ok(!row.textContent.includes('Changer d’agent') && !row.textContent.includes('Affecter'), 'ni affecter ni changer d’agent');
    assert.equal(s.key('w:8800000015:assign'), undefined);
    assert.ok(row.textContent.includes('Moussa Traore'), 'mais l’affectation se lit');
    assert.equal(all(s.panel, (e) => e.tagName === 'th' && e.textContent === 'Actions').length, 0);
    assert.match(s.text(), /Lecture seule/);
    assert.ok(all(row, (e) => e.tagName === 'a').length === 1, 'le lien de carte reste disponible');
  });

  it('liste vide : pas de bouton d’enrolement', async () => {
    install();
    const s = mount({ role: 'operator', routes: { 'GET /api/watches': () => [] } });
    await s.view.loadWatches();
    await settle();
    assert.match(s.text(), /Un administrateur peut en ajouter/);
    assert.equal(s.key('w:empty-add'), undefined);
  });
});

// ====================================================================================== 3. code servi

describe('rubrique Montres : page, onglet et code servi (CSP stricte)', () => {
  const html = read('index.html');
  const src = read('watches-admin.js');
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  it('index.html : panneau de l’onglet et feuille de style, apres celle des agents', () => {
    assert.match(html, /<section id="pt-panel-watches" class="pt-panel" role="tabpanel" aria-labelledby="pt-tab-watches"[^>]*hidden><\/section>/);
    assert.match(html, /<link rel="stylesheet" href="watches-admin\.css">/);
    assert.ok(html.indexOf('watches-admin.css') > html.indexOf('agents-admin.css'));
    assert.ok(html.indexOf('pt-panel-watches') > html.indexOf('pt-panel-phones') && html.indexOf('pt-panel-watches') < html.indexOf('pt-panel-journal'));
  });

  it('l’onglet « Montres » existe pour l’administrateur ET l’operateur, entre Telephones et Journal', async () => {
    const patrols = (await import(pathToFileURL(join(WEB, 'patrols.js')).href)) as { tabsFor: (r: string) => { key: string; label: string }[]; tabFromHash: (h: string, r: string) => string | null };
    assert.deepEqual(patrols.tabsFor('admin').map((t) => t.key), ['points', 'routes', 'agents', 'phones', 'watches', 'journal']);
    assert.deepEqual(patrols.tabsFor('operator').map((t) => t.key), ['agents', 'watches', 'journal']);
    assert.equal(patrols.tabsFor('operator').find((t) => t.key === 'watches')?.label, 'Montres');
    assert.equal(patrols.tabFromHash('#/rondes/watches', 'admin'), 'watches');
    assert.equal(patrols.tabFromHash('#/rondes/watches', 'operator'), 'watches');
  });

  it('patrols.js et app.js branchent la rubrique : chargement, masquage, deconnexion', () => {
    const patrols = read('patrols.js');
    assert.match(patrols, /else if \(next === 'watches'\) watches\?\.loadWatches\?\.\(\);/);
    assert.match(patrols, /watches\?\.hide\?\.\(\);/);
    assert.match(patrols, /watches\?\.reset\?\.\(\);/);
    const app = read('app.js');
    assert.match(app, /import \{ createWatchesAdmin \} from '\.\/watches-admin\.js';/);
    assert.match(app, /const watchesAdmin = createWatchesAdmin\(\{ api, h, icon, toast, dialogs, ui, getMe: \(\) => S\.me \}\);/);
    assert.match(app, /agents: agentsAdmin,\s*watches: watchesAdmin,/);
  });

  it('aucun HTML construit, aucun style en ligne, aucun gestionnaire en ligne', () => {
    assert.doesNotMatch(src, /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|eval\(|new Function\(/);
    assert.doesNotMatch(src, /setAttribute\(\s*['"]style['"]/);
    assert.doesNotMatch(src, /\bstyle=\s*["']/);
    assert.doesNotMatch(src, /\bon(click|error|load)=/i);
    assert.doesNotMatch(src, /createObjectURL|data:image|<iframe|<img|<script/i, 'ni image, ni cadre, ni carte integree');
  });

  it('seule importation : les fonctions pures de agents-admin.js', () => {
    const imports = [...src.matchAll(/^import .* from '([^']+)';/gm)].map((m) => m[1]);
    assert.deepEqual(imports, ['./agents-admin.js']);
  });

  it('ni stockage du navigateur, ni journal de console, ni appel reseau direct', () => {
    assert.doesNotMatch(src, /localStorage|sessionStorage|indexedDB|console\.(log|info|debug|warn|error)/);
    assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/, 'tout passe par api()');
    assert.doesNotMatch(code, /Math\.random/);
  });

  it('le lien de carte : OpenStreetMap seulement, dans un nouvel onglet, sans referent ni acces a la fenetre d’origine', () => {
    const hosts = [...code.matchAll(/https?:\/\/[^\s'"`/]+/g)].map((m) => m[0]);
    assert.deepEqual([...new Set(hosts)], ['https://www.openstreetmap.org']);
    assert.match(code, /target: '_blank', rel: 'noopener noreferrer'/);
    assert.doesNotMatch(code, /window\.open/);
    const links = [...code.matchAll(/h\('a',\s*\{[^}]*\}/g)].map((m) => m[0]);
    assert.ok(links.length >= 1);
    for (const link of links) assert.match(link, /target: '_blank', rel: 'noopener noreferrer'/);
  });

  it('le serveur ne depend pas de la CSP pour cette rubrique : aucune ressource externe chargee par la page', () => {
    assert.doesNotMatch(code, /\bsrc:\s*['"`]https?:/);
    assert.doesNotMatch(read('watches-admin.css'), /url\(|@import/);
  });

  it('la feuille de style n’utilise que les jetons du produit (aucune couleur en dur)', () => {
    const css = read('watches-admin.css').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.deepEqual([...css.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]), []);
    assert.match(css, /--control-h\b/, 'cibles tactiles de 44 px');
    for (const cls of [...css.matchAll(/\.(wa-[\w-]+)/g)].map((m) => m[1])) assert.ok(code.includes(cls) || cls === 'wa-sos', `classe CSS jamais posee : ${cls}`);
  });

  it('un etat se dit par une icone ET un mot ; chaque champ a son libelle ; le tableau a un titre', () => {
    for (const label of ['Numéro de la montre (IMEI)', 'Nom de la montre', 'Agent (facultatif)', 'Aucun agent (montre libre)']) assert.ok(src.includes(label), label);
    assert.match(code, /caption/);
    assert.match(code, /icon\('state-ok'\), state\.label/);
    assert.match(code, /icon\('state-offline'\), state\.label/);
    assert.match(code, /'Batterie faible'/);
  });

  it('le numero est explique en mots simples (« numero de serie »), pas seulement par son sigle', () => {
    assert.match(src, /Le numéro de série de la montre/);
    assert.ok(src.includes('Numéro de la montre (IMEI)'));
  });
});
