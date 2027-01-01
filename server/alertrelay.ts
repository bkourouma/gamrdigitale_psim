/**
 * Relais Internet des confirmations d'alarme, cote PSIM (protocole : portal/relayproto.ts, format : docs/PORTAIL.md).
 *
 * Un appareil d'alerte hors du site depose sa confirmation signee sur le portail ; le PSIM, qui ne fait que des connexions
 * SORTANTES, vient la chercher, la verifie lui-meme puis acquitte par le meme chemin que la route directe.
 *
 *  - la reponse du portail n'est pas fiable : formes, taille, signature de l'appareil, age et rejeu sont controles ici ;
 *  - une confirmation signee deja traitee est memorisee (alert_relay_seen) et ne rejoue jamais, meme apres une relance ;
 *  - toute entree traitee, valide ou non, est rendue « done » au portail ; une erreur imprevue la laisse pour un nouvel essai ;
 *  - rien n'est bloquant : portail injoignable ou reponse illisible = silence, nouvel essai au tour suivant ;
 *  - ni jeton, ni signature, ni cle, ni empreinte au journal ou dans la console.
 */
import type { DatabaseSync } from 'node:sqlite';
import { RELAY_ACK_TTL_MS, RELAY_MAX_DONE, ackSignature, relayToken } from '../portal/relayproto.ts';
import { countAlertDevices } from './alertdevices.ts';
import type { AlertDevices } from './alertdevices.ts';
import { PsimError } from './errors.ts';
import { MAX_SKEW_MS, MIN_KEY_LENGTH, SIGNATURE_HEADER, SITE_HEADER, SITE_ID_PATTERN, TIME_HEADER, sign, signatureMatches, validatePortalUrl } from './portal.ts';

/** Releve toutes les 5 s tant qu'un incident attend un acquittement, toutes les 30 s sinon. */
export const RELAY_TICK_MS = 5_000;
export const RELAY_IDLE_MS = 30_000;
const TIMEOUT_MS = 10_000;
/** 200 confirmations pesent environ 35 Ko : au-dela de ceci, la reponse n'est pas lue. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/** Releves enchainees au plus par tour : de quoi retirer ce qui vient d'etre traite et vider une file de 200 et plus. */
const MAX_ROUNDS = 3;
const GROUPED_EVERY_MS = 10 * 60_000;
/** Duree de memoire des signatures traitees : au-dela, l'age seul suffit a ecarter une confirmation. */
const MEMORY_MS = RELAY_ACK_TTL_MS + MAX_SKEW_MS;
const HEX_256 = /^[0-9a-f]{64}$/;

export interface RelayPortal {
  url: string;
  siteId: string;
  key: string;
  /** 0 = portail coupe, donc relais coupe. */
  everyS?: number;
}

/** Ce que recoit un appareil dans GET /api/alert/me. */
export interface DeviceRelay {
  url: string;
  siteId: string;
  token: string;
}

export function relayPortalReady(p: RelayPortal): boolean {
  return validatePortalUrl(p.url) === null && SITE_ID_PATTERN.test(p.siteId) && p.key.length >= MIN_KEY_LENGTH && (p.everyS ?? 1) > 0;
}

/** Pourquoi PSIM_ALERT_RELAY_URL est refuse, ou null. */
export function relayUrlProblem(raw: string): string | null {
  return validatePortalUrl(raw) ?? (raw.includes('?') || raw.includes('#') ? 'ne doit contenir ni « ? » ni « # »' : null);
}

const LOCAL_HOST = /^(localhost\.?|.+\.localhost\.?|127(\.\d+){3}|0\.0\.0\.0|\[::1?\]|\[::ffff:7f[0-9a-f:]+\])$/i;
const noTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

/** PSIM_PORTAL_URL sans barre finale : « .../api/ingest/ » est accepte par le portail mais fausserait les adresses relatives. */
function ingestUrl(raw: string): URL {
  const u = new URL(raw);
  u.pathname = noTrailingSlash(u.pathname) || '/';
  return u;
}

/**
 * Adresse donnee aux appareils (l'application y ajoute « /api/relay/ack »). PSIM_ALERT_RELAY_URL s'il est defini (invalide :
 * aucune adresse, jamais de repli) ; sinon la base du portail, seulement en https vers un hote qu'un telephone peut joindre.
 * `portalUrl` doit etre une adresse de portail valide.
 */
export function announcedRelayUrl(portalUrl: string, override: string): string | null {
  if (override !== '') return relayUrlProblem(override) === null ? noTrailingSlash(new URL(override).href) : null;
  const base = new URL('..', ingestUrl(portalUrl));
  if (base.protocol !== 'https:' || LOCAL_HOST.test(base.hostname)) return null;
  return noTrailingSlash(base.href);
}

export interface AlertRelayDeps {
  db: DatabaseSync;
  devices: Pick<AlertDevices, 'acknowledge'>;
  audit: (actor: string, action: string, ref?: { incidentId?: number; details?: string }) => void;
  portal: RelayPortal;
  /** PSIM_ALERT_RELAY_URL, vide si absent. */
  relayUrl: string;
  now?: () => number;
  timeoutMs?: number;
  fetch?: (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: 'error' }) => Promise<Response>;
}

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/** Lit le corps sans jamais depasser `max` octets (compte apres decompression). null = absent ou trop gros. */
async function readCapped(res: Response, max: number): Promise<string | null> {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString('utf8');
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
}

export function createAlertRelay(deps: AlertRelayDeps) {
  const { db, devices, audit } = deps;
  const { url, siteId, key } = deps.portal;
  const now = deps.now ?? Date.now;
  const doFetch = deps.fetch ?? ((u, init) => fetch(u, init));
  const timeoutMs = deps.timeoutMs ?? TIMEOUT_MS;
  const active = relayPortalReady(deps.portal);
  const announced = active ? announcedRelayUrl(url, deps.relayUrl) : null;
  // La releve vise toujours le portail, jamais PSIM_ALERT_RELAY_URL.
  const pullUrl = active ? new URL('relay/pull', ingestUrl(url)).href : '';
  db.exec('CREATE TABLE IF NOT EXISTS alert_relay_seen (sig TEXT PRIMARY KEY, ts INTEGER NOT NULL) WITHOUT ROWID');

  /** Identifiants traites, gardes tant qu'une releve qui les porte n'a pas reussi. */
  const done = new Set<number>();
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  let busy = false;
  let lastAttempt = -Infinity;
  let current: AbortController | null = null;
  let unverifiable = 0;
  let groupedAt = -Infinity;
  let warnedAt = -Infinity;

  function deviceRelay(deviceId: number): DeviceRelay | null {
    return announced === null ? null : { url: announced, siteId, token: relayToken(key, siteId, deviceId) };
  }

  /** Erreur de notre cote (base occupee...) : dite au plus une fois par 10 minutes. */
  function warn(err: unknown): void {
    const t = now();
    if (Math.abs(t - warnedAt) < GROUPED_EVERY_MS) return;
    warnedAt = t;
    console.error(`[psim] relais d'alerte : erreur interne, nouvel essai plus tard (${err instanceof Error ? err.message : 'erreur'})`);
  }

  /** Les entrees non verifiables ne donnent qu'une ligne groupee : un portail hostile ne doit pas gonfler le journal. */
  function flushUnverifiable(): void {
    if (unverifiable === 0) return;
    const t = now();
    if (Math.abs(t - groupedAt) < GROUPED_EVERY_MS) return;
    audit('systeme', 'alert_relay_refused', {
      details: `relais Internet : ${unverifiable} confirmation(s) non verifiable(s) ignoree(s) (appareil inconnu ou suspendu, signature fausse ou forme invalide)`,
    });
    unverifiable = 0;
    groupedAt = t;
  }

  /** Traite une confirmation. Revient = « done » ; leve = a reessayer (rien n'est memorise). */
  function handle(entry: Record<string, unknown>): void {
    const { deviceId, incidentId, ts, sig } = entry;
    if (!isId(deviceId) || !isId(incidentId) || !isId(ts) || typeof sig !== 'string' || !HEX_256.test(sig)) return void unverifiable++;
    const device = db.prepare('SELECT key_hash, active FROM alert_device WHERE id = ?').get(deviceId) as { key_hash: string | null; active: number } | undefined;
    if (!device?.key_hash || !signatureMatches(ackSignature(device.key_hash, siteId, deviceId, incidentId, ts), sig)) return void unverifiable++;
    if (db.prepare('SELECT 1 AS x FROM alert_relay_seen WHERE sig = ?').get(sig)) return;
    const remember = () => void db.prepare('INSERT OR IGNORE INTO alert_relay_seen (sig, ts) VALUES (?, ?)').run(sig, ts);
    const t = now();
    // Suspendu : la signature est memorisee pour qu'elle ne passe pas apres une reactivation. Plus vieille que la memoire :
    // on ne sait plus si elle a deja ete notee, elle rejoint la ligne groupee (sinon chaque rejeu ecrirait au journal).
    if (device.active !== 1 || ts <= t - MEMORY_MS) {
      remember();
      return void unverifiable++;
    }
    let refusal: string | null = null;
    if (ts <= t - RELAY_ACK_TTL_MS) refusal = 'confirmation perimee (plus de 24 h)';
    else if (ts > t + MAX_SKEW_MS) refusal = "heure de la confirmation dans le futur (horloge de l'appareil ou du PSIM)";
    else {
      try {
        devices.acknowledge(deviceId, incidentId, ts, 'relay');
      } catch (err) {
        if (!(err instanceof PsimError)) throw err;
        refusal = err.message;
      }
    }
    if (refusal !== null) audit('systeme', 'alert_relay_refused', { incidentId, details: `appareil n°${deviceId}, incident n°${incidentId} : ${refusal} (relais Internet)` });
    remember();
  }

  /** Nombre d'entrees nouvellement traitees. */
  function treat(acks: unknown[]): number {
    db.prepare('DELETE FROM alert_relay_seen WHERE ts <= ?').run(now() - MEMORY_MS);
    let treated = 0;
    for (const entry of acks.slice(0, RELAY_MAX_DONE)) {
      // Sans identifiant valide, rien a rendre au portail : ignoree.
      if (typeof entry !== 'object' || entry === null) continue;
      const e = entry as Record<string, unknown>;
      if (!isId(e.id)) continue;
      try {
        handle(e);
        done.add(e.id);
        treated++;
      } catch (err) {
        warn(err);
      }
    }
    return treated;
  }

  /** Une releve : les confirmations en attente, ou null (injoignable, refuse, illisible). Ne leve jamais d'exception. */
  async function exchange(sent: number[]): Promise<unknown[] | null> {
    const controller = new AbortController();
    const abort = setTimeout(() => controller.abort(), timeoutMs);
    current = controller;
    try {
      // Exactement {done:[...]} : le portail refuse tout autre corps.
      const body = JSON.stringify({ done: sent });
      const t = now();
      const res = await doFetch(pullUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [SITE_HEADER]: siteId, [TIME_HEADER]: String(t), [SIGNATURE_HEADER]: sign(key, siteId, t, body) },
        body,
        signal: controller.signal,
        redirect: 'error',
      });
      if (!res.ok) {
        await res.body?.cancel();
        return null;
      }
      const text = await readCapped(res, MAX_RESPONSE_BYTES);
      const data = text === null ? null : (JSON.parse(text) as { acks?: unknown } | null);
      return Array.isArray(data?.acks) ? data.acks : null;
    } catch {
      return null;
    } finally {
      clearTimeout(abort);
      current = null;
    }
  }

  /** Un tour de minuterie : releve si c'est l'heure. Une seule a la fois. Ne leve jamais d'exception. */
  async function tick(): Promise<void> {
    if (!active || stopped || busy) return;
    busy = true;
    try {
      const t = now();
      const since = t - lastAttempt;
      // Marge d'un demi-tour : une minuterie en avance de quelques millisecondes ne repousse pas la releve d'un tour.
      // Une horloge qui recule (since < 0) ne suspend pas les releves.
      if (since >= 0 && since < RELAY_IDLE_MS - RELAY_TICK_MS / 2 && !db.prepare("SELECT 1 AS x FROM incident WHERE status = 'open' LIMIT 1").get()) return;
      const paired = countAlertDevices(db);
      if (paired[1] + paired[2] === 0) return;
      lastAttempt = t;
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const sent = [...done].slice(0, RELAY_MAX_DONE);
        const acks = await exchange(sent);
        if (stopped || acks === null) return; // apres stop(), la base est peut-etre fermee
        for (const id of sent) done.delete(id);
        const treated = treat(acks);
        flushUnverifiable();
        if (treated === 0) return;
      }
    } catch (err) {
      warn(err);
    } finally {
      busy = false;
    }
  }

  function start(): void {
    if (!active || stopped || timer) return;
    timer = setInterval(() => void tick(), RELAY_TICK_MS);
    timer.unref();
    void tick();
  }

  function stop(): void {
    stopped = true;
    if (timer) clearInterval(timer);
    timer = null;
    current?.abort();
  }

  /** Pour la console : des hotes seulement, jamais de secret. */
  const status = (): { active: boolean; portalHost: string | null; announcedHost: string | null } => ({
    active,
    portalHost: active ? new URL(url).host : null,
    announcedHost: announced === null ? null : new URL(announced).host,
  });

  return { deviceRelay, tick, start, stop, status };
}
