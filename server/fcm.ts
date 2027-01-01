/**
 * Envoi FACULTATIF par Firebase Cloud Messaging (API HTTP v1) : sert a joindre l'application d'alerte hors du site.
 * Sans configuration, rien n'est envoye a Google. Aucun paquet tiers. Les messages d'erreur ne contiennent jamais
 * le jeton push, le jeton OAuth, la cle privee, l'assertion, ni une reponse recopiee.
 */
import { createPrivateKey, createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export interface FcmConfig { apiBase: string; projectId: string; clientEmail: string; privateKey: string; tokenUri: string; appId: string; apiKey: string; senderId: string }
/** Ce que l'appareil doit connaitre pour obtenir un jeton push : rien de secret cote serveur. */
export interface FcmPublicConfig { projectId: string; appId: string; apiKey: string; senderId: string }
export interface FcmClient {
  publicConfig: FcmPublicConfig;
  send(pushToken: string, data: Record<string, string>): Promise<void>; // leve FcmError
}

export class FcmError extends Error {
  /** Vrai si le jeton push n'existe plus (application desinstallee...) : a effacer. */
  unregistered: boolean;
  constructor(message: string, unregistered = false) {
    super(message);
    this.name = 'FcmError';
    this.unregistered = unregistered;
  }
}

const TIMEOUT_MS = 15_000;
const SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';

/** https partout, ou http vers cette machine seulement (faux service d'essai). */
function checkUrl(name: string, raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} n'est pas une adresse valide (attendu : https://...).`);
  }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol === 'https:' || (url.protocol === 'http:' && local)) return raw;
  throw new Error(`${name} : une adresse https:// est exigee (http:// seulement vers 127.0.0.1, localhost ou [::1], pour les essais).`);
}

/** Les quatre variables vont ensemble ; aucune = FCM non configure. Le contenu du fichier n'est jamais cite. */
export function fcmConfig(env: NodeJS.ProcessEnv = process.env): FcmConfig | null {
  const file = (env.PSIM_FCM_SERVICE_ACCOUNT_FILE ?? '').trim();
  const appId = (env.PSIM_FCM_APP_ID ?? '').trim();
  const apiKey = (env.PSIM_FCM_API_KEY ?? '').trim();
  const senderId = (env.PSIM_FCM_SENDER_ID ?? '').trim();
  if (!file && !appId && !apiKey && !senderId) return null;
  if (!file || !appId || !apiKey || !senderId) {
    throw new Error('PSIM_FCM_SERVICE_ACCOUNT_FILE, PSIM_FCM_APP_ID, PSIM_FCM_API_KEY et PSIM_FCM_SENDER_ID vont ensemble : renseigner les quatre, ou aucun.');
  }

  const invalid = (why: string) => new Error(`PSIM_FCM_SERVICE_ACCOUNT_FILE : ${why}. Attendu : le fichier JSON de la cle du compte de service Firebase.`);
  let text: string;
  try {
    text = readFileSync(resolve(import.meta.dirname, '..', file), 'utf8');
  } catch {
    throw invalid('fichier introuvable ou illisible');
  }
  let account: Record<string, unknown>;
  try {
    // Le message de JSON.parse recopie un extrait du fichier : on ne le propage pas.
    account = Object(JSON.parse(text.replace(/^\uFEFF/, ''))) as Record<string, unknown>;
  } catch {
    throw invalid('JSON invalide');
  }
  const field = (name: string): string => {
    const value = account[name];
    if (typeof value !== 'string' || !value.trim()) throw invalid(`champ ${name} absent`);
    return value;
  };
  const projectId = field('project_id');
  const clientEmail = field('client_email');
  const privateKey = field('private_key');
  const tokenUri = field('token_uri');
  // L'identifiant du projet entre dans l'adresse d'envoi : caracteres surs uniquement.
  if (!/^[A-Za-z0-9-]{1,64}$/.test(projectId)) throw invalid('champ project_id invalide');
  let rsa = false;
  try {
    rsa = createPrivateKey(privateKey).asymmetricKeyType === 'rsa';
  } catch {
    rsa = false;
  }
  if (!rsa) throw invalid('champ private_key : ce n\'est pas une cle privee RSA (PEM)');
  checkUrl('PSIM_FCM_SERVICE_ACCOUNT_FILE (token_uri)', tokenUri);
  const apiBase = checkUrl('PSIM_FCM_API', (env.PSIM_FCM_API ?? '').trim() || 'https://fcm.googleapis.com').replace(/\/+$/, '');
  return { apiBase, projectId, clientEmail, privateKey, tokenUri, appId, apiKey, senderId };
}

/** Code d'erreur renvoye par Google : repris seulement s'il a la forme d'un code (jamais de texte libre). */
const errorCode = (value: unknown): string => (typeof value === 'string' && /^[A-Za-z_]{1,40}$/.test(value) ? ` ${value}` : '');

async function post(url: string, headers: Record<string, string>, body: string, service: string): Promise<{ status: number; ok: boolean; json: any }> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
  } catch {
    // Le message d'origine de fetch peut citer l'adresse ou un en-tete (donc le jeton) : on ne le propage pas.
    throw new FcmError(`${service} injoignable`);
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json };
}

export function createFcm(cfg: FcmConfig, options: { now?: () => number } = {}): FcmClient {
  const now = options.now ?? Date.now;
  let cached: { token: string; refreshAt: number } | null = null;
  let pending: Promise<string> | null = null;

  async function fetchToken(): Promise<string> {
    const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const issuedAt = now();
    const iat = Math.floor(issuedAt / 1000);
    const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({ iss: cfg.clientEmail, scope: SCOPE, aud: cfg.tokenUri, iat, exp: iat + 3600 })}`;
    let assertion: string;
    try {
      assertion = `${body}.${createSign('RSA-SHA256').update(body).sign(cfg.privateKey).toString('base64url')}`;
    } catch {
      throw new FcmError('FCM : cle privee illisible (PSIM_FCM_SERVICE_ACCOUNT_FILE)');
    }
    const form = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion });
    const res = await post(cfg.tokenUri, { 'content-type': 'application/x-www-form-urlencoded' }, form.toString(), 'Authentification Google (FCM)');
    if (!res.ok) throw new FcmError(`Authentification Google (FCM) refusee : HTTP ${res.status}${errorCode(res.json?.error)}`);
    const token: unknown = res.json?.access_token;
    if (typeof token !== 'string' || !token) throw new FcmError('Authentification Google (FCM) : reponse sans jeton');
    const lifetimeS = Number(res.json.expires_in) || 3600;
    cached = { token, refreshAt: issuedAt + (lifetimeS - 60) * 1000 };
    return token;
  }

  /** Jeton OAuth garde en memoire ; les envois simultanes attendent le meme renouvellement. */
  async function accessToken(): Promise<string> {
    if (cached && now() < cached.refreshAt) return cached.token;
    pending ??= fetchToken().finally(() => { pending = null; });
    return pending;
  }

  return {
    publicConfig: { projectId: cfg.projectId, appId: cfg.appId, apiKey: cfg.apiKey, senderId: cfg.senderId },
    async send(pushToken, data) {
      const url = `${cfg.apiBase}/v1/projects/${cfg.projectId}/messages:send`;
      // Message « data » seul : c'est l'application qui decide quoi afficher et quand sonner.
      const body = JSON.stringify({ message: { token: pushToken, data, android: { priority: 'HIGH', ttl: '3600s' } } });
      const attempt = async () => {
        const token = await accessToken();
        const res = await post(url, { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body, 'FCM');
        return { res, token };
      };
      let { res, token } = await attempt();
      if (res.status === 401) {
        // Jeton OAuth revoque ou perime : on l'oublie (sauf s'il vient d'etre remplace) et on reessaie UNE fois.
        if (cached?.token === token) cached = null;
        ({ res } = await attempt());
      }
      if (res.ok) return;
      const error = res.json?.error;
      const details: unknown = error?.details;
      // Seul le code UNREGISTERED designe un jeton perime : un 404 NOT_FOUND seul (mauvais project_id...) ne doit rien effacer.
      const unregistered = res.status === 404 && Array.isArray(details) && details.some((d) => d?.errorCode === 'UNREGISTERED');
      if (unregistered) throw new FcmError('FCM : appareil plus enregistre (jeton push perime)', true);
      throw new FcmError(`FCM : envoi refuse, HTTP ${res.status}${errorCode(error?.status)}`);
    },
  };
}
