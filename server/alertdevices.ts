import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Express, Request, RequestHandler, Response } from 'express';
import QRCode from 'qrcode';
import type { DeviceRelay } from './alertrelay.ts';
import { isRateLimited, recordFailure } from './auth.ts';
import type { Engine } from './engine.ts';
import { PsimError } from './errors.ts';
import type { FcmClient, FcmPublicConfig } from './fcm.ts';
import type { Channel, Kind, Level, Message, Scope } from './notifications.ts';
import { inScope } from './recipients.ts';
import { CATEGORY_LABEL, eventLabel } from './sources.ts';
import { hasForbiddenChar, normalizeName } from './text.ts';
import type { DeviceCategory, MountContext, Severity } from './types.ts';

/**
 * Application d'alerte (Android, Windows) : appareils appaires, canal de notification « app » et API des appareils.
 *
 *  - un appareil est APPAIRE une fois par un code a usage unique (15 min) ; il recoit une cle propre, presentee ensuite dans
 *    `Authorization: Bearer` (jamais un cookie). Seule l'empreinte SHA-256 est gardee, comparee en temps constant ;
 *  - l'appareil interroge GET /api/alert/alarms ; si Google (FCM) est configure, une alarme lui est aussi poussee hors du site ;
 *  - « envoye » n'est JAMAIS dit a tort : sans jeton push, un envoi ne reussit que si l'appareil interroge le PSIM en ce moment
 *    ET si cette interrogation lui montre vraiment le message ;
 *  - un appareil ne voit et n'acquitte que les alarmes de ses zones, et celles pour lesquelles le notificateur l'a designe
 *    (repli : personne ne couvre la zone, tout le niveau est prevenu) ;
 *  - un appareil de niveau 2 voit l'alarme des l'ouverture mais ne SONNE qu'apres l'escalade, comme les autres canaux ;
 *  - jamais de cle, de code ni de jeton push dans le journal, une erreur ou une reponse d'administration.
 */

const DEVICE_KEY_PATTERN = /^pad_(\d{1,9})_([A-Za-z0-9_-]{43})$/;
const PAIR_CODE_PATTERN = /^[A-Z2-7]{10}$/;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
/** Un jeton push est un mot ASCII imprimable, sans espace. */
const PUSH_TOKEN_PATTERN = /^[\x21-\x7e]{1,4096}$/;

const MIN = 60_000;
const PAIR_TTL_MS = 15 * MIN;
const PAIR_MAX_FAILURES = 10;
const MAX_DEVICES = 100;
const MAX_LABEL = 80;
const MAX_ZONES = 50;
/** Appareil « joignable » par interrogation : vu depuis moins de 60 s. Meme duree pour un essai. */
const REACHABLE_MS = 60_000;
const TEST_TTL_MS = 60_000;
const LAST_SEEN_STEP_MS = 5_000;
/** Un message FCM est limite a 4096 octets, cles comprises : bornes en OCTETS, total sous 3,5 Ko. */
const MAX_TITLE_BYTES = 600;
const MAX_BODY_BYTES = 2_000;
const MAX_ZONE_BYTES = 400;

const RINGING: ReadonlySet<Kind> = new Set<Kind>(['opened', 'escalated', 'confirmed', 'retriggered', 'unacked', 'reminder', 'test']);
/** Acteurs techniques du journal : un appareil ne peut pas porter leur nom. */
const RESERVED_LABELS = new Set(['systeme', 'equipement', 'detecteur']);

export type AlertPlatform = 'android' | 'windows';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS alert_device (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL,
  level INTEGER NOT NULL CHECK (level IN (1, 2)),
  zones TEXT, -- liste JSON ; NULL = toutes les alarmes
  platform TEXT NOT NULL CHECK (platform IN ('android', 'windows')),
  key_hash TEXT, -- NULL tant que l'appareil n'est pas appaire
  push_token TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  pair_hash TEXT,
  pair_expires_at INTEGER,
  test_id INTEGER NOT NULL DEFAULT 0, -- numero du dernier essai
  test_at INTEGER
);
-- Incidents pour lesquels l'appareil a ete designe destinataire, meme hors de ses zones (repli du notificateur).
CREATE TABLE IF NOT EXISTS alert_device_incident (
  device_id INTEGER NOT NULL,
  incident_id INTEGER NOT NULL,
  PRIMARY KEY (device_id, incident_id)
) WITHOUT ROWID;
`;

export interface AlertDeviceView {
  id: number;
  label: string;
  level: Level;
  /** null = toutes les alarmes. */
  zones: string[] | null;
  platform: AlertPlatform;
  active: boolean;
  createdAt: number;
  lastSeenAt: number | null;
  paired: boolean;
  /** Fin de validite du code d'appairage ; null une fois appaire. */
  pairExpiresAt: number | null;
  /** L'appareil peut etre joint hors du site (jeton push enregistre ET Google configure). */
  push: boolean;
}

export interface AlertAlarm {
  id: number;
  severity: Severity;
  title: string;
  zone: string;
  floor: string;
  category: DeviceCategory;
  openedAt: number;
  status: 'open' | 'acknowledged';
  ackedAt: number | null;
  ackedBy: string | null;
  ring: boolean;
}

export interface AlertDevicesDeps {
  db: DatabaseSync;
  audit: (actor: string, action: string, ref?: { incidentId?: number; details?: string }) => void;
  /** Le canal est construit avant le moteur : lu a l'usage seulement. */
  engine: () => Pick<Engine, 'acknowledge'>;
  /** Envoi par Google ; null = non configure. */
  fcm: FcmClient | null;
  /** PSIM_PUBLIC_URL, vide si absent. */
  publicUrl: string;
  /** Coordonnees du relais Internet donnees a un appareil (voir alertrelay.ts) ; absent ou null : pas de relais. */
  relay?: (deviceId: number) => DeviceRelay | null;
  now?: () => number;
}

type Row = Record<string, unknown>;

const sha256hex = (v: string) => createHash('sha256').update(v).digest('hex');
// Empreintes de reference pour une cle ou un code mal formes : meme travail, toujours refuses.
const DUMMY_KEY_HASH = sha256hex('pad-jamais-valide');
const DUMMY_CODE = 'code-jamais-valide';

const sameHex = (a: string, b: string): boolean => {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};

const randomCode = (n: number): string => Array.from(randomBytes(n), (b) => BASE32[b & 31]).join('');

/** Comparaison de noms : sans casse, sans accent, espaces reduits (« Systeme » et « SYSTÈME » sont le meme acteur a la lecture). */
const fold = (text: string): string => text.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('fr');
const foldZone = (zone: string): string => normalizeName(zone).toLocaleLowerCase('fr');

/** Coupe a `max` OCTETS UTF-8, sans couper un caractere. */
function clipBytes(text: string, max: number): string {
  if (Buffer.byteLength(text) <= max) return text;
  let out = '';
  let size = 3; // « ... »
  for (const char of text) {
    size += Buffer.byteLength(char);
    if (size > max) break;
    out += char;
  }
  return `${out}...`;
}

const parseId = (value: unknown, notFound: string): number => {
  const raw = String(value);
  const id = /^\d{1,12}$/.test(raw) ? Number(raw) : 0;
  if (id < 1) throw new PsimError(404, notFound);
  return id;
};

const isPlatform = (value: unknown): value is AlertPlatform => value === 'android' || value === 'windows';

function parseZones(raw: unknown): string[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) ? value.filter((z): z is string => typeof z === 'string') : null;
  } catch {
    return null;
  }
}

/** Appareils qui recoivent vraiment (actifs, appaires), par niveau ; zero si la table n'existe pas encore (base en lecture seule). */
export function countAlertDevices(db: DatabaseSync): Record<Level, number> {
  const out: Record<Level, number> = { 1: 0, 2: 0 };
  try {
    const rows = db.prepare('SELECT level, COUNT(*) AS n FROM alert_device WHERE active = 1 AND key_hash IS NOT NULL GROUP BY level').all() as { level: Level; n: number }[];
    for (const r of rows) out[r.level] = r.n;
  } catch {
    // base d'une version anterieure : aucun appareil
  }
  return out;
}

export function createAlertDevices(deps: AlertDevicesDeps) {
  const { db, audit, fcm } = deps;
  const now = deps.now ?? Date.now;
  db.exec(SCHEMA);

  const named = (r: Row): string => `appareil n°${r.id as number} « ${r.label as string} »`;
  const rowOf = (id: number): Row | undefined => db.prepare('SELECT * FROM alert_device WHERE id = ?').get(id) as Row | undefined;
  const siteName = (): string => (db.prepare('SELECT name FROM site WHERE id = 1').get() as { name: string } | undefined)?.name ?? 'Site';

  function requireRow(idValue: unknown): Row {
    const row = rowOf(parseId(idValue, 'Appareil introuvable'));
    if (!row) throw new PsimError(404, 'Appareil introuvable');
    return row;
  }

  const isReady = (r: Row): boolean => r.active === 1 && r.key_hash !== null;
  const canPush = (r: Row): boolean => fcm !== null && r.push_token !== null;
  const isReachable = (r: Row): boolean => {
    const age = r.last_seen_at === null ? Infinity : now() - (r.last_seen_at as number);
    return age >= 0 && age < REACHABLE_MS;
  };

  function view(r: Row): AlertDeviceView {
    return {
      id: r.id as number,
      label: r.label as string,
      level: r.level as Level,
      zones: parseZones(r.zones),
      platform: r.platform as AlertPlatform,
      active: r.active === 1,
      createdAt: r.created_at as number,
      lastSeenAt: r.last_seen_at as number | null,
      paired: r.key_hash !== null,
      pairExpiresAt: r.pair_expires_at as number | null,
      push: canPush(r),
    };
  }

  const list = (): AlertDeviceView[] => (db.prepare('SELECT * FROM alert_device ORDER BY id').all() as Row[]).map(view);

  // ------------------------------------------------------------------ alarmes visibles d'un appareil

  const ALARM_SQL = `SELECT i.id, i.severity, i.status, i.opened_at, i.acked_at, i.acked_by, i.event, d.name AS detector, d.zone, d.category,
      COALESCE(f.name, (SELECT name FROM floor ORDER BY position, id LIMIT 1)) AS floor
    FROM incident i JOIN device d ON d.id = i.detector_id LEFT JOIN floor f ON f.id = d.floor_id WHERE i.status <> 'closed'`;

  /** Meme titre que les autres canaux (« ALARME INTRUSION : motif - detecteur »), avec les accents. */
  function alarmTitle(r: Row): string {
    const motive = eventLabel(r.event as string | null);
    return `${r.severity === 'critical' ? 'ALARME' : 'PRÉALARME'} ${CATEGORY_LABEL[r.category as DeviceCategory].toLocaleUpperCase('fr')}${motive ? ` : ${motive}` : ''} - ${r.detector as string}`;
  }

  /**
   * Incident escalade au niveau 2 depuis son dernier acquittement ? Lu en base sur les lignes-repere de tick()
   * (notifications.ts) : survit a un redemarrage, et une aggravation posterieure ne fait pas taire l'appareil.
   */
  const isEscalated = (incidentId: number): boolean =>
    db
      .prepare(
        `SELECT 1 AS x FROM notification_log WHERE incident_id = ? AND channel = 'round' AND kind IN ('unacked', 'reminder')
          AND created_at >= COALESCE((SELECT MAX(ts) FROM audit_log WHERE incident_id = ? AND action = 'incident_acked'), 0) LIMIT 1`,
      )
      .get(incidentId, incidentId) !== undefined;

  const alarmView = (r: Row, level: Level): AlertAlarm => ({
    id: r.id as number,
    severity: r.severity as Severity,
    title: alarmTitle(r),
    zone: r.zone as string,
    floor: (r.floor as string | null) ?? '',
    category: r.category as DeviceCategory,
    openedAt: r.opened_at as number,
    status: r.status as AlertAlarm['status'],
    ackedAt: r.acked_at as number | null,
    ackedBy: r.acked_by as string | null,
    ring: r.status === 'open' && (level === 1 || isEscalated(r.id as number)),
  });

  const wasDesignated = (deviceId: number, incidentId: number): boolean =>
    db.prepare('SELECT 1 AS x FROM alert_device_incident WHERE device_id = ? AND incident_id = ?').get(deviceId, incidentId) !== undefined;

  const sees = (device: Row, incident: Row): boolean =>
    inScope(parseZones(device.zones), { zone: (incident.zone as string) || null }) || wasDesignated(device.id as number, incident.id as number);

  /** Alarmes non closes de l'appareil : a traiter d'abord, puis la plus grave, puis la plus ancienne. */
  function alarms(device: Row): AlertAlarm[] {
    return (db.prepare(`${ALARM_SQL} ORDER BY i.status = 'open' DESC, i.severity = 'critical' DESC, i.opened_at, i.id`).all() as Row[])
      .filter((r) => sees(device, r))
      .map((r) => alarmView(r, device.level as Level));
  }

  function alarmFor(device: Row, incidentId: number): AlertAlarm | null {
    const r = db.prepare(`${ALARM_SQL} AND i.id = ?`).get(incidentId) as Row | undefined;
    return r && sees(device, r) ? alarmView(r, device.level as Level) : null;
  }

  /**
   * Dernier evenement qui a fait (re)sonner l'incident : memes lignes-repere que tick() (notifications.ts). null si aucune.
   */
  const lastRingAt = (incidentId: number): number | null =>
    (
      db
        .prepare("SELECT MAX(ts) AS t FROM audit_log WHERE incident_id = ? AND action IN ('incident_opened', 'incident_escalated', 'incident_confirmed', 'incident_retriggered')")
        .get(incidentId) as { t: number | null }
    ).t;

  /**
   * Acquittement au nom de l'appareil. 404 hors de sa portee (on ne dit pas si l'alarme existe), 409 si deja acquittee.
   * `ts` : heure du clic (ms epoch), absente ou null pour « maintenant ». Un clic anterieur a la derniere relance est refuse
   * (409) : la personne n'a pas vu ce qui sonne a present. Le relais Internet (alertrelay.ts) passe par ici avec son ts et
   * `via` = 'relay', ce que le journal precise.
   */
  function acknowledge(deviceId: number, incidentId: number, ts?: unknown, via?: 'relay'): AlertAlarm {
    const device = rowOf(deviceId);
    const alarm = device && isReady(device) ? alarmFor(device, incidentId) : null;
    if (!device || !alarm) throw new PsimError(404, 'Alarme introuvable');
    if (ts !== undefined && ts !== null) {
      if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0) throw new PsimError(400, 'ts invalide : heure du clic en millisecondes (epoch)');
      const last = alarm.status === 'open' ? lastRingAt(incidentId) : null; // deja acquittee : le 409 du moteur
      if (last !== null && ts < last) throw new PsimError(409, 'Alarme relancée depuis');
    }
    deps.engine().acknowledge(incidentId, device.label as string);
    audit(device.label as string, 'alert_device_ack', { incidentId, details: via === 'relay' ? `${named(device)}, par le relais Internet` : named(device) });
    return alarmFor(device, incidentId)!;
  }

  // ------------------------------------------------------------------ canal de notification

  /** Appareils deja traites pour un message : une REPRISE ne repose ni la trace ni l'essai (les zones ont pu changer entre-temps). */
  const handled = new WeakMap<Message, Set<number>>();

  function firstAttempt(message: Message, deviceId: number): boolean {
    const done = handled.get(message) ?? new Set<number>();
    handled.set(message, done);
    if (done.has(deviceId)) return false;
    done.add(deviceId);
    return true;
  }

  const fcmData = (message: Message): Record<string, string> => {
    const text = (v: unknown) => (typeof v === 'string' ? v : '');
    return {
      v: '1',
      kind: message.kind,
      incidentId: message.incidentId === null ? '' : String(message.incidentId),
      ring: RINGING.has(message.kind) ? '1' : '0',
      severity: text(message.data.severity),
      title: clipBytes(message.subject.replace(/^\[PSIM\]\s*/, ''), MAX_TITLE_BYTES),
      body: clipBytes(message.text, MAX_BODY_BYTES),
      zone: clipBytes(text(message.data.zone), MAX_ZONE_BYTES),
      sentAt: String(now()),
    };
  };

  function clearPushToken(device: Row, reason: string): void {
    // Seulement le jeton refuse : l'application a pu en enregistrer un nouveau pendant l'envoi.
    const res = db.prepare('UPDATE alert_device SET push_token = NULL WHERE id = ? AND push_token = ?').run(device.id as number, device.push_token as string);
    if (res.changes > 0) audit('systeme', 'alert_device_push_cleared', { details: `${named(device)} : ${reason}` });
  }

  async function pushTo(client: FcmClient, device: Row, message: Message): Promise<void> {
    const token = device.push_token as string;
    try {
      await client.send(token, fcmData(message));
    } catch (err) {
      if ((err as { unregistered?: boolean } | null)?.unregistered === true) clearPushToken(device, "jeton refuse par Google (application desinstallee ou reinstallee ?)");
      // Le client promet un message propre ; on ne s'y fie pas pour le jeton.
      throw new Error((err instanceof Error ? err.message : 'envoi par Google en echec').split(token).join('***'));
    }
  }

  async function send(message: Message, recipient: string): Promise<void> {
    const device = rowOf(Number(recipient));
    if (!device || !isReady(device)) throw new Error('appareil suspendu ou revoque');
    const id = device.id as number;
    if (firstAttempt(message, id)) {
      // Avant l'envoi : meme injoignable maintenant, l'appareil verra l'alarme des qu'il interrogera le PSIM.
      if (message.incidentId !== null) {
        db.prepare("DELETE FROM alert_device_incident WHERE incident_id IN (SELECT id FROM incident WHERE status = 'closed')").run();
        db.prepare('INSERT OR IGNORE INTO alert_device_incident (device_id, incident_id) VALUES (?, ?)').run(id, message.incidentId);
      }
      if (message.kind === 'test') db.prepare('UPDATE alert_device SET test_id = test_id + 1, test_at = ? WHERE id = ?').run(now(), id);
    }
    if (fcm && canPush(device)) return pushTo(fcm, device, message);
    // Par interrogation : ne reussit que si GET /api/alert/alarms porte vraiment ce message a un appareil present.
    if (message.incidentId === null && message.kind !== 'test') throw new Error("appareil non joignable (ce type de message n'arrive que par Google)");
    if (!isReachable(device)) throw new Error('appareil non joignable');
    if (message.incidentId !== null && !alarmFor(device, message.incidentId)) throw new Error("alarme deja close, ou plus dans les zones de l'appareil");
  }

  const ready = (level: Level, scope?: Scope): Row[] =>
    (db.prepare('SELECT * FROM alert_device WHERE level = ? AND active = 1 AND key_hash IS NOT NULL ORDER BY id').all(level) as Row[]).filter((r) => inScope(parseZones(r.zones), scope));

  // Detecteur muet, redemarrage, journal, securite : ces messages (ceux qui ne sonnent pas) n'arrivent que par Google. Un appareil
  // qui ne peut pas les recevoir n'en est pas destinataire : rien n'est tente, et il n'empeche pas le repli vers les autres.
  const canCarry = (r: Row, kind?: Kind): boolean => kind === undefined || RINGING.has(kind) || canPush(r);

  const channel: Channel = {
    id: 'app',
    label: "Application d'alerte",
    recipients: (level, scope, kind) => ready(level, scope).filter((r) => canCarry(r, kind)).map((r) => String(r.id)),
    mask: (recipient) => (rowOf(Number(recipient))?.label as string | undefined) ?? 'appareil supprime',
    send,
  };

  // ------------------------------------------------------------------ administration

  function cleanLabel(value: unknown, exceptId: number | null): string {
    const label = typeof value === 'string' ? normalizeName(value).replace(/ +/g, ' ') : '';
    if (!label || label.length > MAX_LABEL || hasForbiddenChar(label)) throw new PsimError(400, `Libelle invalide : texte de 1 a ${MAX_LABEL} caracteres, sans caractere de controle`);
    // Le libelle est l'acteur du journal : il ne doit designer personne d'autre.
    const key = fold(label);
    const accounts = db.prepare('SELECT username FROM app_user').all() as { username: string }[];
    if (RESERVED_LABELS.has(key) || accounts.some((a) => fold(a.username) === key)) throw new PsimError(409, "Libelle refuse : c'est le nom d'un compte ou du systeme (le libelle signe les acquittements au journal)");
    const others = db.prepare('SELECT id, label FROM alert_device').all() as { id: number; label: string }[];
    if (others.some((d) => d.id !== exceptId && fold(d.label) === key)) throw new PsimError(409, 'Libelle deja utilise par un autre appareil');
    return label;
  }

  function cleanLevel(value: unknown): Level {
    if (value !== 1 && value !== 2) throw new PsimError(400, 'Niveau invalide (1 ou 2)');
    return value;
  }

  /**
   * null / absent = toutes les alarmes ; sinon 1 a 50 zones d'equipements existants, ramenees a leur ecriture exacte. Une liste
   * VIDE est refusee : « aucune zone » et « toutes les zones » se confondraient.
   */
  function cleanZones(value: unknown): string[] | null {
    if (value === undefined || value === null) return null;
    if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ZONES) throw new PsimError(400, `Zones : une liste de 1 a ${MAX_ZONES} zones, ou null pour toutes les alarmes`);
    const known = new Map((db.prepare("SELECT DISTINCT zone FROM device WHERE zone <> ''").all() as { zone: string }[]).map((r) => [foldZone(r.zone), r.zone]));
    const zones = value.map((v) => {
      const zone = typeof v === 'string' ? known.get(foldZone(v)) : undefined;
      if (zone === undefined) throw new PsimError(400, 'Zone inconnue : une zone est celle d\'un equipement existant');
      return zone;
    });
    return [...new Set(zones)];
  }

  const zonesText = (zones: string[] | null): string => (zones ? `zones : ${zones.join(', ')}` : 'toutes les alarmes');

  function create(actor: string, input: Row, code = randomCode(10)): { device: AlertDeviceView; pairCode: string; expiresAt: number } {
    const label = cleanLabel(input.label, null);
    const level = cleanLevel(input.level);
    const zones = cleanZones(input.zones);
    const platform = input.platform;
    if (!isPlatform(platform)) throw new PsimError(400, 'Plate-forme invalide (android ou windows)');
    if ((db.prepare('SELECT COUNT(*) AS n FROM alert_device').get() as { n: number }).n >= MAX_DEVICES) throw new PsimError(409, `Limite de ${MAX_DEVICES} appareils atteinte : revoquer ceux qui ne servent plus`);
    const t = now();
    const expiresAt = t + PAIR_TTL_MS;
    const res = db
      .prepare('INSERT INTO alert_device (label, level, zones, platform, created_at, pair_hash, pair_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(label, level, zones ? JSON.stringify(zones) : null, platform, t, sha256hex(code), expiresAt);
    const row = rowOf(Number(res.lastInsertRowid))!;
    audit(actor, 'alert_device_created', { details: `${named(row)}, ${platform}, niveau ${level}, ${zonesText(zones)}` });
    return { device: view(row), pairCode: code, expiresAt };
  }

  function update(actor: string, idValue: unknown, patch: Row): AlertDeviceView {
    const before = requireRow(idValue);
    const id = before.id as number;
    // Tout est valide avant la moindre ecriture.
    const label = patch.label === undefined ? (before.label as string) : cleanLabel(patch.label, id);
    const level = patch.level === undefined ? (before.level as Level) : cleanLevel(patch.level);
    const zones = patch.zones === undefined ? (before.zones as string | null) : ((z) => (z ? JSON.stringify(z) : null))(cleanZones(patch.zones));
    if (patch.active !== undefined && typeof patch.active !== 'boolean') throw new PsimError(400, 'active doit etre vrai ou faux');
    const active = patch.active === undefined ? (before.active as number) : Number(patch.active);

    const changes: string[] = [];
    if (label !== before.label) changes.push(`libelle « ${label} »`);
    if (level !== before.level) changes.push(`niveau ${level}`);
    if (zones !== before.zones) changes.push(zonesText(parseZones(zones)));
    if (active !== before.active) changes.push(active ? 'reactive' : 'suspendu');
    if (changes.length === 0) return view(before);
    db.prepare('UPDATE alert_device SET label = ?, level = ?, zones = ?, active = ? WHERE id = ?').run(label, level, zones, active, id);
    if (zones !== before.zones) db.prepare('DELETE FROM alert_device_incident WHERE device_id = ?').run(id);
    audit(actor, 'alert_device_updated', { details: `${named(before)} : ${changes.join(' ; ')}` });
    return view(rowOf(id)!);
  }

  function remove(actor: string, idValue: unknown): void {
    const row = requireRow(idValue);
    db.prepare('DELETE FROM alert_device_incident WHERE device_id = ?').run(row.id as number);
    db.prepare('DELETE FROM alert_device WHERE id = ?').run(row.id as number);
    audit(actor, 'alert_device_removed', { details: named(row) });
  }

  /** Essai immediat vers un appareil : une seule tentative, meme regle que les vrais envois. */
  async function test(actor: string, idValue: unknown): Promise<{ ok: boolean; error: string | null }> {
    const row = requireRow(idValue);
    let error: string | null = null;
    if (row.key_hash === null) error = "appareil pas encore appaire";
    else if (row.active !== 1) error = 'appareil suspendu';
    else {
      try {
        await send({
          kind: 'test',
          incidentId: null,
          subject: '[PSIM] MESSAGE DE TEST',
          text: `Ceci est un message de test du PSIM, envoye a ${new Date(now()).toLocaleTimeString('fr-FR')}. Aucune action n'est requise.`,
          data: {},
        }, String(row.id));
      } catch (err) {
        error = err instanceof Error ? err.message.slice(0, 200) : 'echec';
      }
    }
    audit(actor, 'alert_device_test', { details: `${named(row)} : ${error ?? 'envoye'}` });
    return { ok: error === null, error };
  }

  // ------------------------------------------------------------------ appairage, cle

  /** Echange un code (usage unique, 15 min) contre la cle de l'appareil, qui n'existe qu'ici et dans la reponse. */
  function pair(codeValue: unknown, platform: unknown): { deviceKey: string; deviceId: number; label: string; siteName: string } {
    const given = typeof codeValue === 'string' ? codeValue.slice(0, 64).replace(/[\s-]/g, '').toUpperCase() : '';
    const valid = PAIR_CODE_PATTERN.test(given);
    const hash = sha256hex(valid ? given : DUMMY_CODE);
    const key = (id: number) => `pad_${id}_${randomBytes(32).toString('base64url')}`;
    const row = db.prepare('SELECT * FROM alert_device WHERE pair_hash = ?').get(hash) as Row | undefined;
    if (!isPlatform(platform)) throw new PsimError(400, 'Plate-forme invalide (android ou windows)'); // le code n'est pas consomme
    // Toujours une cle, une empreinte et une ecriture conditionnelle, quelle que soit l'issue (pas d'oracle de duree).
    const id = (row?.id as number | undefined) ?? 0;
    const deviceKey = key(id);
    const res = db
      .prepare(
        `UPDATE alert_device SET key_hash = ?, platform = ?, pair_hash = NULL, pair_expires_at = NULL
          WHERE id = ? AND pair_hash = ? AND key_hash IS NULL AND active = 1 AND pair_expires_at >= ?`,
      )
      .run(sha256hex(deviceKey), platform, id, hash, now());
    if (!row || res.changes !== 1) throw new PsimError(401, "Code d'appairage invalide ou expire");
    audit('systeme', 'alert_device_paired', { details: `${named(row)}, ${platform}` });
    return { deviceKey, deviceId: id, label: row.label as string, siteName: siteName() };
  }

  /** Appareil designe par l'en-tete Authorization, ou null. Meme travail dans tous les cas ; ne leve jamais d'exception. */
  function checkKey(authorization: unknown): Row | null {
    const given = typeof authorization === 'string' && authorization.length <= 200 ? authorization.replace(/^Bearer +/i, '') : '';
    const bearer = given !== authorization;
    const m = DEVICE_KEY_PATTERN.exec(given);
    const row = rowOf(m ? Number(m[1]) : 0);
    const same = sameHex((row?.key_hash as string | null | undefined) ?? DUMMY_KEY_HASH, sha256hex(given));
    if (!bearer || !m || !row || !same || !isReady(row)) return null;
    const t = now();
    const seen = row.last_seen_at as number | null;
    if (seen === null || t - seen >= LAST_SEEN_STEP_MS || t < seen) db.prepare('UPDATE alert_device SET last_seen_at = ? WHERE id = ?').run(t, row.id as number);
    return row;
  }

  function setPushToken(device: Row, value: unknown): void {
    if (device.platform !== 'android') throw new PsimError(409, 'Notifications par Google : application Android seulement');
    if (typeof value !== 'string' || !PUSH_TOKEN_PATTERN.test(value)) throw new PsimError(400, 'pushToken invalide');
    // Un jeton designe UNE installation : appairee de nouveau, elle ne doit plus recevoir pour son ancien appareil.
    for (const other of db.prepare('SELECT * FROM alert_device WHERE push_token = ? AND id <> ?').all(value, device.id as number) as Row[]) {
      clearPushToken(other, `meme telephone que l'appareil n°${device.id as number}`);
    }
    db.prepare('UPDATE alert_device SET push_token = ? WHERE id = ?').run(value, device.id as number);
  }

  // ------------------------------------------------------------------ HTTP

  /** Avertit si l'adresse du code d'appairage ne sera pas joignable depuis un telephone. */
  function urlWarning(base: string): string | null {
    const host = new URL(base).hostname;
    if (/^(localhost|.+\.localhost|127(\.\d+){3}|0\.0\.0\.0|\[::1?\])$/i.test(host)) {
      return `L’adresse du PSIM (${base}) désigne cet ordinateur lui-même : un téléphone ne pourra pas la joindre. Renseignez PSIM_PUBLIC_URL avec l’adresse du PSIM sur le réseau, redémarrez-le, puis ajoutez de nouveau l’appareil.`;
    }
    if (!URL.canParse(deps.publicUrl)) {
      return `L’adresse publique du PSIM (PSIM_PUBLIC_URL) n’est pas renseignée : le code contient l’adresse de cette page (${base}). Vérifiez que l’appareil peut la joindre, sinon l’appairage échouera.`;
    }
    return null;
  }

  const devices = new WeakMap<Request, Row>();

  /** Cle d'appareil valide dans `Authorization: Bearer` ; un cookie de session ne sert a rien ici. */
  const requireDevice: RequestHandler = (req, res, next) => {
    const device = checkKey(req.headers.authorization);
    if (!device) return void res.status(401).json({ error: 'Appareil non appairé ou révoqué' });
    devices.set(req, device);
    next();
  };

  const deviceOf = (req: Request): Row => {
    const device = devices.get(req);
    if (!device) throw new PsimError(500, 'Requete sans appareil (requireDevice manquant)');
    return device;
  };

  function pushConfig(device: Row): FcmPublicConfig | null {
    if (!fcm || device.platform !== 'android') return null;
    const { projectId, appId, apiKey, senderId } = fcm.publicConfig;
    return { projectId, appId, apiKey, senderId };
  }

  function mount(app: Express, ctx: MountContext): void {
    const adminOnly = ctx.adminOnly; // nom lu tel quel par l'auto-test des routes (test/e2e-attack.test.ts)
    const small = ctx.json('8kb');
    const body = (req: Request): Row => (typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) ? (req.body as Row) : {});
    const noStore = (res: Response) => res.setHeader('Cache-Control', 'no-store');

    // ---- Administration -----------------------------------------------------------------
    app.get('/api/alert-devices', adminOnly, (_req, res) => void res.json(list()));
    app.post('/api/alert-devices', adminOnly, small, async (req, res) => {
      const base = ctx.originOf(req);
      if (!URL.canParse(base)) throw new PsimError(400, 'Adresse du PSIM illisible (en-tete Host)');
      const code = randomCode(10);
      const pairUrl = `psimalerte://pair?url=${encodeURIComponent(base)}&code=${code}`;
      // Le QR d'abord : s'il echoue, aucun appareil n'est cree.
      const qrSvg = await QRCode.toString(pairUrl, { type: 'svg', margin: 1, width: 260 });
      const created = create(ctx.actorOf(req), body(req), code);
      noStore(res);
      res.status(201).json({ device: created.device, pairCode: code, pairUrl, expiresAt: created.expiresAt, qrSvg, urlWarning: urlWarning(base) });
    });
    app.patch('/api/alert-devices/:id', adminOnly, small, (req, res) => void res.json(update(ctx.actorOf(req), req.params.id, body(req))));
    app.delete('/api/alert-devices/:id', adminOnly, (req, res) => {
      remove(ctx.actorOf(req), req.params.id);
      res.status(204).end();
    });
    app.post('/api/alert-devices/:id/test', adminOnly, async (req, res) => void res.json(await test(ctx.actorOf(req), req.params.id)));

    // ---- Appairage (public, debit limite) -------------------------------------------------
    app.post('/api/alert/pair', small, (req, res) => {
      const key = `alertpair:${req.ip ?? 'unknown'}`;
      if (isRateLimited(key, now(), PAIR_MAX_FAILURES, MIN)) throw new PsimError(429, 'Trop de tentatives, réessayer dans une minute');
      let paired;
      try {
        paired = pair(body(req).code, body(req).platform);
      } catch (err) {
        recordFailure(key, now(), MIN);
        throw err;
      }
      noStore(res);
      res.json(paired);
    });

    // ---- Appareil -------------------------------------------------------------------------
    app.get('/api/alert/me', requireDevice, (req, res) => {
      const d = deviceOf(req);
      noStore(res);
      // relay : de quoi confirmer hors du site par le portail (jeton propre a l'appareil), ou null.
      res.json({ deviceId: d.id, label: d.label, level: d.level, siteName: siteName(), push: pushConfig(d), relay: deps.relay?.(d.id as number) ?? null });
    });
    app.put('/api/alert/push-token', requireDevice, small, (req, res) => {
      setPushToken(deviceOf(req), body(req).pushToken);
      res.status(204).end();
    });
    app.get('/api/alert/alarms', requireDevice, (req, res) => {
      const d = deviceOf(req);
      const t = now();
      const sentAt = d.test_at as number | null;
      noStore(res);
      res.json({ serverTime: t, alarms: alarms(d), test: sentAt !== null && t - sentAt < TEST_TTL_MS ? { id: d.test_id, sentAt } : null });
    });
    app.post('/api/alert/alarms/:id/ack', requireDevice, small, (req, res) => {
      res.json({ alarm: acknowledge(deviceOf(req).id as number, parseId(req.params.id, 'Alarme introuvable'), body(req).ts) });
    });
  }

  return { channel, list, create, update, remove, test, pair, acknowledge, requireDevice, mount };
}

export type AlertDevices = ReturnType<typeof createAlertDevices>;
