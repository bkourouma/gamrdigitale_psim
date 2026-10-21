import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import type { Express, Request } from 'express';
import { AGENT_SCHEMA } from './agents.ts';
import type { Agents } from './agents.ts';
import type { Engine } from './engine.ts';
import { PsimError } from './errors.ts';
import { hasForbiddenChar, normalizeName } from './text.ts';
import type { MountContext } from './types.ts';

/**
 * Montres connectees des agents (position GPS et bouton SOS). Contrat : docs/MONTRES.md.
 *
 * Les montres « SeTracker / Dowear » (oteeto KS1 et clones) parlent en TCP au serveur dont l'adresse leur est donnee par SMS.
 * Trame : `[FF*IMEI*LLLL*contenu]`, LLLL = longueur du contenu en hexadecimal (voir `parseFrames`).
 *
 *  - une montre est ENROLEE par un administrateur (IMEI + agent) ; une trame d'un IMEI inconnu n'obtient aucune reponse ;
 *  - l'IMEI n'est pas un secret : le port doit etre ferme aux autres que les montres (pare-feu, APN prive) ;
 *  - seul le DERNIER point GPS est conserve (pas d'historique de deplacements) ;
 *  - un SOS devient un SOS d'agent (agents.sos), dedoublonne sur 2 minutes : la montre repete son alarme tant qu'elle n'a pas de reponse.
 */

const MAX_FRAME = 2048;
const MAX_BUFFER = 8192;
const MAX_CONNECTIONS = 500;
const IDLE_MS = 6 * 60_000;
const SOS_DEDUP_MS = 2 * 60_000;
const ONLINE_MS = 10 * 60_000;
const MAX_WATCHES = 200;
const MAX_LABEL = 60;
const IMEI = /^\d{8,20}$/;

/** Bits de l'etat terminal (champ 17 de UD/AL). A CONFIRMER sur le materiel : voir docs/MONTRES.md § 4. */
export const STATUS_LOW_BATTERY = 0x1;
export const STATUS_FENCE_OUT = 0x2;
export const STATUS_FENCE_IN = 0x4;
export const STATUS_REMOVED = 0x8;
export const STATUS_SOS = 0x10000;
const KNOWN_NON_SOS = STATUS_LOW_BATTERY | STATUS_FENCE_OUT | STATUS_FENCE_IN | STATUS_REMOVED;

export interface Frame {
  vendor: string;
  imei: string;
  content: string;
}

/** Decoupe un flux TCP en trames. Rend aussi ce qui reste (trame incomplete). Une trame incoherente est ecartee jusqu'au `]` suivant. */
export function parseFrames(input: string): { frames: Frame[]; rest: string } {
  const frames: Frame[] = [];
  let s = input;
  for (;;) {
    const start = s.indexOf('[');
    if (start < 0) return { frames, rest: '' };
    s = s.slice(start);
    const head = /^\[([A-Za-z0-9]{2})\*(\d{8,20})\*([0-9A-Fa-f]{4})\*/.exec(s);
    if (!head) {
      if (s.length < 40 && /^\[[A-Za-z0-9*]*$/.test(s)) return { frames, rest: s }; // debut de trame
      s = s.slice(1);
      continue;
    }
    const length = Number.parseInt(head[3], 16);
    const end = head[0].length + length;
    if (length > MAX_FRAME) {
      s = s.slice(1);
      continue;
    }
    if (s.length < end + 1) {
      // Longueur fausse : si une autre trame commence plus loin, celle-ci est perdue ; sinon on attend la suite.
      if (/\[[A-Za-z0-9]{2}\*\d{8,20}\*[0-9A-Fa-f]{4}\*/.test(s.slice(1))) {
        s = s.slice(1);
        continue;
      }
      return { frames, rest: s };
    }
    if (s[end] !== ']') {
      s = s.slice(1); // longueur fausse : on cherche la trame suivante
      continue;
    }
    frames.push({ vendor: head[1], imei: head[2], content: s.slice(head[0].length, end) });
    s = s.slice(end + 1);
  }
}

export const reply = (f: Frame, content: string) => `[${f.vendor}*${f.imei}*${content.length.toString(16).padStart(4, '0')}*${content}]`;

export interface Location {
  /** Heure du releve (UTC, ms). */
  at: number;
  valid: boolean;
  lat: number;
  lon: number;
  battery: number | null;
  status: number;
}

/** `UD,ddmmyy,hhmmss,A,lat,N,lon,E,vitesse,cap,altitude,satellites,gsm,batterie,pas,chutes,etat,...` (UD, UD2 et AL). */
export function parseLocation(content: string): Location | null {
  const f = content.split(',');
  if (f.length < 13) return null;
  const date = /^(\d{2})(\d{2})(\d{2})$/.exec(f[1]);
  const time = /^(\d{2})(\d{2})(\d{2})$/.exec(f[2]);
  if (!date || !time) return null;
  let lat = Number(f[4]);
  let lon = Number(f[6]);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || f[4] === '' || f[6] === '') return null;
  if (f[5] === 'S') lat = -lat;
  if (f[7] === 'W') lon = -lon;
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  const at = Date.UTC(2000 + Number(date[3]), Number(date[2]) - 1, Number(date[1]), Number(time[1]), Number(time[2]), Number(time[3]));
  const battery = f[13] !== undefined && /^\d{1,3}$/.test(f[13]) ? Math.min(100, Number(f[13])) : null;
  const status = f[16] !== undefined && /^[0-9A-Fa-f]{1,8}$/.test(f[16]) ? Number.parseInt(f[16], 16) : 0;
  return { at, valid: f[3] === 'A', lat, lon, battery, status };
}

/** Vrai si l'alarme est un SOS : bit SOS, ou alarme SANS aucune cause connue (mieux vaut une fausse alerte qu'un SOS perdu). */
export function isSosStatus(status: number): boolean {
  if (status & STATUS_SOS) return true;
  return (status & KNOWN_NON_SOS) === 0;
}

export interface WatchView {
  imei: string;
  label: string;
  /** Agent a qui la montre est affectee, ou null (montre libre : son SOS est quand meme traite). */
  username: string | null;
  displayName: string | null;
  assignedAt: number | null;
  online: boolean;
  lastSeenAt: number | null;
  battery: number | null;
  position: { lat: number; lon: number; at: number; valid: boolean } | null;
  lastSosAt: number | null;
}

/** Montre non enrolee qui s'est annoncee (aide a l'enrolement : l'IMEI se lit ici plutot que sur la montre). */
export interface SeenWatch {
  imei: string;
  firstAt: number;
  lastAt: number;
  frames: number;
  /** Debut de la derniere trame recue (cmd et premiers champs). */
  sample: string;
}

export interface WatchesDeps {
  db: DatabaseSync;
  engine: Pick<Engine, 'audit'>;
  agents: Pick<Agents, 'sos'>;
  now?: () => number;
}


type Row = Record<string, unknown>;

const MAX_SEEN = 30;
const SEEN_TTL_MS = 24 * 3_600_000;
const SAMPLE_LEN = 120;

export function createWatches(deps: WatchesDeps) {
  const { db, engine, agents } = deps;
  const now = deps.now ?? Date.now;
  // La table est creee avec celles des agents (AGENT_SCHEMA). Ancienne forme : agent obligatoire (username NOT NULL), sans date d'affectation.
  const cols = db.prepare('PRAGMA table_info(agent_watch)').all() as { name: string; notnull: number }[];
  if (cols.length > 0 && (cols.find((c) => c.name === 'username')?.notnull === 1 || !cols.some((c) => c.name === 'assigned_at'))) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('ALTER TABLE agent_watch RENAME TO agent_watch_old');
      db.exec(AGENT_SCHEMA.match(/CREATE TABLE IF NOT EXISTS agent_watch \([\s\S]*?\);/)![0]);
      db.exec('INSERT INTO agent_watch (imei, label, username, assigned_at, created_at, created_by, last_seen_at, battery, lat, lon, fix_at, fix_valid, last_sos_at) SELECT imei, label, username, created_at, created_at, created_by, last_seen_at, battery, lat, lon, fix_at, fix_valid, last_sos_at FROM agent_watch_old');
      db.exec('DROP TABLE agent_watch_old');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  const audit = (actor: string, action: string, details?: string) => engine.audit(actor, action, details ? { details } : undefined);
  const seen = new Map<string, SeenWatch>();

  function noteUnknown(f: Frame): void {
    const t = now();
    for (const [k, v] of seen) if (t - v.lastAt > SEEN_TTL_MS) seen.delete(k);
    const known = seen.get(f.imei);
    if (known) {
      known.lastAt = t;
      known.frames += 1;
      known.sample = f.content.slice(0, SAMPLE_LEN);
      return;
    }
    if (seen.size >= MAX_SEEN) return;
    seen.set(f.imei, { imei: f.imei, firstAt: t, lastAt: t, frames: 1, sample: f.content.slice(0, SAMPLE_LEN) });
    console.warn(`[watches] montre non enrolee vue : IMEI ${f.imei} (${f.content.slice(0, 30)})`);
  }

  const unknown = (): SeenWatch[] => {
    const t = now();
    return [...seen.values()].filter((v) => t - v.lastAt <= SEEN_TTL_MS).sort((a, b) => b.lastAt - a.lastAt);
  };

  function view(r: Row): WatchView {
    const seen = r.last_seen_at as number | null;
    const username = (r.username as string | null) ?? null;
    const profile = username === null ? undefined : (db.prepare('SELECT display_name FROM agent_profile WHERE username = ?').get(username) as Row | undefined);
    return {
      imei: r.imei as string,
      label: r.label as string,
      username,
      displayName: username === null ? null : ((profile?.display_name as string | undefined) ?? username),
      assignedAt: (r.assigned_at as number | null) ?? null,
      online: seen !== null && now() - seen < ONLINE_MS,
      lastSeenAt: seen,
      battery: (r.battery as number | null) ?? null,
      position: r.lat === null || r.fix_at === null ? null : { lat: r.lat as number, lon: r.lon as number, at: r.fix_at as number, valid: r.fix_valid === 1 },
      lastSosAt: (r.last_sos_at as number | null) ?? null,
    };
  }

  const list = (): WatchView[] => (db.prepare('SELECT * FROM agent_watch ORDER BY label COLLATE NOCASE').all() as Row[]).map(view);

  /** Agent designe par la saisie : absent, vide ou null = aucun (montre libre) ; sinon un profil d'agent existant. */
  function agentOf(value: unknown): string | null {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'string' || !db.prepare('SELECT 1 AS x FROM agent_profile WHERE username = ?').get(value)) throw new PsimError(400, 'Agent inconnu');
    return value;
  }

  /** Renomme la montre et/ou l'affecte a un agent (`username`: un agent, ou null pour la liberer). Une affectation est datee et journalisee. */
  function update(actor: string, imei: string, input: unknown): WatchView {
    const row = db.prepare('SELECT * FROM agent_watch WHERE imei = ?').get(imei) as Row | undefined;
    if (!row) throw new PsimError(404, 'Montre introuvable');
    const b = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
    if (b.label === undefined && !('username' in b)) throw new PsimError(400, 'Rien a modifier');
    let label = row.label as string;
    if (b.label !== undefined) {
      label = typeof b.label === 'string' ? normalizeName(b.label) : '';
      if (label.length < 1 || label.length > MAX_LABEL || hasForbiddenChar(label)) throw new PsimError(400, `Nom de la montre : 1 a ${MAX_LABEL} caracteres`);
    }
    const before = (row.username as string | null) ?? null;
    const after = 'username' in b ? agentOf(b.username) : before;
    const name = (u: string | null) => (u === null ? 'aucun agent' : `agent ${u}`);
    db.prepare('UPDATE agent_watch SET label = ?, username = ?, assigned_at = ? WHERE imei = ?').run(label, after, after === before ? ((row.assigned_at as number | null) ?? null) : after === null ? null : now(), imei);
    if (label !== row.label) audit(actor, 'agent_watch_renamed', `montre « ${row.label as string} » devient « ${label} »`);
    if (after !== before) audit(actor, 'agent_watch_assigned', `montre « ${label} » : ${name(before)} -> ${name(after)}`);
    return view(db.prepare('SELECT * FROM agent_watch WHERE imei = ?').get(imei) as Row);
  }

  function enrol(actor: string, input: unknown): WatchView {
    const b = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
    if (typeof b.imei !== 'string' || !IMEI.test(b.imei.trim())) throw new PsimError(400, 'IMEI : 8 a 20 chiffres');
    const imei = b.imei.trim();
    const label = typeof b.label === 'string' ? normalizeName(b.label) : '';
    if (label.length < 1 || label.length > MAX_LABEL || hasForbiddenChar(label)) throw new PsimError(400, `Nom de la montre : 1 a ${MAX_LABEL} caracteres`);
    const username = agentOf(b.username);
    if (db.prepare('SELECT 1 AS x FROM agent_watch WHERE imei = ?').get(imei)) throw new PsimError(409, 'Cette montre est deja enrolee');
    if ((db.prepare('SELECT COUNT(*) AS n FROM agent_watch').get() as { n: number }).n >= MAX_WATCHES) throw new PsimError(409, `${MAX_WATCHES} montres au plus`);
    db.prepare('INSERT INTO agent_watch (imei, label, username, assigned_at, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)').run(imei, label, username, username === null ? null : now(), now(), actor);
    seen.delete(imei);
    audit(actor, 'agent_watch_created', `montre « ${label} » (${username === null ? 'non affectee' : `agent ${username}`})`);
    return view(db.prepare('SELECT * FROM agent_watch WHERE imei = ?').get(imei) as Row);
  }

  function remove(actor: string, imei: string): void {
    const row = db.prepare('SELECT label FROM agent_watch WHERE imei = ?').get(imei) as Row | undefined;
    if (!row) throw new PsimError(404, 'Montre introuvable');
    db.prepare('DELETE FROM agent_watch WHERE imei = ?').run(imei);
    audit(actor, 'agent_watch_deleted', `montre « ${row.label as string} »`);
  }

  /** Traite une trame d'une montre enrolee ; rend la reponse a renvoyer (ou null). */
  function handle(f: Frame): string | null {
    const row = db.prepare('SELECT * FROM agent_watch WHERE imei = ?').get(f.imei) as Row | undefined;
    if (!row) {
      noteUnknown(f);
      return null;
    }
    const t = now();
    const cmd = f.content.split(',', 1)[0];
    const heard = () => db.prepare('UPDATE agent_watch SET last_seen_at = ? WHERE imei = ?').run(t, f.imei);
    if (cmd === 'LK') {
      heard();
      const battery = /^LK,\d+,\d+,(\d{1,3})/.exec(f.content);
      if (battery) db.prepare('UPDATE agent_watch SET battery = ? WHERE imei = ?').run(Math.min(100, Number(battery[1])), f.imei);
      return reply(f, 'LK');
    }
    if (cmd !== 'UD' && cmd !== 'UD2' && cmd !== 'AL') return null;
    heard();
    const loc = parseLocation(f.content);
    if (loc) {
      // Heure de la montre ignoree si elle derive de plus de 10 min : l'horloge du serveur fait foi pour l'age du point.
      const at = Math.abs(t - loc.at) > 10 * 60_000 ? t : loc.at;
      if (loc.valid) db.prepare('UPDATE agent_watch SET lat = ?, lon = ?, fix_at = ?, fix_valid = 1 WHERE imei = ?').run(loc.lat, loc.lon, at, f.imei);
      if (loc.battery !== null) db.prepare('UPDATE agent_watch SET battery = ? WHERE imei = ?').run(loc.battery, f.imei);
    }
    if (cmd === 'AL') {
      // Trame brute des alarmes : sert a confirmer le format reel de la montre (docs/MONTRES.md § 4).
      console.log(`[watches] alarme ${row.label as string} : ${f.content.slice(0, 200)}`);
      const status = loc?.status ?? 0;
      const last = row.last_sos_at as number | null;
      if (isSosStatus(status) && (last === null || t - last >= SOS_DEDUP_MS)) {
        const fresh = db.prepare('SELECT lat, lon, fix_at FROM agent_watch WHERE imei = ?').get(f.imei) as Row;
        const gps = fresh.lat === null ? null : { lat: fresh.lat as number, lon: fresh.lon as number, at: fresh.fix_at as number };
        try {
          const input = { clientId: `watch-${f.imei}-${Math.floor(t / SOS_DEDUP_MS)}`, phoneAt: t, discreet: false };
          const source = { imei: f.imei, label: row.label as string, gps };
          try {
            agents.sos((row.username as string | null) ?? null, 0, input, false, source);
          } catch (err) {
            // Agent affecte disparu (profil supprime) : le SOS part quand meme, comme celui d'une montre libre.
            if (row.username === null || !(err instanceof PsimError) || err.status >= 500) throw err;
            agents.sos(null, 0, input, false, source);
          }
          db.prepare('UPDATE agent_watch SET last_sos_at = ? WHERE imei = ?').run(t, f.imei);
        } catch (err) {
          // Pas de reponse : la montre repete son alarme, et le SOS reste a faire.
          console.error(`[watches] SOS de la montre ${row.label as string} non enregistre :`, err instanceof Error ? err.message : err);
          return null;
        }
      } else if (status & STATUS_LOW_BATTERY) {
        audit('systeme', 'agent_watch_low_battery', `montre « ${row.label as string} »`);
      }
    }
    return reply(f, cmd);
  }

  /** Ecoute TCP des montres. Port 0 = port libre (essais). */
  function listen(port: number, host: string): Promise<Server> {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      if (sockets.size >= MAX_CONNECTIONS) return void socket.destroy();
      sockets.add(socket);
      socket.setEncoding('latin1');
      socket.setTimeout(IDLE_MS, () => socket.destroy());
      let pending = '';
      socket.on('data', (chunk: string) => {
        pending += chunk;
        if (pending.length > MAX_BUFFER) return void socket.destroy();
        const { frames, rest } = parseFrames(pending);
        pending = rest;
        for (const f of frames) {
          let out: string | null = null;
          try {
            out = handle(f);
          } catch (err) {
            console.error('[watches] trame ignoree :', err instanceof Error ? err.message : err);
          }
          if (out) socket.write(out, 'latin1');
        }
      });
      socket.on('error', () => socket.destroy());
      socket.on('close', () => sockets.delete(socket));
    });
    server.on('close', () => sockets.forEach((s) => s.destroy()));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => resolve(server));
    });
  }

  function mount(app: Express, ctx: MountContext): void {
    const small = ctx.json('4kb');
    app.get('/api/watches', ctx.staff, (_req, res) => void res.set('Cache-Control', 'no-store').json(list()));
    app.get('/api/watches/unknown', ctx.adminOnly, (_req, res) => void res.set('Cache-Control', 'no-store').json(unknown()));
    app.post('/api/watches', ctx.adminOnly, small, (req: Request, res) => void res.status(201).json(enrol(ctx.actorOf(req), req.body)));
    app.patch('/api/watches/:imei', ctx.adminOnly, small, (req: Request, res) => void res.json(update(ctx.actorOf(req), String(req.params.imei), req.body)));
    app.delete('/api/watches/:imei', ctx.adminOnly, (req, res) => {
      remove(ctx.actorOf(req), String(req.params.imei));
      res.json({ ok: true });
    });
  }

  return { list, unknown, enrol, update, remove, handle, listen, mount };
}

export type Watches = ReturnType<typeof createWatches>;
