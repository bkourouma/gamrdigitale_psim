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
  username: string;
  displayName: string;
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
  buildWatchPayload: (form: unknown) => { imei: string; label: string; username: string };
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
  it('agent : obligatoire, et connu quand la liste l’est', () => {
    assert.match(W.watchAgentProblem('') ?? '', /Choisissez l’agent/);
    assert.match(W.watchAgentProblem(undefined) ?? '', /Choisissez l’agent/);
    assert.equal(W.watchAgentProblem('moussa'), null);
    assert.equal(W.watchAgentProblem('moussa', ['moussa', 'awa']), null);
    assert.match(W.watchAgentProblem('inconnu', ['moussa']) ?? '', /n’existe pas/);
    assert.match(W.watchAgentProblem('moussa', []) ?? '', /n’existe pas/);
    assert.equal(W.watchAgentProblem('moussa', null), null, 'liste inconnue : le serveur tranchera');
  });
  it('formulaire : problemes dans l’ordre des champs, vide si tout est bon', () => {
    assert.deepEqual(W.watchProblems({ imei: '8800000015', label: 'Montre 1', username: 'moussa' }, { agents: ['moussa'] }), []);
    assert.deepEqual(W.watchProblems({ imei: '', label: '', username: '' }).map((p) => p.key), ['imei', 'label', 'username']);
    assert.deepEqual(W.watchProblems({ imei: '12', label: 'ok', username: 'x' }).map((p) => p.key), ['imei']);
    assert.deepEqual(W.watchProblems(null).map((p) => p.key), ['imei', 'label', 'username']);
    assert.deepEqual(W.watchProblems('hostile').map((p) => p.key), ['imei', 'label', 'username']);
  });
  it('corps envoye : IMEI en chiffres, nom normalise et rogne, agent rogne', () => {
    assert.deepEqual(W.buildWatchPayload({ imei: ' 88 0000-0015 ', label: '  Montre 1  ', username: ' moussa ' }), { imei: '8800000015', label: 'Montre 1', username: 'moussa' });
    assert.deepEqual(W.buildWatchPayload(null), { imei: '', label: '', username: '' });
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
      { imei: uniqueImei(), label: 'Montre', username: '' },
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
    assert.deepEqual(W.normalizeWatch({ imei: '8800000015' }), { imei: '8800000015', label: 'Montre sans nom', username: '', displayName: 'Agent inconnu', online: false, lastSeenAt: null, battery: null, position: null, lastSosAt: null });
    assert.equal(W.normalizeWatch({ imei: '8800000015', label: '', username: 'moussa' })?.displayName, 'moussa');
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
  const mk = (label: string, imei: string, lastSosAt: number | null = null): Watch => ({ imei, label, username: 'a', displayName: 'A', online: true, lastSeenAt: NOW, battery: 50, position: null, lastSosAt });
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
  const dialogs = {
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
    assert.deepEqual(options, ['Choisir un agent…', 'Awa Kone (awa)', 'Moussa Traore (moussa)']);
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
    assert.deepEqual(all(s.panel, (e) => e.tagName === 'option').map((o) => o.textContent), ['Chargement des agents…']);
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
    assert.match(s.text(), /créez-en un dans l’onglet Agents/);
    assert.deepEqual(all(s.panel, (e) => e.tagName === 'option').map((o) => o.textContent), ['Aucun agent']);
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
    for (const label of ['Numéro de la montre (IMEI)', 'Nom de la montre', 'Agent qui la porte']) assert.ok(src.includes(label), label);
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
