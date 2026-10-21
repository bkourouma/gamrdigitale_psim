/**
 * Écran « Rondes », rubrique Montres (administrateur : liste, enrôlement, retrait ; chef de poste : liste en lecture seule).
 *
 * Une montre connectée est portée par un agent : elle donne sa dernière position GPS et son bouton SOS (docs/MONTRES.md).
 * Ici on voit, pour chaque montre enrôlée : son nom, son agent, si elle est en ligne, sa batterie, sa dernière position
 * (avec un lien vers OpenStreetMap, ouvert dans un autre onglet : jamais de carte intégrée ni de ressource externe, la CSP
 * du PSIM l'interdit) et son dernier SOS. Les montres inconnues qui se sont annoncées sont proposées à l'enrôlement :
 * « Enrôler » recopie leur numéro (IMEI) dans le formulaire.
 *
 * Règles tenues ici (mêmes conventions que agents-admin.js) :
 *  - le formulaire d'enrôlement est construit une seule fois : un rafraîchissement ne l'efface jamais ;
 *  - les réponses tardives (numéro de requête) et celles qui arrivent après une déconnexion (génération) sont ignorées ;
 *  - un état se dit par une icône ET un mot ; tout texte venu du serveur passe par textContent ;
 *  - aucune donnée n'est conservée dans le navigateur (ni stockage, ni console) ;
 *  - une liste affichée n'est jamais remplacée par une erreur de rafraîchissement : on prévient, et on dit de quand elle date.
 *
 * Le fichier n'importe que des fonctions pures de agents-admin.js et ne touche pas à `document` au chargement : la
 * validation, les textes (« il y a 4 min »), le lien de carte et la normalisation s'exécutent sous Node pour les tests.
 */
import { listOf, normalizeAgent, phoneAgo, whenText } from './agents-admin.js';

// ---------------------------------------------------------------- règles et fonctions pures

/** Mêmes règles que server/watches.ts (IMEI : 8 à 20 chiffres ; nom : 1 à 60 caractères sans caractère de contrôle). */
export const WATCH_IMEI = /^\d{8,20}$/;
export const MAX_WATCH_LABEL = 60;
/** Au-dessous de ce niveau, la batterie est dite faible. */
export const LOW_BATTERY = 15;
/** Un SOS de moins d'une heure est mis en avant ; au-delà, c'est une date. */
export const RECENT_SOS_MS = 60 * 60_000;

const FORBIDDEN_CHAR = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/u;
const AUTO_REFRESH_MS = 30000;
/** Premier choix de toute liste d'agents : la montre reste libre (son SOS est traité quand même, au nom de la montre). */
const FREE_OPTION = 'Aucun agent (montre libre)';
const frSort = (a, b) => a.localeCompare(b, 'fr');
const pad = (n) => String(n).padStart(2, '0');
const plural = (n, one, many = `${one}s`) => `${n} ${n > 1 ? many : one}`;

/** Heure en millisecondes epoch valide (un nombre fini, dans l'intervalle que `Date` sait lire). */
const isTime = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 8.64e15;
const text = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));
const capFirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const clock = (ts) => {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** IMEI tel qu'on l'envoie : chiffres seulement. Espaces, tirets et points de recopie sont retirés (« 86 7890-1234 »). */
export const normalizeImei = (v) => text(v).replace(/[\s.\-]/g, '');

/** Numéro de la montre : 8 à 20 chiffres. Renvoie le message à afficher, ou null. */
export function imeiProblem(imei) {
  const value = normalizeImei(imei);
  if (!value) return 'Indiquez le numéro de la montre (IMEI) : 8 à 20 chiffres.';
  if (!/^\d+$/.test(value)) return 'Le numéro de la montre ne contient que des chiffres : ni lettre, ni symbole.';
  if (!WATCH_IMEI.test(value)) return value.length < 8 ? `Le numéro est trop court : 8 chiffres au moins (vous en avez saisi ${value.length}).` : 'Le numéro est trop long : 20 chiffres au plus.';
  return null;
}

/** Nom d'une montre : 1 à 60 caractères, sans caractère de contrôle ni invisible. Renvoie le message, ou null. */
export function watchLabelProblem(label) {
  const name = text(label).normalize('NFC').trim();
  if (!name) return 'Donnez un nom à la montre, pour la reconnaître dans la liste (ex. « Montre du portail nord »).';
  if (name.length > MAX_WATCH_LABEL) return `Le nom est trop long : ${MAX_WATCH_LABEL} caractères au plus.`;
  if (FORBIDDEN_CHAR.test(name)) return 'Le nom contient un caractère que le PSIM n’accepte pas (invisible ou de contrôle).';
  return null;
}

/** Affectation : facultative (vide = montre libre) ; si un agent est choisi, il doit être connu quand la liste des agents l'est (`usernames` : tableau, ou null si inconnue). */
export function watchAgentProblem(username, usernames = null) {
  const value = text(username).trim();
  if (!value) return null;
  if (Array.isArray(usernames) && !usernames.includes(value)) return 'Cet agent n’existe pas (ou plus) : actualisez la page et choisissez-en un autre.';
  return null;
}

/**
 * Problèmes du formulaire d'enrôlement : `[{ key, message }]`, dans l'ordre des champs (imei, label, username).
 * Forme du formulaire : `{ imei, label, username }`.
 */
export function watchProblems(form, { agents = null } = {}) {
  const f = form && typeof form === 'object' ? form : {};
  const out = [];
  const imei = imeiProblem(f.imei);
  if (imei) out.push({ key: 'imei', message: imei });
  const label = watchLabelProblem(f.label);
  if (label) out.push({ key: 'label', message: label });
  const agent = watchAgentProblem(f.username, agents);
  if (agent) out.push({ key: 'username', message: agent });
  return out;
}

/** Corps de `POST /api/watches` (`username: null` : montre libre). Ne valide rien : l'appelant passe d'abord par `watchProblems`. */
export function buildWatchPayload(form) {
  const f = form && typeof form === 'object' ? form : {};
  return { imei: normalizeImei(f.imei), label: text(f.label).normalize('NFC').trim(), username: text(f.username).trim() || null };
}

const sameName = (a, b) => text(a).normalize('NFC').trim() === text(b).normalize('NFC').trim();

/**
 * Corps de `PATCH /api/watches/:imei` : seulement ce qui change (`label`, `username` : un agent ou null pour libérer).
 * `current` : la montre affichée ; `next` : `{ label, username }` saisis (username vide = libre). Null si rien ne change.
 */
export function buildPatchPayload(current, next) {
  const c = current && typeof current === 'object' ? current : {};
  const n = next && typeof next === 'object' ? next : {};
  const body = {};
  if (!sameName(n.label, c.label)) body.label = text(n.label).normalize('NFC').trim();
  const wanted = text(n.username).trim() || null;
  const before = typeof c.username === 'string' && c.username !== '' ? c.username : null;
  if (wanted !== before) body.username = wanted;
  return Object.keys(body).length ? body : null;
}

/**
 * Ce que change une nouvelle affectation, à faire confirmer : `before` / `after` sont des noms d'agent (ou null).
 * Null quand il n'y a rien à confirmer (aucun changement, ou montre libre qui reçoit un agent).
 */
export function reassignMessage(before, after, label) {
  const from = before ? text(before).trim() : null;
  const to = after ? text(after).trim() : null;
  if (!from || from === to) return null;
  if (!to) return `La montre « ${label} » ne sera plus attribuée à ${from} : son SOS et sa position seront signalés au nom de la montre seule, sans agent. Vous pourrez l’affecter de nouveau à tout moment.`;
  return `Le SOS et la position de la montre « ${label} » seront désormais attribués à ${to}, et plus à ${from}.`;
}

/** Message de confirmation affiché après un changement : « Montre « X » affectée à Y », « libérée », « renommée »… */
export function changeToast(label, body, agentName) {
  const parts = [];
  if (body && 'username' in body) parts.push(body.username ? `affectée à ${agentName || body.username}` : 'libérée (plus aucun agent)');
  if (body && 'label' in body) parts.push('renommée');
  return `Montre « ${label} » ${parts.join(' et ') || 'inchangée'}`;
}

/** Champ du formulaire visé par un message d'erreur du serveur (IMEI, nom, agent), ou null. */
export function serverProblemKey(message) {
  const m = text(message);
  if (/imei|enrol/i.test(m)) return 'imei';
  if (/nom de la montre/i.test(m)) return 'label';
  if (/agent/i.test(m)) return 'username';
  return null;
}

/** Messages du serveur (écrits sans accents) remis en français courant ; tout autre message reste tel quel. */
export function serverMessage(message) {
  const m = text(message).trim();
  if (/^IMEI\b/i.test(m)) return 'Le numéro de la montre (IMEI) doit comporter de 8 à 20 chiffres.';
  if (/^Nom de la montre/i.test(m)) return `Le nom de la montre doit comporter de 1 à ${MAX_WATCH_LABEL} caractères.`;
  if (/^Agent inconnu/i.test(m)) return 'Cet agent n’existe pas (ou plus) : actualisez la liste des agents.';
  if (/deja enrol/i.test(m)) return 'Cette montre est déjà enrôlée.';
  const max = /^(\d+) montres au plus/i.exec(m);
  if (max) return `Le PSIM ne gère pas plus de ${max[1]} montres : retirez-en une avant d’en ajouter.`;
  if (/^Montre introuvable/i.test(m)) return 'Cette montre n’existe plus : la liste va être actualisée.';
  if (/^Rien a modifier/i.test(m)) return 'Rien n’a changé : modifiez le nom ou l’agent avant d’enregistrer.';
  return m;
}

/** « depuis moins d'une minute », « depuis 12 min », « depuis 3 h », « depuis 2 jours » ; vide si l'heure est inconnue. */
export function sinceText(ts, now = Date.now()) {
  if (!isTime(ts)) return '';
  const minutes = Math.floor((now - ts) / 60000);
  if (minutes < 1) return 'depuis moins d’une minute'; // aussi pour une heure légèrement dans le futur (horloges décalées)
  if (minutes < 60) return `depuis ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `depuis ${hours} h`;
  const days = Math.floor(hours / 24);
  return `depuis ${days} ${days > 1 ? 'jours' : 'jour'}`;
}

/** Âge d'un évènement, première lettre en majuscule : « Il y a 4 min », « À l'instant », « Jamais ». */
export const agoText = (ts, now = Date.now()) => capFirst(phoneAgo(ts, now));

/**
 * État de la liaison : `{ key: 'online'|'offline'|'never', label, detail }`. « En ligne » vient du serveur (une montre
 * muette depuis 10 min est hors ligne) ; la durée du silence, de l'heure du dernier signal.
 */
export function watchState(watch, now = Date.now()) {
  const w = watch && typeof watch === 'object' ? watch : {};
  if (w.online === true) return { key: 'online', label: 'En ligne', detail: isTime(w.lastSeenAt) ? `Dernier signal ${phoneAgo(w.lastSeenAt, now)}` : '' };
  if (!isTime(w.lastSeenAt)) return { key: 'never', label: 'Jamais connectée', detail: '' };
  return { key: 'offline', label: `Hors ligne ${sinceText(w.lastSeenAt, now)}`, detail: '' };
}

/** Batterie : `{ known, percent, text, low }`. Une valeur absente ou absurde n'est jamais inventée : « Inconnue ». */
export function batteryInfo(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return { known: false, percent: null, text: 'Inconnue', low: false };
  const percent = Math.min(100, Math.round(value));
  return { known: true, percent, text: `${percent} %`, low: percent <= LOW_BATTERY };
}

const validLat = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 90;
const validLon = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 180;
/** Coordonnée écrite sans notation scientifique, 6 décimales au plus (environ 10 cm). */
const coord = (v) => String(Number(v.toFixed(6)));

/**
 * Lien OpenStreetMap vers un point : `https://www.openstreetmap.org/?mlat=LAT&mlon=LON#map=17/LAT/LON`.
 * Null si les coordonnées ne sont pas des nombres dans les bornes (latitude ±90, longitude ±180) : jamais de lien bancal.
 */
export function osmLink(lat, lon) {
  if (!validLat(lat) || !validLon(lon)) return null;
  const la = coord(lat);
  const lo = coord(lon);
  return `https://www.openstreetmap.org/?mlat=${la}&mlon=${lo}#map=17/${la}/${lo}`;
}

/** Dernière position : `{ known, text, url }`. `text` : « Il y a 4 min » (« Position incertaine » si le GPS n'était pas calé). */
export function positionInfo(position, now = Date.now()) {
  if (!position || typeof position !== 'object' || !validLat(position.lat) || !validLon(position.lon)) return { known: false, text: 'Aucune position reçue', url: null };
  const ago = isTime(position.at) ? agoText(position.at, now) : 'Heure inconnue';
  return { known: true, text: position.valid === false ? `${ago} (point GPS incertain)` : ago, url: osmLink(position.lat, position.lon) };
}

/** Dernier SOS : `{ key: 'none'|'recent'|'old', text }`. Récent (moins d'une heure) : mis en avant. */
export function sosInfo(lastSosAt, now = Date.now()) {
  if (!isTime(lastSosAt)) return { key: 'none', text: 'Aucun SOS' };
  if (now - lastSosAt < RECENT_SOS_MS) return { key: 'recent', text: `SOS ${phoneAgo(lastSosAt, now)}` };
  return { key: 'old', text: capFirst(whenText(lastSosAt, now)) };
}

/**
 * Affectation d'une montre : `{ key: 'assigned'|'free', name, since }`. Une montre libre n'est pas une anomalie : son SOS est
 * traité quand même (au nom de la montre). `since` : « depuis hier à 08:10 », vide si la date est inconnue.
 */
export function assignmentInfo(watch, now = Date.now()) {
  const w = watch && typeof watch === 'object' ? watch : {};
  const username = text(w.username).trim();
  if (!username) return { key: 'free', name: 'Non affectée', since: '' };
  return { key: 'assigned', name: text(w.displayName).trim() || username, since: isTime(w.assignedAt) ? `depuis ${whenText(w.assignedAt, now)}` : '' };
}

/** Ce que coûte le retrait d'une montre, en mots simples (selon qu'elle a un agent ou non). */
export function retireMessage(watch) {
  const w = watch && typeof watch === 'object' ? watch : {};
  const who = text(w.displayName).trim() || text(w.username).trim();
  const press = who ? `si ${who} appuie sur le bouton SOS` : 'si quelqu’un appuie sur le bouton SOS de la montre';
  return `Le PSIM n’écoutera plus cette montre : sa position ne sera plus suivie et, ${press}, personne ne sera prévenu. La montre reste utilisable ; elle réapparaîtra dans « Montres détectées » tant qu’elle se signale.`;
}

/** Montre inconnue vue : « Vue il y a 4 min ». */
export const seenText = (seen, now = Date.now()) => (seen && isTime(seen.lastAt) ? `Vue ${phoneAgo(seen.lastAt, now)}` : 'Vue à une heure inconnue');

/** Nombre de messages reçus d'une montre inconnue : « 1 message reçu », « 12 messages reçus ». */
export const framesText = (n) => {
  const count = typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return `${plural(count, 'message')} ${count > 1 ? 'reçus' : 'reçu'}`;
};

/** Montre tel que le serveur la décrit, ramenée à une forme sûre (champ absent ou hostile : valeur par défaut). */
export function normalizeWatch(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.imei !== 'string' || !WATCH_IMEI.test(raw.imei)) return null;
  const pos = raw.position && typeof raw.position === 'object' ? raw.position : null;
  const position = pos && validLat(pos.lat) && validLon(pos.lon) && isTime(pos.at) ? { lat: pos.lat, lon: pos.lon, at: pos.at, valid: pos.valid !== false } : null;
  const username = text(raw.username).trim().slice(0, 200) || null;
  return {
    imei: raw.imei,
    label: text(raw.label).trim().slice(0, 200) || 'Montre sans nom',
    username,
    displayName: username === null ? null : text(raw.displayName).trim().slice(0, 200) || username,
    assignedAt: username !== null && isTime(raw.assignedAt) ? raw.assignedAt : null,
    online: raw.online === true,
    lastSeenAt: isTime(raw.lastSeenAt) ? raw.lastSeenAt : null,
    battery: typeof raw.battery === 'number' && Number.isFinite(raw.battery) && raw.battery >= 0 ? Math.min(100, Math.round(raw.battery)) : null,
    position,
    lastSosAt: isTime(raw.lastSosAt) ? raw.lastSosAt : null,
  };
}

/** Montre inconnue vue, ramenée à une forme sûre. */
export function normalizeSeen(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.imei !== 'string' || !WATCH_IMEI.test(raw.imei)) return null;
  return {
    imei: raw.imei,
    firstAt: isTime(raw.firstAt) ? raw.firstAt : null,
    lastAt: isTime(raw.lastAt) ? raw.lastAt : null,
    frames: typeof raw.frames === 'number' && Number.isFinite(raw.frames) && raw.frames > 0 ? Math.floor(raw.frames) : 0,
  };
}

/** Un SOS récent d'abord (c'est ce qu'on cherche), puis par nom. Ne modifie pas la liste reçue. */
export function sortWatches(list, now = Date.now()) {
  const recent = (w) => Number(sosInfo(w.lastSosAt, now).key === 'recent');
  return [...list].sort((a, b) => recent(b) - recent(a) || frSort(a.label, b.label) || (a.imei < b.imei ? -1 : a.imei > b.imei ? 1 : 0));
}

/** Montres vues les plus récentes d'abord, sans celles qui viennent d'être enrôlées (`enrolled` : ensemble d'IMEI). */
export function pendingSeen(list, enrolled = new Set()) {
  return [...list].filter((s) => !enrolled.has(s.imei)).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0) || (a.imei < b.imei ? -1 : 1));
}

/** Nom d'un agent dans la liste de choix : « Marie Dupont (marie-dupont) », ou l'identifiant seul s'il n'y a pas de nom. */
export const agentChoiceLabel = (agent) => (agent.displayName && agent.displayName !== agent.username ? `${agent.displayName} (${agent.username})` : agent.username);

// ---------------------------------------------------------------- écran

export function createWatchesAdmin({ api, h, icon, toast, dialogs, ui, getMe = () => null, now: nowFn = () => Date.now() }) {
  const { field, setBusy, markInvalid, clearInvalid } = ui;
  const panel = document.getElementById('pt-panel-watches') ?? h('section');

  /** Génération : change à chaque `reset()`. Une réponse partie avant ne doit rien afficher après. */
  let epoch = 0;
  let owner = null;
  let timer = 0;
  let listReq = 0;
  let seenReq = 0;
  let agentsReq = 0;
  let listLoaded = false;
  let listAt = 0; // heure de la dernière liste reçue
  let seenLoaded = false;
  let watches = [];
  let seenList = [];
  let enrolled = new Set();
  let agentChoices = null; // tableau d'agents, ou null tant que la liste n'est pas connue
  let agentSignature = null; // null : les options ne sont pas encore construites

  const isAdmin = () => getMe()?.role === 'admin';
  const isShown = (el) => el.isConnected && !el.closest('[hidden]');
  const th = (label) => h('th', { scope: 'col', text: label });
  const loadError = (title, err, retry) =>
    h('div', { class: 'notice is-alarm', role: 'alert' }, icon('state-alarm'), h('span', {}, h('strong', { text: `${title} ` }), `${err.message}. `, h('button', { class: 'btn btn-sm', type: 'button', text: 'Réessayer', onclick: retry })));

  /** Nœud <time> (date complète en infobulle) ; « — » si l'heure est absente. */
  function timeNode(ts, label) {
    if (!isTime(ts)) return h('span', { class: 'faint', text: '—' });
    const d = new Date(ts);
    return h('time', { datetime: d.toISOString(), title: d.toLocaleString('fr-FR'), text: label });
  }

  // ---------------------------------------------------------------- focus après un rechargement

  /**
   * Garde le focus à travers la reconstruction d'une liste (principe de agents-admin.js) : la commande qui l'avait est
   * retrouvée par sa clé `data-key` ; si elle a disparu (ligne retirée), le focus va au titre du panneau.
   */
  let pendingFocus = null; // commande qui vient d'agir : désactivée pendant l'envoi, le navigateur lui a retiré le focus
  const takeFocus = () => {
    const a = document.activeElement;
    const key = a && panel.contains(a) && a.dataset.key ? a.dataset.key : !a || a === document.body ? pendingFocus : null;
    pendingFocus = null;
    return key;
  };
  const restoreFocus = (key) => {
    if (!key) return;
    const el = panel.querySelector(`[data-key="${CSS.escape(key)}"]`);
    (el && !el.disabled ? el : document.getElementById('wa-list-title'))?.focus({ preventScroll: Boolean(el) });
  };

  // ================================================================ liste des montres

  const listBox = h('div', { class: 'ag-list' }, h('p', { class: 'muted', text: 'Chargement…' }));
  const updated = h('span', { class: 'hint ag-updated' });
  const refreshBtn = h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': 'Actualiser la liste des montres', 'data-key': 'w:refresh' }, icon('refresh'), 'Actualiser');
  refreshBtn.addEventListener('click', () => loadWatches());

  function stopTimer() {
    clearInterval(timer);
    timer = 0;
  }

  /** Rafraîchissement automatique (liaison, batterie, position) tant que l'onglet est visible. */
  function armTimer() {
    if (timer) return;
    timer = setInterval(() => {
      if (!isShown(panel)) return stopTimer(); // l'onglet n'est plus affiché : on s'arrête seul
      if (document.hidden) return;
      loadWatches({ background: true });
    }, AUTO_REFRESH_MS);
  }

  /** Applique le rôle : le chef de poste lit la liste ; seul l'administrateur voit les montres détectées et le formulaire. */
  function applyRole() {
    const admin = isAdmin();
    seenPanel.hidden = !admin;
    enrolPanel.hidden = !admin;
  }

  async function loadWatches({ background = false } = {}) {
    resetIfOtherAccount();
    applyRole();
    armTimer();
    if (isAdmin()) {
      loadSeen({ background });
      loadAgentChoices();
    }
    const req = ++listReq;
    const ep = epoch;
    try {
      const data = await api('/api/watches');
      if (req !== listReq || ep !== epoch) return; // réponse tardive
      watches = listOf(data, 'watches').map(normalizeWatch).filter(Boolean);
      listAt = nowFn();
      renderWatches();
    } catch (err) {
      if (req !== listReq || ep !== epoch) return;
      if (listLoaded) {
        // La liste affichée reste, mais ses états (« en ligne ») vieillissent : on le dit et on donne l'heure de la dernière mise à jour.
        updated.textContent = `Mise à jour impossible (${err.message}). Les états affichés datent de ${clock(listAt)}. Nouvel essai dans 30 s.`;
      } else {
        updated.textContent = '';
        listBox.replaceChildren(loadError('Liste des montres illisible.', err, () => loadWatches()));
      }
    }
  }

  function renderWatches() {
    const now = nowFn();
    listLoaded = true;
    enrolled = new Set(watches.map((w) => w.imei));
    updated.textContent = `Mis à jour à ${clock(now)}`;
    const key = takeFocus();
    const sorted = sortWatches(watches, now);
    const admin = isAdmin();
    if (sorted.length === 0) {
      listBox.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          icon('clock'),
          h('strong', { text: 'Aucune montre pour l’instant.' }),
          h('span', { text: 'Une montre connectée donne sa position et un bouton SOS. Elle peut être affectée à un agent, ou rester libre.' }),
          admin ? h('button', { class: 'btn btn-primary', type: 'button', 'data-key': 'w:empty-add', onclick: () => enrolForm.focus() }, icon('plus'), 'Enrôler une montre') : h('span', { text: 'Un administrateur peut en ajouter.' }),
        ),
      );
    } else {
      const head = [th('Montre'), th('Affectation'), th('Liaison'), th('Batterie'), th('Dernière position'), th('Dernier SOS')];
      if (admin) head.push(h('th', { scope: 'col' }, h('span', { class: 'sr-only', text: 'Actions' })));
      listBox.replaceChildren(
        h(
          'div',
          { class: 'table-scroll' },
          h('table', { class: 'data adm-stack ag-table wa-table' }, h('caption', { class: 'sr-only', text: plural(sorted.length, 'montre') }), h('thead', {}, h('tr', {}, ...head)), h('tbody', {}, ...sorted.map((w) => watchRow(w, now, admin)))),
        ),
        h('p', { class: 'panel-note', text: admin ? 'Seul le dernier point GPS de chaque montre est gardé : le PSIM ne conserve pas l’historique des déplacements.' : 'Lecture seule : l’enrôlement et le retrait d’une montre se font avec un compte administrateur.' }),
      );
    }
    restoreFocus(key);
    renderSeen(); // une montre qui vient d'être enrôlée ne doit plus être proposée
  }

  function watchRow(w, now, admin) {
    const k = (what) => `w:${w.imei}:${what}`;
    const state = watchState(w, now);
    const battery = batteryInfo(w.battery);
    const pos = positionInfo(w.position, now);
    const sos = sosInfo(w.lastSosAt, now);
    const assign = assignmentInfo(w, now);

    // Liaison : pastille (icône + mots), précision en dessous.
    const liaison =
      state.key === 'online'
        ? h('span', { class: 'ag-state' }, h('span', { class: 'pill is-ok' }, icon('state-ok'), state.label), state.detail ? h('span', { class: 'ag-detail', text: state.detail }) : null)
        : h('span', { class: 'pill is-offline is-dashed' }, icon('state-offline'), state.label);

    const batteryCell = battery.known
      ? h('span', { class: 'wa-cell' }, h('span', { class: battery.low ? 'wa-battery is-low' : 'wa-battery', text: battery.text }), battery.low ? h('span', { class: 'tag is-alarm' }, icon('state-warning'), 'Batterie faible') : null)
      : h('span', { class: 'faint', text: battery.text });

    const positionCell = h(
      'span',
      { class: 'wa-cell' },
      pos.known ? timeNode(w.position.at, pos.text) : h('span', { class: 'faint', text: pos.text }),
      pos.url
        ? h('a', { class: 'btn btn-sm', href: pos.url, target: '_blank', rel: 'noopener noreferrer', 'data-key': k('map') }, icon('external'), 'Voir sur la carte', h('span', { class: 'sr-only', text: ` de ${w.label} (s’ouvre dans un nouvel onglet)` }))
        : null,
    );

    const sosCell =
      sos.key === 'recent'
        ? h('span', { class: 'pill is-alarm' }, icon('state-alarm'), sos.text)
        : sos.key === 'old'
          ? timeNode(w.lastSosAt, sos.text)
          : h('span', { class: 'faint', text: sos.text });

    const cells = [
      h('td', { 'data-label': 'Montre', class: 'adm-who' }, h('span', { class: 'adm-who-name' }, h('strong', { text: w.label })), h('span', { class: 'adm-who-sub adm-mono', text: `IMEI ${w.imei}` })),
      h(
        'td',
        { 'data-label': 'Affectation' },
        assign.key === 'assigned'
          ? h('span', { class: 'wa-cell' }, h('strong', { text: assign.name }), assign.since ? h('span', { class: 'ag-detail', text: assign.since }) : null, w.username !== assign.name ? h('span', { class: 'adm-who-sub adm-mono', text: w.username }) : null)
          : h('span', { class: 'wa-cell' }, h('span', { class: 'tag is-info is-dashed' }, icon('info'), assign.name), h('span', { class: 'ag-detail', text: 'Son SOS est traité quand même.' })),
      ),
      h('td', { 'data-label': 'Liaison' }, liaison),
      h('td', { 'data-label': 'Batterie' }, batteryCell),
      h('td', { 'data-label': 'Dernière position' }, positionCell),
      h('td', { 'data-label': 'Dernier SOS' }, sosCell),
    ];
    if (admin) {
      const assignBtn = h('button', { class: 'btn btn-sm', type: 'button', 'aria-label': assign.key === 'assigned' ? `Changer l’agent de la montre ${w.label}` : `Affecter la montre ${w.label} à un agent`, 'data-key': k('assign') }, icon('users'), assign.key === 'assigned' ? 'Changer d’agent' : 'Affecter');
      assignBtn.addEventListener('click', () => openAssign(w, k('assign')));
      const retire = h('button', { class: 'btn btn-sm btn-danger', type: 'button', 'aria-label': `Retirer la montre ${w.label}`, 'data-key': k('retire') }, icon('trash'), 'Retirer');
      retire.addEventListener('click', async () => {
        const ok = await dialogs.confirm({
          heading: `Retirer la montre « ${w.label} »`,
          message: retireMessage(w),
          details: assign.key === 'assigned' ? `IMEI ${w.imei}, affectée à ${assign.name}.` : `IMEI ${w.imei}, non affectée.`,
          confirmLabel: 'Retirer la montre',
          onConfirm: () => api(`/api/watches/${encodeURIComponent(w.imei)}`, { method: 'DELETE' }),
        });
        if (!ok) return;
        toast(`Montre « ${w.label} » retirée`, 'ok');
        pendingFocus = k('retire');
        loadWatches();
      });
      cells.push(h('td', { class: 'adm-actions-cell' }, h('div', { class: 'actions' }, assignBtn, retire)));
    }
    return h('tr', { class: sos.key === 'recent' ? 'wa-sos' : '' }, ...cells);
  }

  // ================================================================ affecter, changer d'agent, renommer

  /** Fenêtre commune : une seule à la fois. On retient la nôtre pour la fermer à la déconnexion ou au changement d'écran. */
  let ownedDialog = 0;
  let silentClose = false;
  function openOwned(heading, content, originKey) {
    const token = ++ownedDialog;
    dialogs.open(heading, content, {
      onClose: () => {
        if (ownedDialog === token) ownedDialog = 0;
        if (silentClose || !originKey) return;
        const origin = panel.querySelector(`[data-key="${CSS.escape(originKey)}"]`);
        if (origin && !origin.disabled) origin.focus({ preventScroll: true });
      },
    });
  }
  /** Ferme notre fenêtre sans déplacer le focus (déconnexion, changement d'écran). */
  function closeOwned() {
    if (!ownedDialog) return;
    silentClose = true;
    try {
      dialogs.close();
    } finally {
      silentClose = false;
      ownedDialog = 0;
    }
  }

  /** Nom affiché d'un agent d'après son identifiant (liste chargée), sinon l'identifiant. */
  const agentName = (username) => agentChoices?.find((a) => a.username === username)?.displayName || username || null;

  /**
   * Fenêtre « Affecter / Changer d'agent » d'une montre : agent (ou aucun), nom. Un changement qui retire ou remplace un
   * agent est confirmé dans la même fenêtre, avec ce qu'il change. `initial` : saisie à retrouver en revenant de la confirmation.
   */
  function openAssign(w, originKey, initial = null) {
    const k = (what) => `w:${w.imei}:${what}`;
    const ep = epoch;
    const heading = w.username ? `Changer l’agent de la montre « ${w.label} »` : `Affecter la montre « ${w.label} »`;
    const agent = h('select', { 'data-key': k('assign-agent') });
    const known = agentChoices ?? [];
    const names = new Set();
    const options = [{ username: w.username, displayName: w.displayName }, ...known].filter((a) => a.username && !names.has(a.username) && names.add(a.username));
    agent.replaceChildren(
      h('option', { value: '', text: w.username ? 'Aucun agent (libérer la montre)' : FREE_OPTION }),
      ...options.map((a) => h('option', { value: a.username, text: agentChoiceLabel({ username: a.username, displayName: a.displayName || a.username }) })),
    );
    agent.value = initial ? initial.username : (w.username ?? '');
    const name = h('input', { maxlength: String(MAX_WATCH_LABEL), autocomplete: 'off', required: true, 'data-key': k('assign-label') });
    name.value = initial ? initial.label : w.label;
    const error = h('p', { class: 'form-error', role: 'alert' });
    const save = h('button', { class: 'btn btn-primary', type: 'submit', 'data-key': k('assign-save') }, 'Enregistrer');
    const cancel = h('button', { class: 'btn', type: 'button', text: 'Annuler', onclick: () => dialogs.close() });
    const note = agentChoices === null ? h('p', { class: 'hint', text: 'La liste des agents n’est pas chargée : fermez cette fenêtre et actualisez la liste.' }) : null;
    let busy = false;

    /** Envoie les changements ; l'erreur du serveur s'affiche sur place, sans rien perdre de la saisie. */
    async function send(body, button, errorEl, targets) {
      if (busy) return;
      busy = true;
      setBusy(button, true);
      try {
        await api(`/api/watches/${encodeURIComponent(w.imei)}`, { method: 'PATCH', body });
        if (ep !== epoch) return;
        busy = false;
        setBusy(button, false);
        pendingFocus = originKey;
        dialogs.close();
        toast(changeToast(body.label ?? w.label, body, agentName(body.username)), 'ok');
        loadWatches();
      } catch (err) {
        if (ep !== epoch) return;
        errorEl.textContent = serverMessage(err.message);
        const target = targets[serverProblemKey(err.message)] ?? button;
        if (target !== button) target.setAttribute('aria-invalid', 'true');
        target.focus();
        if (/introuvable/i.test(err.message)) loadWatches(); // la montre a disparu : la liste se met à jour
      } finally {
        busy = false;
        setBusy(button, false);
      }
    }

    const form = h(
      'form',
      {
        class: 'adm-form dialog-form',
        novalidate: true,
        'aria-label': heading,
        onsubmit: (e) => {
          e.preventDefault();
          if (busy) return;
          clearInvalid(form, error);
          const values = { label: name.value, username: agent.value };
          const labelProblem = watchLabelProblem(values.label);
          if (labelProblem) return markInvalid(name, error, labelProblem);
          const agentProblem = watchAgentProblem(values.username, agentChoices ? [...agentChoices.map((a) => a.username), w.username].filter(Boolean) : null);
          if (agentProblem) return markInvalid(agent, error, agentProblem);
          const body = buildPatchPayload(w, values);
          if (!body) return markInvalid(null, error, serverMessage('Rien a modifier'));
          const warning = 'username' in body ? reassignMessage(w.displayName || w.username, body.username ? agentName(body.username) : null, w.label) : null;
          if (!warning) return send(body, save, error, { username: agent, label: name });
          // Confirmation : même fenêtre, nouveau contenu ; « Retour » rend la saisie.
          const confirmError = h('p', { class: 'form-error', role: 'alert' });
          const back = h('button', { class: 'btn', type: 'button', text: 'Retour', 'data-key': k('assign-back') });
          const confirmBtn = h('button', { class: 'btn btn-primary', type: 'button', 'data-autofocus': '', 'data-key': k('assign-confirm') }, body.username ? 'Changer d’agent' : 'Libérer la montre');
          back.addEventListener('click', () => openAssign(w, originKey, values));
          confirmBtn.addEventListener('click', () => send(body, confirmBtn, confirmError, {}));
          openOwned(body.username ? 'Changer d’agent ?' : 'Libérer la montre ?', h('div', { class: 'dialog-form' }, h('p', { class: 'dialog-lead', text: warning }), confirmError, h('div', { class: 'actions dialog-actions' }, back, confirmBtn)), originKey);
        },
      },
      h('p', { class: 'dialog-lead', text: w.username ? `Cette montre est affectée à ${w.displayName}. Choisissez un autre agent, ou aucun.` : 'Cette montre n’est affectée à personne. Son SOS est traité quand même, au nom de la montre.' }),
      field(h, 'Agent', agent, 'Le SOS et la position de la montre seront attribués à cet agent.'),
      field(h, 'Nom de la montre', name),
      note,
      error,
      h('div', { class: 'actions dialog-actions' }, cancel, save),
    );
    openOwned(heading, form, originKey);
  }

  // ================================================================ montres détectées, pas encore enrôlées

  const seenBox = h('div', { class: 'ag-list' }, h('p', { class: 'muted', text: 'Chargement…' }));

  async function loadSeen({ background = false } = {}) {
    const req = ++seenReq;
    const ep = epoch;
    try {
      const data = await api('/api/watches/unknown');
      if (req !== seenReq || ep !== epoch) return;
      seenList = listOf(data, 'unknown').map(normalizeSeen).filter(Boolean);
      seenLoaded = true;
      renderSeen();
    } catch (err) {
      if (req !== seenReq || ep !== epoch) return;
      if (seenLoaded && background) return; // la liste affichée reste ; la liste principale dit déjà si la liaison est coupée
      seenLoaded = false;
      seenBox.replaceChildren(loadError('Montres détectées illisibles.', err, () => loadSeen()));
    }
  }

  function renderSeen() {
    if (!seenLoaded || !isAdmin()) return;
    const now = nowFn();
    const key = takeFocus();
    const list = pendingSeen(seenList, enrolled);
    if (list.length === 0) {
      seenBox.replaceChildren(
        h(
          'div',
          { class: 'empty' },
          icon('search'),
          h('strong', { text: 'Aucune montre inconnue ne s’est annoncée.' }),
          h('span', { text: 'Une montre neuve apparaît ici dès qu’elle contacte le PSIM. Si la vôtre n’y est pas : vérifiez qu’elle est allumée, qu’elle a du réseau et que son adresse de serveur est réglée (voir la procédure Montres).' }),
        ),
      );
    } else {
      seenBox.replaceChildren(
        h(
          'div',
          { class: 'table-scroll' },
          h(
            'table',
            { class: 'data adm-stack ag-table wa-seen' },
            h('caption', { class: 'sr-only', text: plural(list.length, 'montre détectée', 'montres détectées') }),
            h('thead', {}, h('tr', {}, th('Numéro (IMEI)'), th('Dernier contact'), th('Messages'), h('th', { scope: 'col' }, h('span', { class: 'sr-only', text: 'Actions' })))),
            h('tbody', {}, ...list.map((s) => seenRow(s, now))),
          ),
        ),
      );
    }
    restoreFocus(key);
  }

  function seenRow(s, now) {
    const enrol = h('button', { class: 'btn btn-sm btn-primary', type: 'button', 'aria-label': `Enrôler la montre ${s.imei}`, 'data-key': `w:seen:${s.imei}:enrol` }, icon('plus'), 'Enrôler');
    enrol.addEventListener('click', () => enrolForm.prefill(s.imei));
    return h(
      'tr',
      {},
      h('td', { 'data-label': 'Numéro (IMEI)', class: 'adm-who' }, h('span', { class: 'adm-who-name adm-mono' }, h('strong', { text: s.imei }))),
      h('td', { 'data-label': 'Dernier contact' }, s.lastAt ? timeNode(s.lastAt, seenText(s, now)) : h('span', { class: 'faint', text: seenText(s, now) })),
      h('td', { 'data-label': 'Messages', text: framesText(s.frames) }),
      h('td', { class: 'adm-actions-cell' }, h('div', { class: 'actions' }, enrol)),
    );
  }

  // ================================================================ enrôler une montre

  /** Liste des agents pour le formulaire (administrateur). Une erreur laisse la liste précédente et le dit sous le champ. */
  async function loadAgentChoices() {
    const req = ++agentsReq;
    const ep = epoch;
    try {
      const data = await api('/api/agents');
      if (req !== agentsReq || ep !== epoch) return;
      agentChoices = listOf(data, 'agents').map(normalizeAgent).filter(Boolean).sort((a, b) => frSort(a.displayName, b.displayName));
      enrolForm.setAgents(agentChoices, '');
    } catch (err) {
      if (req !== agentsReq || ep !== epoch) return;
      enrolForm.setAgents(agentChoices, `Liste des agents illisible (${err.message}).`);
    }
  }

  function buildEnrolForm() {
    const imei = h('input', { id: 'wa-imei', type: 'text', inputmode: 'numeric', autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', maxlength: '30', required: true, placeholder: 'ex. 8800000015', 'data-key': 'w:new:imei' });
    const label = h('input', { id: 'wa-label', maxlength: String(MAX_WATCH_LABEL), autocomplete: 'off', required: true, placeholder: 'ex. Montre du portail nord', 'data-key': 'w:new:label' });
    const agent = h('select', { id: 'wa-agent', 'data-key': 'w:new:agent' }, h('option', { value: '', text: FREE_OPTION }));
    const agentNote = h('p', { class: 'hint wa-agent-note', role: 'status' });
    const error = h('p', { class: 'form-error', role: 'alert' });
    const submit = h('button', { class: 'btn btn-primary', type: 'submit', 'data-key': 'w:new:submit' }, icon('plus'), 'Enrôler la montre');
    const targets = { imei, label, username: agent };
    let busy = false;

    const form = h(
      'form',
      {
        class: 'adm-form',
        novalidate: true,
        onsubmit: async (e) => {
          e.preventDefault();
          if (busy) return;
          clearInvalid(form, error);
          const values = { imei: imei.value, label: label.value, username: agent.value };
          const problems = watchProblems(values, { agents: agentChoices ? agentChoices.map((a) => a.username) : null });
          if (problems.length) {
            const [first] = problems;
            return markInvalid(targets[first.key], error, first.message);
          }
          busy = true;
          setBusy(submit, true);
          const ep = epoch;
          try {
            await api('/api/watches', { method: 'POST', body: buildWatchPayload(values) });
            if (ep !== epoch) return;
            const name = values.label.normalize('NFC').trim();
            clearAll();
            busy = false;
            setBusy(submit, false);
            submit.focus();
            toast(`Montre « ${name} » enrôlée`, 'ok');
            loadWatches();
          } catch (err) {
            if (ep === epoch) markInvalid(targets[serverProblemKey(err.message)] ?? null, error, serverMessage(err.message));
          } finally {
            busy = false;
            setBusy(submit, false);
          }
        },
      },
      h(
        'div',
        { class: 'form-grid adm-grid' },
        field(h, 'Numéro de la montre (IMEI)', imei, 'Le numéro de série de la montre, de 8 à 20 chiffres (en général 15). Il est lisible sur la montre ou dans « Montres détectées » ci-dessus.'),
        field(h, 'Nom de la montre', label, 'Pour la reconnaître dans la liste, par exemple l’endroit où elle est utilisée.'),
        field(h, 'Agent (facultatif)', agent, 'Une montre sans agent envoie quand même ses SOS, au nom de la montre. Vous pourrez l’affecter plus tard.'),
      ),
      agentNote,
      error,
      h('div', { class: 'actions' }, submit),
    );

    function clearAll() {
      imei.value = '';
      label.value = '';
      agent.value = '';
    }

    return {
      el: form,
      focus: () => imei.focus(),
      /** « Enrôler » d'une montre détectée : le numéro est recopié, le focus passe au champ suivant à remplir. */
      prefill(value) {
        clearInvalid(form, error);
        imei.value = value;
        form.scrollIntoView({ block: 'nearest' });
        label.focus();
      },
      /** Liste des agents : les options ne sont refaites que si elles ont changé (une liste ouverte ne doit pas se refermer). */
      setAgents(list, problem) {
        agentNote.textContent = problem;
        if (!list) return;
        const signature = list.map((a) => `${a.username}\u0000${agentChoiceLabel(a)}`).join('\u0001');
        if (signature === agentSignature) {
          if (list.length === 0) agentNote.textContent = problem || 'Aucun agent n’existe encore : la montre sera enrôlée sans agent ; vous pourrez l’affecter plus tard (onglet Agents pour en créer un).';
          return;
        }
        agentSignature = signature;
        const current = agent.value;
        agent.replaceChildren(
          h('option', { value: '', text: FREE_OPTION }),
          ...list.map((a) => h('option', { value: a.username, text: agentChoiceLabel(a) })),
        );
        agent.value = list.some((a) => a.username === current) ? current : '';
        if (list.length === 0) agentNote.textContent = problem || 'Aucun agent n’existe encore : la montre sera enrôlée sans agent ; vous pourrez l’affecter plus tard (onglet Agents pour en créer un).';
      },
      reset() {
        clearAll();
        clearInvalid(form, error);
        agentNote.textContent = '';
        agent.replaceChildren(h('option', { value: '', text: FREE_OPTION })); // la liste du compte précédent ne reste pas
        busy = false;
        setBusy(submit, false);
      },
    };
  }

  const enrolForm = buildEnrolForm();
  const seenPanel = h(
    'section',
    { class: 'panel', 'aria-labelledby': 'wa-seen-title' },
    h('div', { class: 'panel-head' }, h('h2', { id: 'wa-seen-title' }, icon('search'), 'Montres détectées, pas encore enrôlées')),
    h(
      'div',
      { class: 'panel-body' },
      h('div', { class: 'notice is-info' }, icon('info'), h('span', { text: 'Tant qu’une montre n’est pas enrôlée, le PSIM l’ignore : ni sa position ni son SOS ne comptent. Pour l’enrôler, appuyez sur « Enrôler », donnez-lui un nom et choisissez son agent.' })),
      seenBox,
    ),
  );
  const enrolPanel = h(
    'section',
    { class: 'panel', 'aria-labelledby': 'wa-enrol-title' },
    h('div', { class: 'panel-head' }, h('h2', { id: 'wa-enrol-title' }, icon('plus'), 'Enrôler une montre')),
    h('div', { class: 'panel-body' }, enrolForm.el),
  );
  seenPanel.hidden = true;
  enrolPanel.hidden = true;

  panel.replaceChildren(
    h(
      'div',
      { class: 'ag-stack' },
      h(
        'section',
        { class: 'panel', 'aria-labelledby': 'wa-list-title' },
        h('div', { class: 'panel-head' }, h('h2', { id: 'wa-list-title', tabindex: '-1' }, icon('clock'), 'Montres'), h('div', { class: 'actions ag-refresh' }, updated, refreshBtn)),
        h('div', { class: 'panel-body' }, listBox),
      ),
      seenPanel,
      enrolPanel,
    ),
  );

  // ---------------------------------------------------------------- changement de compte, masquage, remise à zéro

  /** Un autre compte sur ce poste : rien du précédent ne doit rester dans la liste ni dans le formulaire. */
  function resetIfOtherAccount() {
    const me = getMe()?.username ?? null;
    if (owner === me) return;
    const previous = owner;
    owner = me;
    if (previous !== null) reset();
  }

  /** Arrête le rafraîchissement (changement d'onglet ou d'écran). */
  function hide() {
    stopTimer();
    closeOwned();
  }

  /** Déconnexion : liste et formulaire vidés, aucune réponse en vol ne sera affichée. */
  function reset() {
    epoch++;
    listReq++;
    seenReq++;
    agentsReq++;
    hide();
    listLoaded = false;
    seenLoaded = false;
    listAt = 0;
    watches = [];
    seenList = [];
    enrolled = new Set();
    agentChoices = null;
    agentSignature = null;
    pendingFocus = null;
    updated.textContent = '';
    listBox.replaceChildren(h('p', { class: 'muted', text: 'Chargement…' }));
    seenBox.replaceChildren(h('p', { class: 'muted', text: 'Chargement…' }));
    enrolForm.reset();
    seenPanel.hidden = true;
    enrolPanel.hidden = true;
  }

  return { loadWatches, hide, reset };
}
