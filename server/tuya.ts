/**
 * Detecteurs de fumee WiFi Tuya / Smart Life : l'etat de l'appareil, lu dans le cloud Tuya, devient l'etat d'un detecteur
 * INCENDIE du PSIM.
 *
 * Autres capteurs Tuya (contact de porte, mouvement, fuite d'eau, temperature, gaz, CO, SOS) : meme service, meme supervision ;
 * la table de correspondance « code de fonction Tuya -> evenement PSIM » est dans tuyasensors.ts (types a qualifier, docs/TUYA.md).
 *
 * Principe : un compte developpeur Tuya (Access ID + Access Secret, dans le .env) lie au compte Smart Life qui a appaire les
 * detecteurs. Le PSIM interroge l'API cloud Tuya a intervalle regulier (UNE requete groupee pour tous les detecteurs) et envoie
 * au moteur l'etat lu. Un detecteur WiFi sur pile dort presque toujours : il ne repond pas sur le reseau local, seul le cloud
 * connait son etat.
 *
 * Surete :
 *  - la sirene du detecteur sonne seule, sur place, que le PSIM l'entende ou non ; le PSIM ajoute l'incident et la notification ;
 *  - chaque lecture reussie vaut signe de vie : si le cloud ou Internet ne repond plus, les detecteurs passent « hors ligne »
 *    au bout de TUYA_SUPERVISION_S et la notification « detecteur muet » part (jamais un « Normal » fige) ;
 *  - un appareil connu du cloud mais declare « hors ligne » par Tuya (pile morte, WiFi coupe) n'envoie rien : meme effet ;
 *  - une alarme lue est renvoyee a chaque lecture tant qu'elle dure, et reste prioritaire meme si l'appareil est hors ligne ;
 *  - un appareil qui ne publie aucune donnee de fumee connue passe en « defaut » (jamais un « Normal » trompeur) ;
 *  - le secret Tuya n'apparait jamais dans un message, un journal ou une reponse ; aucune redirection n'est suivie.
 */
import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Engine } from './engine.ts';
import { PsimError } from './errors.ts';
import { seal, unseal } from './secrets.ts';
import { TUYA_REGIONS, TUYA_REGION_LABELS } from './tuyaregions.ts';
import { needsScales, readSensor, resolveSensorType, scalesFromSpecifications, SENSOR_SPECS, SENSOR_TYPES, sensorCatalog, TUYA_PSIM_CATEGORIES } from './tuyasensors.ts';
import type { SensorReading, SensorType } from './tuyasensors.ts';
import type { DeviceCategory } from './types.ts';

/** Supervision posee sur un detecteur Tuya : plus longue que 2 lectures (cadence maximale 120 s), sinon « hors ligne » en boucle. */
export const TUYA_SUPERVISION_S = 300;

const REQUEST_TIMEOUT_MS = 10_000;
const BATCH = 20; // l'API accepte 20 appareils par requete groupee
const TOKEN_MARGIN_MS = 120_000;
const LOW_BATTERY_PERCENT = 15;
export const TUYA_ID = /^[A-Za-z0-9]{8,64}$/;

/** Codes de donnees « fumee » des detecteurs Tuya (selon le modele) ; la valeur « alarm » (ou vrai) signale de la fumee. */
const SMOKE_CODES = ['smoke_sensor_status', 'smoke_sensor_state', 'smoke_alarm'];

export interface TuyaStatusItem {
  code: string;
  value: unknown;
}

export interface TuyaDevice {
  id: string;
  name?: string;
  online?: boolean;
  /** Categorie de produit Tuya (`ywbj` fumee, `mcs` contact, `pir`, `sj` eau, `wsdcg` temperature, `rqbj` gaz, `cobj` CO, `sos`). */
  category?: string;
  status?: TuyaStatusItem[];
}

export type TuyaReading =
  | { kind: 'alarm' | 'normal' | 'fault'; reason: string }
  | { kind: 'silent'; reason: string }; // appareil hors ligne et sans alarme : on n'envoie rien

/** Etat PSIM d'un appareil Tuya (fonction pure, testee a part). */
export function readDevice(device: TuyaDevice): TuyaReading {
  const status = Array.isArray(device.status) ? device.status : [];
  const smoke = status.find((s) => s && typeof s.code === 'string' && SMOKE_CODES.includes(s.code));
  const alarming = (v: unknown) => v === 'alarm' || v === true || v === 1 || v === '1';
  if (smoke && alarming(smoke.value)) return { kind: 'alarm', reason: 'fumee detectee' };
  if (device.online === false) return { kind: 'silent', reason: "l'appareil est hors ligne pour Tuya (pile, WiFi)" };
  if (!smoke) {
    const codes = status.map((s) => s?.code).filter(Boolean).join(', ') || 'aucune';
    return { kind: 'fault', reason: `aucune donnee de fumee reconnue (${SMOKE_CODES.join(', ')}) ; donnees recues : ${codes}` };
  }
  const battery = status.find((s) => s?.code === 'battery_state')?.value;
  const percent = status.find((s) => s?.code === 'battery_percentage')?.value;
  if (battery === 'low' || (typeof percent === 'number' && percent <= LOW_BATTERY_PERCENT)) return { kind: 'fault', reason: 'pile faible' };
  return { kind: 'normal', reason: 'aucune fumee' };
}

/**
 * Lecture d'un appareil Tuya quel que soit son type (fumee, contact, mouvement, eau, temperature, gaz, CO, SOS) : choisit le
 * type (interface, categorie Tuya, codes presents), puis lit l'appareil. La fumee garde la lecture d'origine (readDevice).
 * Fonction pure, testee a part ; la table de correspondance est dans tuyasensors.ts.
 */
export function readAny(device: TuyaDevice, opts: { requested: SensorType | null; psimCategory: DeviceCategory | null; settings?: { warnAt: number | null; alarmAt: number | null; direction: 'above' | 'below' }; scales?: Record<string, number> }): SensorReading & { sensor: SensorType | null } {
  const choice = resolveSensorType(device, opts.requested, opts.psimCategory);
  if ('error' in choice) return { kind: 'fault', reason: choice.error, payloads: [{ state: 'fault' }], sensor: null };
  if (choice.type === 'smoke') {
    const r = readDevice(device);
    return { kind: r.kind, reason: r.reason, payloads: r.kind === 'silent' ? [] : [{ state: r.kind }], sensor: 'smoke' };
  }
  return { ...readSensor(device, choice.type, { psimCategory: opts.psimCategory, settings: opts.settings, scales: opts.scales }), sensor: choice.type };
}

/** Pile telle que le detecteur la publie : pourcentage et/ou etat (« low », « normal », « high »...). Selon le modele, l'un ou l'autre manque. */
export interface TuyaBattery {
  percent: number | null;
  state: string | null;
}

/** Niveau de pile d'un appareil, ou `null` si le modele n'en publie aucun. Jamais une valeur inventee. */
export function batteryOf(device: TuyaDevice): TuyaBattery | null {
  const status = Array.isArray(device.status) ? device.status : [];
  const percent = status.find((s) => s?.code === 'battery_percentage')?.value;
  const state = status.find((s) => s?.code === 'battery_state')?.value;
  const out: TuyaBattery = {
    percent: typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100 ? Math.round(percent) : null,
    state: typeof state === 'string' && state ? state.slice(0, 20) : null,
  };
  return out.percent === null && out.state === null ? null : out;
}

// ---------------------------------------------------------------- client de l'API cloud

export class TuyaError extends Error {
  code: number | null;
  constructor(message: string, code: number | null = null) {
    super(message);
    this.code = code;
  }
}

const FRIENDLY: Record<number, string> = {
  1004: "signature refusee : Access ID ou Access Secret incorrect (ou region du centre de donnees differente)",
  2009: "Access ID inconnu de Tuya : verifier l'Access ID (onglet « Overview » du projet) et la region du centre de donnees",
  1106: 'permission refusee : lier le compte Smart Life au projet Tuya et souscrire aux services API du projet',
  28841002: "service API non souscrit au projet Tuya (onglet « Service API » du projet)",
  28841105: "le compte du projet n'a pas acces a cette region : verifier la region du centre de donnees",
  2406: "l'abonnement d'essai du projet Tuya est expire : le renouveler dans la console Tuya",
};

export interface TuyaClientDeps {
  accessId: string;
  accessSecret: string;
  baseUrl: string;
  fetch?: typeof fetch;
  now?: () => number;
}

/** Signature des requetes Tuya (HMAC-SHA256, algorithme « nonce + en-tetes signes »). */
export function sign(accessId: string, secret: string, token: string, t: string, nonce: string, method: string, pathAndQuery: string, body = ''): string {
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const stringToSign = `${method}\n${bodyHash}\n\n${pathAndQuery}`;
  return createHmac('sha256', secret).update(`${accessId}${token}${t}${nonce}${stringToSign}`).digest('hex').toUpperCase();
}

export function createTuyaClient(deps: TuyaClientDeps) {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  let token: { value: string; expires: number } | null = null;

  async function call(method: 'GET', path: string, query: Record<string, string>, withToken: boolean): Promise<unknown> {
    const qs = Object.keys(query)
      .sort()
      .map((k) => `${k}=${query[k]}`)
      .join('&');
    const pathAndQuery = qs ? `${path}?${qs}` : path;
    const t = String(now());
    const nonce = randomUUID();
    const tok = withToken ? await accessToken() : '';
    const headers: Record<string, string> = {
      client_id: deps.accessId,
      t,
      nonce,
      sign: sign(deps.accessId, deps.accessSecret, tok, t, nonce, method, pathAndQuery),
      sign_method: 'HMAC-SHA256',
    };
    if (withToken) headers.access_token = tok;
    let res: Response;
    try {
      res = await doFetch(`${deps.baseUrl}${pathAndQuery}`, { method, headers, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (err) {
      const e = err as Error;
      throw new TuyaError(e.name === 'TimeoutError' ? 'le cloud Tuya ne repond pas (delai depasse)' : `cloud Tuya injoignable (${e.message})`);
    }
    let body: { success?: boolean; result?: unknown; code?: number; msg?: string };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new TuyaError(`reponse illisible du cloud Tuya (HTTP ${res.status})`);
    }
    if (body.success !== true) {
      const code = typeof body.code === 'number' ? body.code : null;
      // Jeton refuse : on le jette, la prochaine requete en demande un neuf.
      if (code === 1010 || code === 1011) token = null;
      throw new TuyaError(code !== null && FRIENDLY[code] ? FRIENDLY[code] : `${String(body.msg ?? 'erreur Tuya').slice(0, 200)} (code ${code ?? res.status})`, code);
    }
    return body.result;
  }

  async function accessToken(): Promise<string> {
    if (token && token.expires - TOKEN_MARGIN_MS > now()) return token.value;
    token = null;
    const result = (await call('GET', '/v1.0/token', { grant_type: '1' }, false)) as { access_token?: unknown; expire_time?: unknown } | null;
    if (!result || typeof result.access_token !== 'string' || !result.access_token) throw new TuyaError('reponse de jeton inattendue du cloud Tuya');
    const seconds = typeof result.expire_time === 'number' && result.expire_time > 0 ? result.expire_time : 7200;
    token = { value: result.access_token, expires: now() + seconds * 1000 };
    return token.value;
  }

  async function listDevices(ids: string[]): Promise<TuyaDevice[]> {
    const result = (await call('GET', '/v1.0/devices', { device_ids: ids.join(',') }, true)) as { devices?: unknown; list?: unknown } | unknown[] | null;
    const list = Array.isArray(result) ? result : Array.isArray(result?.devices) ? result.devices : Array.isArray(result?.list) ? result.list : [];
    return (list as TuyaDevice[]).filter((d) => d && typeof d.id === 'string');
  }

  /**
   * Un groupe de lecture. Tuya refuse tout le groupe (« permission deny », 1106) des qu'un seul identifiant n'appartient plus
   * au compte lie (appareil retire ou reappaire de Smart Life) : on relit alors un par un, pour qu'un appareil disparu ne
   * prive pas les autres de surveillance. Si aucun n'est lisible, c'est un vrai refus de permission : on le signale tel quel.
   */
  async function chunkDevices(ids: string[]): Promise<TuyaDevice[]> {
    try {
      return await listDevices(ids);
    } catch (err) {
      if (!(err instanceof TuyaError) || err.code !== 1106 || ids.length < 2) throw err;
      const out: TuyaDevice[] = [];
      for (const id of ids) {
        try {
          out.push(...(await listDevices([id])));
        } catch (e) {
          if (!(e instanceof TuyaError) || e.code !== 1106) throw e;
        }
      }
      if (out.length === 0) throw err;
      return out;
    }
  }

  /** Etat de plusieurs appareils (par groupes de 20). Un appareil inconnu du compte est simplement absent du resultat. */
  async function devices(ids: string[]): Promise<TuyaDevice[]> {
    const out: TuyaDevice[] = [];
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      if (chunk.some((id) => !TUYA_ID.test(id))) throw new TuyaError('identifiant Tuya invalide');
      for (const d of await chunkDevices(chunk)) out.push(d);
    }
    return out;
  }

  /** Echelles (decimales) des codes de mesure d'un appareil, lues dans ses specifications (une fois par appareil, voir createTuya). */
  async function specifications(id: string): Promise<Record<string, number>> {
    if (!TUYA_ID.test(id)) throw new TuyaError('identifiant Tuya invalide');
    return scalesFromSpecifications(await call('GET', `/v1.0/devices/${id}/specifications`, {}, true));
  }

  /**
   * Tous les appareils des comptes Smart Life lies au projet (par pages de 50, 10 pages au plus). C'est la liste que montre
   * l'onglet « Devices » de la console Tuya : on y retrouve le Device ID sans quitter le PSIM.
   */
  async function discover(): Promise<TuyaListed[]> {
    const out: TuyaListed[] = [];
    let lastRowKey = '';
    for (let page = 0; page < 10; page++) {
      const query: Record<string, string> = { size: '50' };
      if (lastRowKey) query.last_row_key = lastRowKey;
      const result = (await call('GET', '/v1.0/iot-01/associated-users/devices', query, true)) as { devices?: unknown; has_more?: unknown; last_row_key?: unknown } | null;
      const list = Array.isArray(result?.devices) ? (result.devices as Record<string, unknown>[]) : [];
      for (const d of list) {
        if (!d || typeof d.id !== 'string' || !TUYA_ID.test(d.id)) continue;
        out.push({
          id: d.id,
          name: typeof d.name === 'string' ? d.name.slice(0, 80) : '',
          category: typeof d.category === 'string' ? d.category.slice(0, 20) : null,
          productName: typeof d.product_name === 'string' ? d.product_name.slice(0, 80) : null,
          online: typeof d.online === 'boolean' ? d.online : null,
        });
      }
      const next = typeof result?.last_row_key === 'string' ? result.last_row_key : '';
      if (result?.has_more !== true || !next || !/^[A-Za-z0-9_.=-]{1,200}$/.test(next)) break;
      lastRowKey = next;
    }
    return out;
  }

  /** Obtient un jeton : prouve que l'Access ID, le secret et la region sont bons (aucun appareil n'est lu). */
  async function checkToken(): Promise<void> {
    await accessToken();
  }

  return { devices, specifications, discover, checkToken };
}

/** Un appareil vu dans les comptes Smart Life lies au projet Tuya. */
export interface TuyaListed {
  id: string;
  name: string;
  category: string | null;
  productName: string | null;
  online: boolean | null;
}

export type TuyaClient = ReturnType<typeof createTuyaClient>;

// ---------------------------------------------------------------- service

interface Row {
  device_id: string;
  tuya_id: string;
  sensor_type: string | null;
  category: DeviceCategory;
}

interface Link {
  state: 'connecting' | 'connected' | 'error';
  since: number;
  error: string | null;
  lastPoll: number | null;
  online: boolean | null;
  kind: string | null;
  reason: string | null;
  sensor: string | null;
  /** Derniere pile lue (conservee si une lecture echoue : mieux vaut un niveau date que rien). */
  battery: TuyaBattery | null;
}

export interface TuyaSourceView {
  configured: boolean;
  tuyaId: string | null;
  /** Type de capteur choisi (`null` = automatique, d'apres la categorie du produit Tuya). */
  sensorType: string | null;
  /** Modeles pris en charge, pour l'interface. */
  catalog: ReturnType<typeof sensorCatalog>;
  connection: { state: Link['state']; since: number; error: string | null; lastPoll: number | null; online: boolean | null; reading: string | null; reason: string | null; sensor: string | null; battery: TuyaBattery | null } | null;
}

export interface TuyaDeps {
  db: DatabaseSync;
  engine: Pick<Engine, 'handleDetectorMessage' | 'audit' | 'getDevice'>;
  /** Compte du fichier .env. Absent : pas de compte (sauf celui saisi dans l'interface, voir `secretKey`). */
  account: { accessId: string; accessSecret: string; baseUrl: string; region?: string } | null;
  /** Cle de chiffrement des secrets (server/secrets.ts) : sans elle, le compte ne peut pas etre enregistre depuis l'interface. */
  secretKey?: Buffer;
  /** Pour les tests : remplace le reseau pour le client construit ici. */
  fetch?: typeof fetch;
  pollS: number;
  now?: () => number;
  log?: (message: string) => void;
  /** Pour les tests : client deja construit (sinon le vrai reseau). */
  client?: TuyaClient;
}

export function createTuya(deps: TuyaDeps) {
  const { db, engine } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((m: string) => console.log(`[tuya] ${m}`));
  // Compte Tuya actif : celui de l'interface (table tuya_account) l'emporte sur celui du .env.
  type Account = { accessId: string; accessSecret: string; baseUrl: string };
  let client: TuyaClient | null = null;
  let current: Account | null = null;
  let accountSource: 'ui' | 'env' | null = null;
  let storedUnreadable = false;
  const regionOf = (baseUrl: string): string | null => Object.keys(TUYA_REGIONS).find((k) => TUYA_REGIONS[k] === baseUrl) ?? null;
  function storedAccount(): Account | null {
    storedUnreadable = false;
    const row = db.prepare('SELECT access_id, secret, region FROM tuya_account WHERE id = 1').get() as { access_id: string; secret: string; region: string } | undefined;
    if (!row) return null;
    const baseUrl = TUYA_REGIONS[row.region];
    if (deps.secretKey && baseUrl) {
      try {
        return { accessId: row.access_id, accessSecret: unseal(deps.secretKey, row.secret), baseUrl };
      } catch {
        // cle de chiffrement perdue ou changee : traite plus bas comme « illisible »
      }
    }
    storedUnreadable = true;
    return null;
  }
  function useAccount(): void {
    const stored = storedAccount();
    current = stored ?? deps.account ?? null;
    accountSource = stored ? 'ui' : current ? 'env' : null;
    client = stored ? createTuyaClient({ ...stored, fetch: deps.fetch }) : (deps.client ?? (current ? createTuyaClient({ ...current, fetch: deps.fetch }) : null));
  }
  useAccount();
  const links = new Map<string, Link>();
  let polling = false;
  let stopped = false;

  const rows = (): Row[] =>
    db
      .prepare(`SELECT s.device_id, s.tuya_id, s.sensor_type, d.category FROM tuya_source s JOIN device d ON d.id = s.device_id WHERE d.kind = 'detector' AND d.category IN (${TUYA_PSIM_CATEGORIES.map((c) => `'${c}'`).join(', ')})`)
      .all() as unknown as Row[];

  function setLink(id: string, patch: Partial<Link>): void {
    const link = links.get(id) ?? { state: 'connecting', since: now(), error: null, lastPoll: null, online: null, kind: null, reason: null, sensor: null, battery: null };
    if (patch.state && patch.state !== link.state) link.since = now();
    Object.assign(link, patch);
    links.set(id, link);
  }

  function fail(ids: string[], message: string): void {
    for (const id of ids) {
      if (links.get(id)?.error !== message) log(`${id} : ${message}`);
      setLink(id, { state: 'error', error: message });
    }
  }

  const sensorTypeOf = (value: string | null): SensorType | null => (value && (SENSOR_TYPES as readonly string[]).includes(value) ? (value as SensorType) : null);

  // Echelles des mesures par appareil : succes garde 24 h, echec 5 min (on ne rappelle pas le cloud a chaque lecture).
  const scaleCache = new Map<string, { at: number; scales: Record<string, number> | null }>();
  async function scalesOf(tuyaId: string): Promise<Record<string, number> | null> {
    const hit = scaleCache.get(tuyaId);
    if (hit && now() - hit.at < (hit.scales ? 86_400_000 : 300_000)) return hit.scales;
    let scales: Record<string, number> | null = null;
    try {
      scales = (await client?.specifications(tuyaId)) ?? null;
    } catch {
      scales = null;
    }
    scaleCache.set(tuyaId, { at: now(), scales });
    return scales;
  }

  /** Une lecture de tous les detecteurs Tuya, en une requete groupee. Ne leve jamais d'exception. */
  async function poll(): Promise<void> {
    if (stopped || polling) return;
    const list = rows();
    if (list.length === 0) return;
    const ids = list.map((r) => r.device_id);
    if (!client) return fail(ids, "compte Tuya non configure (panneau « Capteurs Tuya / Smart Life » de Equipements et plan, ou PSIM_TUYA_ACCESS_ID et PSIM_TUYA_ACCESS_SECRET dans le .env)");
    polling = true;
    try {
      const found = new Map((await client.devices(list.map((r) => r.tuya_id))).map((d) => [d.id, d]));
      if (stopped) return;
      // Echelles des mesures (temperature) : lues une fois par appareil dans ses specifications, jamais devinees.
      const scales = new Map<string, Record<string, number> | null>();
      for (const row of list) {
        const device = found.get(row.tuya_id);
        if (!device) continue;
        const choice = resolveSensorType(device, sensorTypeOf(row.sensor_type), row.category);
        if ('type' in choice && needsScales(choice.type)) scales.set(row.tuya_id, await scalesOf(row.tuya_id));
      }
      if (stopped) return;
      for (const row of list) {
        const device = found.get(row.tuya_id);
        if (!device) {
          fail([row.device_id], "appareil introuvable dans le compte Tuya (verifier son identifiant, et que le compte Smart Life est lie au projet Tuya)");
          continue;
        }
        const settings = engine.getDevice(row.device_id) ?? undefined;
        const reading = readAny(device, { requested: sensorTypeOf(row.sensor_type), psimCategory: row.category, settings, scales: scales.get(row.tuya_id) ?? undefined });
        setLink(row.device_id, { state: 'connected', error: null, lastPoll: now(), online: device.online ?? null, kind: reading.kind, reason: reading.reason, sensor: reading.sensor, battery: batteryOf(device) });
        if (reading.kind === 'silent') continue; // aucun signe de vie : la supervision fera son travail
        for (const payload of reading.payloads) engine.handleDetectorMessage(row.device_id, payload);
      }
    } catch (err) {
      fail(ids, err instanceof TuyaError ? err.message : `erreur inattendue (${(err as Error).message})`);
    } finally {
      polling = false;
    }
  }

  const timer = setInterval(() => void poll(), Math.max(10, deps.pollS) * 1000);
  timer.unref?.();

  /** Relit la configuration (apres un changement de source) : oublie les detecteurs retires, lit tout de suite. */
  function reload(): void {
    if (stopped) return;
    const wanted = new Set(rows().map((r) => r.device_id));
    for (const id of links.keys()) if (!wanted.has(id)) links.delete(id);
    // Lecture immediate seulement pour un detecteur nouveau : un simple deplacement sur le plan ne consomme aucun appel du cloud.
    let added = false;
    for (const id of wanted) {
      if (links.has(id)) continue;
      setLink(id, {});
      added = true;
    }
    if (added) void poll();
  }

  function view(detectorId: string): TuyaSourceView {
    const row = db.prepare('SELECT tuya_id, sensor_type FROM tuya_source WHERE device_id = ?').get(detectorId) as { tuya_id: string; sensor_type: string | null } | undefined;
    const configured = client !== null;
    const catalog = sensorCatalog();
    if (!row) return { configured, tuyaId: null, sensorType: null, catalog, connection: null };
    const link = links.get(detectorId);
    const connection: NonNullable<TuyaSourceView['connection']> = link
      ? { state: link.state, since: link.since, error: link.error, lastPoll: link.lastPoll, online: link.online, reading: link.kind, reason: link.reason, sensor: link.sensor, battery: link.battery }
      : { state: 'error', since: now(), error: 'lecture non demarree', lastPoll: null, online: null, reading: null, reason: null, sensor: null, battery: null };
    return { configured, tuyaId: row.tuya_id, sensorType: sensorTypeOf(row.sensor_type), catalog, connection };
  }

  function needClient(): TuyaClient {
    if (!client) throw new PsimError(400, "Le compte Tuya n'est pas configure : le renseigner dans le panneau « Capteurs Tuya / Smart Life » de Equipements et plan, ou PSIM_TUYA_ACCESS_ID et PSIM_TUYA_ACCESS_SECRET dans le fichier .env (voir docs/TUYA.md)");
    return client;
  }

  function cleanId(value: unknown): string {
    const id = typeof value === 'string' ? value.trim() : '';
    if (!TUYA_ID.test(id)) throw new PsimError(400, "Identifiant d'appareil Tuya invalide (lettres et chiffres, tel qu'affiche dans la console Tuya)");
    return id;
  }

  function setSource(actor: string, detectorId: string, input: Record<string, unknown>): TuyaSourceView {
    const detector = engine.getDevice(detectorId);
    if (!detector || detector.kind !== 'detector') throw new PsimError(404, 'Detecteur introuvable');
    if (!TUYA_PSIM_CATEGORIES.includes(detector.category)) throw new PsimError(400, 'Un capteur Tuya alimente un detecteur incendie, intrusion, acces, environnement ou personnes : changer d\'abord sa categorie');
    // Une seule source par detecteur : un enregistreur Dahua (intrusion) ou une supervision reseau (environnement) imposent
    // leurs propres regles de supervision (la supervision reseau desactive le delai « aucun message », Tuya l'exige).
    if (db.prepare('SELECT 1 AS x FROM detector_source WHERE device_id = ?').get(detectorId)) {
      throw new PsimError(409, "Ce detecteur lit deja la detection d'un enregistreur Dahua : retirer d'abord cette source");
    }
    if (db.prepare('SELECT 1 AS x FROM network_target WHERE device_id = ?').get(detectorId)) {
      throw new PsimError(409, "Cet equipement est supervise par le reseau : retirer d'abord sa supervision reseau");
    }
    needClient();
    const tuyaId = cleanId(input.deviceId);
    // Type de capteur : absent ou « auto » = d'apres la categorie du produit Tuya.
    const rawType = input.sensorType;
    const sensorType = rawType === undefined || rawType === null || rawType === '' || rawType === 'auto' ? null : sensorTypeOf(String(rawType));
    if (rawType !== undefined && rawType !== null && rawType !== '' && rawType !== 'auto' && sensorType === null) throw new PsimError(400, `Type de capteur inconnu (${SENSOR_TYPES.join(', ')} ou auto)`);
    if (sensorType && !SENSOR_SPECS[sensorType].psimCategories.includes(detector.category)) {
      throw new PsimError(400, `« ${SENSOR_SPECS[sensorType].label} » ne s'associe pas a un detecteur de cette categorie : changer d'abord la categorie du detecteur`);
    }
    const taken = db.prepare('SELECT device_id FROM tuya_source WHERE tuya_id = ? AND device_id <> ?').get(tuyaId, detectorId) as { device_id: string } | undefined;
    if (taken) throw new PsimError(409, `Cet appareil Tuya alimente deja le detecteur ${taken.device_id}`);
    db.prepare('INSERT INTO tuya_source (device_id, tuya_id, sensor_type) VALUES (?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET tuya_id = excluded.tuya_id, sensor_type = excluded.sensor_type').run(detectorId, tuyaId, sensorType);
    scaleCache.delete(tuyaId);
    // Supervision obligatoire : sans elle, un cloud muet laisserait le detecteur « Normal » indefiniment.
    let supervision = '';
    if (!detector.heartbeatS || detector.heartbeatS < TUYA_SUPERVISION_S) {
      db.prepare('UPDATE device SET heartbeat_s = ? WHERE id = ?').run(TUYA_SUPERVISION_S, detectorId);
      supervision = ` ; supervision ${TUYA_SUPERVISION_S} s`;
    }
    engine.audit(actor, 'tuya_source_updated', { deviceId: detectorId, details: `appareil Tuya ${tuyaId}${supervision}${sensorType ? ` ; type ${sensorType}` : ''}` });
    links.delete(detectorId);
    reload();
    return view(detectorId);
  }

  function removeSource(actor: string, detectorId: string): void {
    const res = db.prepare('DELETE FROM tuya_source WHERE device_id = ?').run(detectorId);
    if (Number(res.changes) === 0) throw new PsimError(404, 'Aucune source Tuya pour ce detecteur');
    engine.audit(actor, 'tuya_source_removed', { deviceId: detectorId });
    links.delete(detectorId);
  }

  /** Essai : lit l'appareil une fois et montre ce que le cloud en dit (jamais d'incident, rien n'est envoye au moteur). */
  async function test(tuyaIdRaw: unknown, sensorTypeRaw?: unknown, detectorIdRaw?: unknown): Promise<{ ok: boolean; message: string; name: string | null; online: boolean | null; reading: string | null; sensor: string | null; battery: TuyaBattery | null; data: { code: string; value: string }[] }> {
    const c = needClient();
    const tuyaId = cleanId(tuyaIdRaw);
    let device: TuyaDevice | undefined;
    try {
      device = (await c.devices([tuyaId])).find((d) => d.id === tuyaId);
    } catch (err) {
      return { ok: false, message: err instanceof TuyaError ? err.message : (err as Error).message, name: null, online: null, reading: null, sensor: null, battery: null, data: [] };
    }
    if (!device) {
      return { ok: false, message: "Compte Tuya joint, mais cet appareil n'y est pas : verifier l'identifiant et que le compte Smart Life est lie au projet Tuya (onglet « Appareils » du projet)", name: null, online: null, reading: null, sensor: null, battery: null, data: [] };
    }
    // Type choisi dans l'interface (ou automatique) ; avec le detecteur concerne, on verifie aussi sa categorie et on applique ses seuils.
    const requested = sensorTypeOf(typeof sensorTypeRaw === 'string' ? sensorTypeRaw : null);
    const detector = typeof detectorIdRaw === 'string' ? engine.getDevice(detectorIdRaw) : null;
    const psimCategory = detector?.kind === 'detector' ? detector.category : null;
    const choice = resolveSensorType(device, requested, psimCategory);
    const scales = 'type' in choice && needsScales(choice.type) ? ((await scalesOf(tuyaId)) ?? undefined) : undefined;
    const reading = readAny(device, { requested, psimCategory, settings: detector ?? undefined, scales });
    const data = (device.status ?? []).slice(0, 40).map((s) => ({ code: String(s.code).slice(0, 60), value: String(JSON.stringify(s.value) ?? '').slice(0, 60) }));
    const online = device.online ?? null;
    const ok = reading.kind === 'normal' || reading.kind === 'alarm' || reading.kind === 'prealarm' || (reading.kind === 'fault' && reading.reason === 'pile faible');
    const label = reading.sensor ? SENSOR_SPECS[reading.sensor].label : 'capteur';
    const text =
      reading.kind === 'alarm' || reading.kind === 'prealarm'
        ? reading.sensor === 'smoke'
          ? 'FUMEE signalee par le detecteur en ce moment'
          : `${label} : ${reading.reason} en ce moment`
        : reading.kind === 'silent'
          ? `l'appareil est connu mais ${reading.reason}`
          : reading.kind === 'fault'
            ? reading.reason
            : reading.sensor === 'smoke'
              ? 'connecte ; aucune fumee, appareil en ligne'
              : `connecte ; ${label} : ${reading.reason}, appareil en ligne`;
    return { ok, message: `${ok ? 'Appareil lu' : 'Appareil lu, mais'} : ${text}`, name: device.name ? String(device.name).slice(0, 80) : null, online, reading: reading.kind, sensor: reading.sensor, battery: batteryOf(device), data };
  }

  // ---- compte Tuya (panneau « Capteurs Tuya / Smart Life ») ----------------------------------------

  const ACCESS_ID_RE = /^[A-Za-z0-9]{10,40}$/;
  const SECRET_RE = /^[A-Za-z0-9]{16,64}$/;
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

  /** Le compte a utiliser pour un enregistrement ou un essai : champs saisis, le secret laisse vide gardant celui deja connu pour le meme Access ID. */
  function resolveAccount(input: Record<string, unknown>): { accessId: string; accessSecret: string; region: string } {
    const known = storedAccount() ?? current;
    const accessId = text(input.accessId) || known?.accessId || '';
    const region = (text(input.region) || (known ? regionOf(known.baseUrl) : null) || 'eu').toLowerCase();
    if (!ACCESS_ID_RE.test(accessId)) throw new PsimError(400, "Access ID invalide (lettres et chiffres, tel qu'affiche dans l'onglet « Overview » du projet Tuya)");
    if (!TUYA_REGIONS[region]) throw new PsimError(400, `Region inconnue (${Object.keys(TUYA_REGIONS).join(', ')})`);
    let accessSecret = text(input.accessSecret);
    if (!accessSecret) {
      if (!known || known.accessId !== accessId) throw new PsimError(400, "Saisissez l'Access Secret du projet Tuya");
      accessSecret = known.accessSecret;
    } else if (!SECRET_RE.test(accessSecret)) {
      throw new PsimError(400, "Access Secret invalide (lettres et chiffres, tel qu'affiche dans l'onglet « Overview » du projet Tuya)");
    }
    return { accessId, accessSecret, region };
  }

  /** Etat du compte pour l'interface. Le secret n'en fait jamais partie. */
  function accountView() {
    return {
      source: accountSource,
      accessId: current?.accessId ?? null,
      region: current ? regionOf(current.baseUrl) : null,
      regions: Object.keys(TUYA_REGIONS).map((id) => ({ id, label: TUYA_REGION_LABELS[id] ?? id })),
      canStore: Boolean(deps.secretKey),
      unreadable: storedUnreadable,
      detectors: (db.prepare('SELECT COUNT(*) AS n FROM tuya_source').get() as { n: number }).n,
    };
  }

  function saveAccount(actor: string, input: Record<string, unknown>) {
    if (!deps.secretKey) throw new PsimError(400, 'Cle de chiffrement indisponible : le compte Tuya se regle dans le fichier .env');
    const a = resolveAccount(input);
    db.prepare('INSERT INTO tuya_account (id, access_id, secret, region, updated_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET access_id = excluded.access_id, secret = excluded.secret, region = excluded.region, updated_at = excluded.updated_at').run(a.accessId, seal(deps.secretKey, a.accessSecret), a.region, now());
    scaleCache.clear();
    useAccount();
    engine.audit(actor, 'tuya_account_updated', { details: `Access ID ${a.accessId} ; region ${a.region}` });
    void poll();
    return accountView();
  }

  function clearAccount(actor: string) {
    const res = db.prepare('DELETE FROM tuya_account WHERE id = 1').run();
    if (Number(res.changes) === 0) throw new PsimError(404, "Aucun compte Tuya enregistre dans l'interface");
    scaleCache.clear();
    useAccount();
    engine.audit(actor, 'tuya_account_removed', { details: accountSource === 'env' ? 'retour au compte du fichier .env' : 'plus de compte Tuya' });
    return accountView();
  }

  /** Essai de connexion avec les champs saisis (rien n'est enregistre) : jeton, puis liste des appareils. */
  async function testAccount(input: Record<string, unknown>): Promise<{ ok: boolean; message: string; deviceCount: number | null }> {
    const a = resolveAccount(input);
    const c = createTuyaClient({ accessId: a.accessId, accessSecret: a.accessSecret, baseUrl: TUYA_REGIONS[a.region]!, fetch: deps.fetch });
    try {
      await c.checkToken();
    } catch (err) {
      return { ok: false, message: err instanceof TuyaError ? err.message : (err as Error).message, deviceCount: null };
    }
    try {
      const n = (await c.discover()).length;
      return n > 0
        ? { ok: true, message: `Connexion reussie : ${n} appareil${n > 1 ? 's' : ''} trouve${n > 1 ? 's' : ''} dans les comptes Smart Life lies au projet.`, deviceCount: n }
        : { ok: true, message: "Connexion reussie, mais aucun appareil : lier le compte Smart Life au projet (console Tuya, onglet « Devices », « Link App Account »).", deviceCount: 0 };
    } catch (err) {
      return { ok: true, message: `Connexion reussie (cles valides), mais la liste des appareils n'a pas pu etre lue : ${err instanceof TuyaError ? err.message : (err as Error).message}`, deviceCount: null };
    }
  }

  /** Appareils Tuya des comptes Smart Life lies, avec le detecteur du PSIM qui les lit deja et la categorie PSIM proposee. */
  async function discover() {
    const c = needClient();
    let list: TuyaListed[];
    try {
      list = await c.discover();
    } catch (err) {
      throw new PsimError(502, err instanceof TuyaError ? err.message : (err as Error).message);
    }
    const linked = new Map((db.prepare('SELECT tuya_id, device_id FROM tuya_source').all() as { tuya_id: string; device_id: string }[]).map((r) => [r.tuya_id, r.device_id]));
    return {
      devices: list.map((d) => {
        const sensor = d.category ? (SENSOR_TYPES.find((t) => SENSOR_SPECS[t].tuyaCategories.includes(d.category as string)) ?? null) : null;
        return {
          ...d,
          sensor,
          sensorLabel: sensor ? SENSOR_SPECS[sensor].label : null,
          qualified: sensor ? SENSOR_SPECS[sensor].qualified : false,
          psimCategory: sensor ? SENSOR_SPECS[sensor].psimCategories[0]! : null,
          linkedTo: linked.get(d.id) ?? null,
        };
      }),
    };
  }

  function stop(): void {
    stopped = true;
    clearInterval(timer);
    links.clear();
  }

  return { reload, view, setSource, removeSource, test, poll, stop, accountView, saveAccount, clearAccount, testAccount, discover };
}

export type TuyaService = ReturnType<typeof createTuya>;
