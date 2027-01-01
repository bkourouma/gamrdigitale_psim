import { join } from 'node:path';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { MAX_SKEW_MS } from '../../server/portal.ts';
import { checkCredentials, clearFailures, createSession, destroySession, isThrottled, principalFor, recordFailure, setPassword, visibleSite, visibleSites } from './accounts.ts';
import type { Principal } from './accounts.ts';
import { RELAY_ACK_PATH, RELAY_PULL_PATH, RELAY_TOKEN_HEADER } from '../relayproto.ts';
import { writeAudit } from './db.ts';
import { groupDetail, groupsOverview, scopeOf, withGroupPaths } from './groupviews.ts';
import { authenticateIngest, parseSummary, storeSummary } from './ingest.ts';
import { addressKey, createRateLimiter } from './ratelimit.ts';
import { RELAY_ACK_BODY_LIMIT, RELAY_MAX_ACKS_PER_MIN, RELAY_MAX_PULLS_PER_MIN, RELAY_MAX_REFUSALS_PER_MIN, RELAY_PULL_BODY_LIMIT, ackTimeAccepted, dropAcks, enqueueAck, parseAck, parsePull, pendingAcks, relayTokenAccepted } from './relay.ts';
import { RANGES, overview, siteCards, siteDetail } from './views.ts';

export const SESSION_COOKIE = 'portal_session';

export interface PortalAppOptions {
  db: DatabaseSync;
  master: Buffer;
  now?: () => number;
  staleAfterMs: number;
  cookieSecure?: boolean;
  trustProxy?: boolean;
  webDir: string;
}

declare module 'express-serve-static-core' {
  interface Request {
    principal?: Principal;
  }
}

function cookieOf(req: Request, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function createPortalApp(options: PortalAppOptions) {
  const { db, master } = options;
  const now = options.now ?? Date.now;
  const app = express();
  app.disable('x-powered-by');
  if (options.trustProxy) app.set('trust proxy', 1);

  app.use((_req, res, next) => {
    // Aucun script ni style venu d'ailleurs, aucune page integree dans un autre site, rien de mis en cache pour les donnees.
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    next();
  });
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.get('/healthz', (_req, res) => {
    try {
      db.prepare('SELECT 1').get();
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false });
    }
  });

  // ------------------------------------------------------------ reception des sites (corps brut : la signature porte dessus)

  app.post('/api/ingest', express.raw({ type: () => true, limit: '2mb' }), (req, res) => {
    const t = now();
    const throttleKey = `ingest|${req.ip}`;
    if (isThrottled(throttleKey, t)) return void res.status(429).json({ error: 'trop de tentatives refusees' });
    const body = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    const auth = authenticateIngest(db, master, req.headers, body, t);
    if (!auth.ok) {
      recordFailure(throttleKey, t);
      return void res.status(auth.status).json({ error: auth.error });
    }
    let json: unknown;
    try {
      json = JSON.parse(body);
    } catch {
      return void res.status(400).json({ error: 'corps illisible (JSON attendu)' });
    }
    const parsed = parseSummary(json);
    if (!parsed.ok) return void res.status(400).json({ error: parsed.error });
    // Un resume signe par CE site ne parle que de ce site, et date d'un moment plausible (sinon il figerait l'etat dans le futur).
    if (parsed.summary.siteId !== auth.site.id) return void res.status(400).json({ error: "l'identifiant du site dans le resume ne correspond pas a celui de l'envoi" });
    if (Math.abs(parsed.summary.generatedAt - t) > MAX_SKEW_MS) return void res.status(400).json({ error: "horloge : la date du resume est trop eloignee de l'heure du portail" });
    const result = storeSummary(db, auth.site.id, parsed.summary, t);
    res.json({ ok: true, result });
  });

  // ------------------------------------------------------------ relais des confirmations d'alarme (sans session)

  const rawText = (req: Request) => (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
  const smallBody = (limit: number) => express.raw({ type: () => true, limit, inflate: false });

  function tooMany(res: Response, waitMs: number): void {
    res.setHeader('Retry-After', String(Math.ceil(waitMs / 1000)));
    res.status(429).json({ error: 'trop de demandes' });
  }

  /**
   * Refus d'une route du relais. La limite par adresse ne compte que les REFUS, et s'applique APRES la verification : des
   * telephones partagent souvent une adresse publique (operateur mobile), et un tiers qui inonde depuis la meme adresse ne
   * doit pas empecher un appareil legitime de confirmer une alarme. Verifier coute quelques empreintes et une lecture ; un
   * refus n'ecrit jamais en base, et au plus une ligne par minute dans la console.
   */
  function relayRefusals(path: string) {
    const perAddress = createRateLimiter(RELAY_MAX_REFUSALS_PER_MIN);
    let count = 0;
    let loggedAt = -Infinity;
    return (req: Request, res: Response, status: number, error: string): void => {
      const t = now();
      count++;
      if (Math.abs(t - loggedAt) >= 60_000) {
        console.warn(`[portail] ${path} : ${count} demande(s) refusee(s) depuis la derniere ligne (derniere : ${status})`);
        count = 0;
        loggedAt = t;
      }
      const waitMs = perAddress.hit(addressKey(req.ip), t);
      if (waitMs > 0) return tooMany(res, waitMs);
      res.status(status).json({ error });
    };
  }
  type Refuse = ReturnType<typeof relayRefusals>;

  /** Corps trop gros, compresse ou interrompu : compte comme un refus. Une erreur interne suit le chemin commun. */
  const refusedBody = (refuse: Refuse) => (err: Error & { status?: number }, req: Request, res: Response, next: NextFunction) => {
    const status = err.status ?? 500;
    if (status >= 500) return next(err);
    refuse(req, res, status, status === 413 ? 'Corps trop volumineux' : 'Requete invalide');
  };

  const refuseAck = relayRefusals(RELAY_ACK_PATH);
  const acksPerDevice = createRateLimiter(RELAY_MAX_ACKS_PER_MIN);
  app.post(
    RELAY_ACK_PATH,
    smallBody(RELAY_ACK_BODY_LIMIT),
    (req: Request, res: Response) => {
      const t = now();
      const ack = parseAck(rawText(req));
      if (!ack) return refuseAck(req, res, 400, 'demande invalide');
      if (!relayTokenAccepted(db, master, ack.siteId, ack.deviceId, req.headers[RELAY_TOKEN_HEADER])) return refuseAck(req, res, 401, 'refuse');
      const waitMs = acksPerDevice.hit(`${ack.siteId}|${ack.deviceId}`, t);
      if (waitMs > 0) return tooMany(res, waitMs);
      // Le PSIM refuserait cette confirmation : mieux vaut le dire a l'appareil que lui repondre « transmis ».
      if (!ackTimeAccepted(ack.ts, t)) return refuseAck(req, res, 400, "horloge : l'heure de la confirmation est trop eloignee de celle du portail");
      const result = enqueueAck(db, ack.siteId, ack, t);
      if (result === 'full') return refuseAck(req, res, 429, 'trop de confirmations en attente');
      if (result === 'queued') console.log(`[portail] confirmation d'alarme en attente : site ${ack.siteId}, appareil ${ack.deviceId}, incident ${ack.incidentId}`);
      res.status(202).json({ status: 'queued' });
    },
    refusedBody(refuseAck),
  );

  const refusePull = relayRefusals(RELAY_PULL_PATH);
  const pullsPerSite = createRateLimiter(RELAY_MAX_PULLS_PER_MIN);
  app.post(
    RELAY_PULL_PATH,
    smallBody(RELAY_PULL_BODY_LIMIT),
    (req: Request, res: Response) => {
      const t = now();
      const body = rawText(req);
      const auth = authenticateIngest(db, master, req.headers, body, t);
      if (!auth.ok) return refusePull(req, res, auth.status, auth.error);
      const waitMs = pullsPerSite.hit(auth.site.id, t);
      if (waitMs > 0) return tooMany(res, waitMs);
      const done = parsePull(body);
      if (!done) return refusePull(req, res, 400, 'demande invalide');
      dropAcks(db, auth.site.id, done);
      res.json({ acks: pendingAcks(db, auth.site.id, t) });
    },
    refusedBody(refusePull),
  );

  // ------------------------------------------------------------ le reste : JSON, meme origine, session

  app.use(express.json({ limit: '10kb' }));

  // Un navigateur qui poste depuis un autre site envoie son origine : on la refuse. (Le cookie est deja SameSite=Strict.)
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    const origin = req.headers.origin;
    if (origin) {
      let host = '';
      try {
        host = new URL(origin).host;
      } catch {
        // « null » (page locale, contexte isole) : refuse
      }
      if (host !== req.headers.host) return void res.status(403).json({ error: 'origine refusee' });
    }
    next();
  });

  const cookieFlags = (maxAgeS: number) => `Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeS}${options.cookieSecure ? '; Secure' : ''}`;

  function user(req: Request, res: Response, next: NextFunction): void {
    const p = principalFor(db, cookieOf(req, SESSION_COOKIE), now());
    if (!p) return void res.status(401).json({ error: 'connexion requise' });
    req.principal = p;
    next();
  }
  /** Un compte au mot de passe initial ne voit rien tant qu'il ne l'a pas change. */
  function ready(req: Request, res: Response, next: NextFunction): void {
    if (req.principal!.mustChangePassword) return void res.status(403).json({ error: 'password_change_required' });
    next();
  }
  // `scopeGroups` : les groupes auxquels un directeur est limite (vide : toute son organisation), pour le lui dire a l'ecran.
  const me = (p: Principal) => ({ username: p.username, displayName: p.displayName, role: p.role, mustChangePassword: p.mustChangePassword, scopeGroups: p.mustChangePassword ? [] : scopeOf(db, p) });

  app.post('/api/login', (req, res) => {
    const t = now();
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase().slice(0, 60) : '';
    const password = typeof req.body?.password === 'string' ? req.body.password.slice(0, 200) : '';
    const keys = [`login|${req.ip}`, `login|${req.ip}|${username}`];
    if (keys.some((k) => isThrottled(k, t))) return void res.status(429).json({ error: 'Trop de tentatives. Réessayez dans une minute.' });
    const ok = username && password ? checkCredentials(db, username, password) : null;
    if (!ok) {
      for (const k of keys) recordFailure(k, t);
      writeAudit(db, username || '?', 'login_failed', `ip ${req.ip}`, t);
      return void res.status(401).json({ error: 'Identifiant ou mot de passe incorrect.' });
    }
    for (const k of keys) clearFailures(k);
    const token = createSession(db, ok.username, ok.epoch, t);
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; ${cookieFlags(12 * 3600)}`);
    writeAudit(db, ok.username, 'login', `ip ${req.ip}`, t);
    res.json(me(principalFor(db, token, t)!));
  });

  app.post('/api/logout', (req, res) => {
    destroySession(db, cookieOf(req, SESSION_COOKIE));
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; ${cookieFlags(0)}`);
    res.json({ ok: true });
  });

  app.get('/api/me', user, (req, res) => void res.json(me(req.principal!)));

  app.post('/api/password', user, (req, res) => {
    const p = req.principal!;
    const t = now();
    const key = `password|${p.username}`;
    if (isThrottled(key, t)) return void res.status(429).json({ error: 'Trop de tentatives. Réessayez dans une minute.' });
    const current = typeof req.body?.current === 'string' ? req.body.current.slice(0, 200) : '';
    const next = typeof req.body?.next === 'string' ? req.body.next.slice(0, 201) : '';
    const verified = checkCredentials(db, p.username, current);
    if (!verified) {
      recordFailure(key, t);
      return void res.status(400).json({ error: 'Le mot de passe actuel est incorrect.' });
    }
    if (next === current) return void res.status(400).json({ error: "Le nouveau mot de passe doit être différent de l'ancien." });
    try {
      setPassword(db, p.username, next, false, t);
    } catch (err) {
      return void res.status(400).json({ error: `Mot de passe refusé : ${(err as Error).message.replace(/^mot de passe /, '')}.` });
    }
    // setPassword a coupe toutes les sessions, y compris celle-ci : on en ouvre une nouvelle.
    const fresh = db.prepare('SELECT session_epoch FROM portal_user WHERE username = ?').get(p.username) as { session_epoch: number };
    const token = createSession(db, p.username, fresh.session_epoch, t);
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; ${cookieFlags(12 * 3600)}`);
    writeAudit(db, p.username, 'password_changed', undefined, t);
    res.json(me(principalFor(db, token, t)!));
  });

  app.get('/api/overview', user, ready, (req, res) => {
    const sites = visibleSites(db, req.principal!);
    res.json(overview(db, sites, now(), options.staleAfterMs));
  });

  app.get('/api/sites', user, ready, (req, res) => {
    res.json(withGroupPaths(db, req.principal!, siteCards(db, visibleSites(db, req.principal!), now(), options.staleAfterMs)));
  });

  app.get('/api/sites/:id', user, ready, (req, res) => {
    const site = visibleSite(db, req.principal!, String(req.params.id));
    if (!site) return void res.status(404).json({ error: 'Site introuvable' });
    const asked = Number(req.query.days ?? 30);
    const days = (RANGES as readonly number[]).includes(asked) ? asked : 30;
    const detail = siteDetail(db, site, days, now(), options.staleAfterMs);
    res.json({ ...detail, groupPath: withGroupPaths(db, req.principal!, [{ groupId: site.group_id }])[0].groupPath });
  });

  // Niveau groupe : organisations, groupes classes pire-d'abord, sites sans groupe. Tout vient du compte, rien du navigateur.
  app.get('/api/groups', user, ready, (req, res) => {
    res.json(groupsOverview(db, req.principal!, now(), options.staleAfterMs));
  });

  app.get('/api/groups/:id', user, ready, (req, res) => {
    // Un identifiant mal forme, absent ou hors perimetre : meme reponse (on ne revele pas qu'un groupe existe).
    const raw = String(req.params.id);
    const detail = /^[1-9]\d{0,9}$/.test(raw) ? groupDetail(db, req.principal!, Number(raw), now(), options.staleAfterMs) : null;
    if (!detail) return void res.status(404).json({ error: 'Groupe introuvable' });
    res.json(detail);
  });

  app.all('/api/*splat', (_req, res) => void res.status(404).json({ error: 'Introuvable' }));

  app.use(express.static(options.webDir, { index: 'index.html', maxAge: 0 }));
  app.get('/{*splat}', (_req, res) => res.sendFile(join(options.webDir, 'index.html')));

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    // Corps trop gros, JSON invalide... : une reponse nette, jamais la trace de la pile.
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500) console.error('[portail] erreur :', err);
    res.status(status).json({ error: status === 413 ? 'Corps trop volumineux' : status < 500 ? 'Requete invalide' : 'Erreur interne' });
  });

  return app;
}
