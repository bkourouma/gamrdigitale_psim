/**
 * Relais des confirmations d'alarme : une personne hors du site confirme depuis son telephone, le portail garde la
 * confirmation jusqu'a ce que le PSIM (connexions sortantes seulement) vienne la chercher.
 *
 * Le portail n'acquitte rien et ne peut pas verifier la signature de l'appareil : il transporte, le PSIM decide. D'ou les
 * regles de la file : une confirmation en attente n'est jamais ni ecrasee ni evincee. Comme deux confirmations du meme
 * incident par le meme appareil peuvent differer par leur signature (l'une fausse, l'autre vraie), elles coexistent ; au
 * plafond, c'est la nouvelle qui est refusee.
 */
import type { DatabaseSync } from 'node:sqlite';
import { MAX_SKEW_MS, SITE_ID_PATTERN, signatureMatches } from '../../server/portal.ts';
import { RELAY_ACK_TTL_MS, RELAY_MAX_DONE, relayToken } from '../relayproto.ts';
import { writeAudit } from './db.ts';
import { siteKey } from './keys.ts';

/** Une confirmation pese environ 230 octets. */
export const RELAY_ACK_BODY_LIMIT = 1024;
/** RELAY_MAX_DONE identifiants de 16 chiffres tiennent dans 9 ko. */
export const RELAY_PULL_BODY_LIMIT = 16 * 1024;
export const RELAY_MAX_PER_DEVICE = 20;
/** 50 appareils entierement satures : un seul appareil n'occupe que 2 % de la file de son site. */
export const RELAY_MAX_PER_SITE = 1000;
/** Confirmations remises par releve ; la suite vient au releve suivant. */
export const RELAY_PULL_BATCH = 200;

/** Demandes REFUSEES par minute et par adresse. Une demande valide n'est jamais bloquee par celles des autres (voir api.ts). */
export const RELAY_MAX_REFUSALS_PER_MIN = 30;
/** Demandes par minute d'un appareil authentifie. */
export const RELAY_MAX_ACKS_PER_MIN = 30;
/** Releves par minute d'un site authentifie (un PSIM en fait 12 au plus). */
export const RELAY_MAX_PULLS_PER_MIN = 120;

export interface RelayAck {
  deviceId: number;
  incidentId: number;
  ts: number;
  sig: string;
}

const HEX_256 = /^[0-9a-f]{64}$/;

/** Entier positif, ou sa forme decimale canonique (les champs d'une notification push arrivent en chaines). */
function positiveId(v: unknown): number | null {
  const n = typeof v === 'string' && /^[1-9]\d{0,15}$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null;
}

function jsonObject(body: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(body);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Un champ inconnu est ignore et jamais conserve (comme a l'ingest) : une appli plus recente peut toujours confirmer. */
export function parseAck(body: string): (RelayAck & { siteId: string }) | null {
  const o = jsonObject(body);
  if (!o) return null;
  const { siteId, ts, sig } = o;
  const deviceId = positiveId(o.deviceId);
  const incidentId = positiveId(o.incidentId);
  if (typeof siteId !== 'string' || !SITE_ID_PATTERN.test(siteId) || deviceId === null || incidentId === null) return null;
  if (typeof ts !== 'number' || !Number.isSafeInteger(ts) || ts <= 0 || typeof sig !== 'string' || !HEX_256.test(sig)) return null;
  return { siteId, deviceId, incidentId, ts, sig };
}

/**
 * Exactement {done:[...]}, rien d'autre : la signature d'un envoi ne couvre pas le chemin appele, c'est donc la forme du
 * corps qui empeche un resume capture d'etre presente ici.
 */
export function parsePull(body: string): number[] | null {
  const o = jsonObject(body);
  if (!o || Object.keys(o).length !== 1 || !Array.isArray(o.done) || o.done.length > RELAY_MAX_DONE) return null;
  return o.done.every((id) => Number.isSafeInteger(id) && id > 0) ? (o.done as number[]) : null;
}

/** Site inconnu, site desactive, jeton faux : meme calcul et meme reponse, rien ne revele quels sites existent. */
export function relayTokenAccepted(db: DatabaseSync, master: Buffer, siteId: string, deviceId: number, given: unknown): boolean {
  if (typeof given !== 'string' || !HEX_256.test(given)) return false;
  const site = db.prepare('SELECT key_version, active FROM site WHERE id = ?').get(siteId) as { key_version: number; active: number } | undefined;
  const expected = relayToken(siteKey(master, siteId, site?.key_version ?? 1), siteId, deviceId);
  return signatureMatches(expected, given) && site !== undefined && site.active === 1;
}

/** Meme regle que le PSIM (moins de 24 h), et meme tolerance d'horloge vers le futur que pour les envois des sites. */
export function ackTimeAccepted(ts: number, now: number): boolean {
  return ts > now - RELAY_ACK_TTL_MS && ts <= now + MAX_SKEW_MS;
}

/**
 * Les acces a la base sont synchrones et le portail n'a qu'un processus : rien ne s'intercale entre le compte et l'ajout.
 * Les bornes portent sur les lignes stockees : les perimees de ce site sont retirees avant de compter, sans ligne d'audit
 * (un depot ne doit pas remplir le journal).
 */
export function enqueueAck(db: DatabaseSync, siteId: string, a: RelayAck, now: number): 'queued' | 'duplicate' | 'full' {
  const same = db.prepare('SELECT 1 FROM relay_ack WHERE site_id = ? AND device_id = ? AND incident_id = ? AND ts = ? AND sig = ?').get(siteId, a.deviceId, a.incidentId, a.ts, a.sig);
  if (same) return 'duplicate';
  db.prepare('DELETE FROM relay_ack WHERE site_id = ? AND ts <= ?').run(siteId, now - RELAY_ACK_TTL_MS);
  const n = db.prepare('SELECT COUNT(*) AS site, COUNT(*) FILTER (WHERE device_id = ?) AS device FROM relay_ack WHERE site_id = ?').get(a.deviceId, siteId) as { site: number; device: number };
  if (n.device >= RELAY_MAX_PER_DEVICE || n.site >= RELAY_MAX_PER_SITE) return 'full';
  db.prepare('INSERT INTO relay_ack (site_id, device_id, incident_id, ts, sig) VALUES (?, ?, ?, ?, ?)').run(siteId, a.deviceId, a.incidentId, a.ts, a.sig);
  return 'queued';
}

export function pendingAcks(db: DatabaseSync, siteId: string, now: number): (RelayAck & { id: number })[] {
  return db
    .prepare('SELECT id, device_id AS deviceId, incident_id AS incidentId, ts, sig FROM relay_ack WHERE site_id = ? AND ts > ? ORDER BY id LIMIT ?')
    .all(siteId, now - RELAY_ACK_TTL_MS, RELAY_PULL_BATCH) as unknown as (RelayAck & { id: number })[];
}

/** Retire ce que le PSIM a traite, et seulement dans la file de CE site. Aucune ecriture pour une liste vide (cas courant). */
export function dropAcks(db: DatabaseSync, siteId: string, done: number[]): void {
  if (done.length > 0) db.prepare('DELETE FROM relay_ack WHERE site_id = ? AND id IN (SELECT value FROM json_each(?))').run(siteId, JSON.stringify(done));
}

/** Supprime les confirmations perimees. Une confirmation jamais relevee est une alarme que le PSIM a pu croire ignoree : on le note. */
export function purgeRelayAcks(db: DatabaseSync, now = Date.now()): void {
  const expired = db.prepare('DELETE FROM relay_ack WHERE ts <= ? RETURNING site_id').all(now - RELAY_ACK_TTL_MS) as { site_id: string }[];
  const perSite = new Map<string, number>();
  for (const { site_id } of expired) perSite.set(site_id, (perSite.get(site_id) ?? 0) + 1);
  for (const [siteId, n] of perSite) writeAudit(db, 'systeme', 'relay_ack_expired', `site ${siteId} : ${n} confirmation(s) d'alarme jamais relevee(s) par le PSIM`, now);
}
