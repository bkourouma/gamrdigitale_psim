/**
 * Controle de demarrage. En production (PSIM_ENV=production), le PSIM REFUSE de demarrer si un
 * point « erreur » est releve : mieux vaut un arret franc qu'un systeme de securite expose avec
 * des mots de passe de demonstration ou des identifiants qui circulent en clair.
 * Hors production, les memes constats sont affiches comme avertissements.
 */

import { relayPortalReady, relayUrlProblem } from './alertrelay.ts';
import { validateHeartbeatUrl } from './heartbeat.ts';
import { MIN_KEY_LENGTH, SITE_ID_PATTERN, validatePortalUrl } from './portal.ts';

export const DEV_PASSWORDS = ['admin-dev-only', 'operator-dev-only', 'psim-dev-only'];
export const MIN_PASSWORD_LENGTH = 12;
export const MIN_INGEST_TOKEN_LENGTH = 24;

export interface Finding {
  level: 'error' | 'warn';
  message: string;
  /** Bloquant meme hors production (une erreur ordinaire ne l'est qu'en production). */
  always?: boolean;
}

export interface PreflightInput {
  production: boolean;
  host: string;
  mqttHost: string;
  tlsEnabled: boolean;
  mqttTlsEnabled: boolean;
  trustProxy: boolean;
  cookieSecure: boolean;
  simEnabled: boolean;
  demoLogin: boolean;
  adminPassword: string;
  operatorPassword: string;
  mqttPassword: string;
  /** Nombre de canaux de notification configures, et ceux qui ont un destinataire de niveau 2. */
  notificationChannels: number;
  escalationConfigured: boolean;
  detectorTimeoutS: number;
  backupEveryH: number;
  /** Double authentification imposee : none, admin ou all. */
  requireTotp: 'none' | 'admin' | 'all';
  /** Jeton de l'entree HTTP des equipements (vide = entree desactivee). */
  ingestToken?: string;
  /** Adresse du signal de supervision externe (vide = non configure). */
  heartbeatUrl?: string;
  /** Portail de suivi a distance : adresse, identifiant du site et cle de signature (tous vides = pas de portail). */
  portal?: { url: string; siteId: string; key: string; everyS?: number };
  /** Adresse du relais annoncee aux appareils d'alerte (PSIM_ALERT_RELAY_URL ; vide = deduite du portail). */
  alertRelayUrl?: string;
  /** Accord explicite pour un broker MQTT ouvert au reseau sans TLS. */
  mqttAllowPlaintext?: boolean;
  /** Serveur SMTP : hote et STARTTLS (pour avertir d'un relais externe en clair). */
  smtpHost?: string;
  smtpStarttls?: boolean;
  /** Adresses des services de messagerie (jeton en en-tete ou cle dans l'adresse) : https:// exige hors boucle locale. */
  serviceUrls?: { name: string; url: string }[];
  /** Canaux qui ont des destinataires mais pas de configuration (jeton, serveur) : ces destinataires ne recevraient rien. */
  orphanRecipients?: string[];
  /** Images envoyees par les equipements : taille maximale, quota global (octets, nombre), plafond par incident. */
  deviceImages?: { maxBytes: number; quotaBytes: number; quotaCount: number; maxPerIncident: number };
  /** Passerelles MQTT declarees, et supervision de leur liaison (voir gatewaylink.ts). */
  gateways?: number;
  gatewayTimeoutS?: number;
  /** Age maximal d'un message date (voir ingestmeta.ts). */
  ingestMaxAgeS?: number;
}

const isLoopback = (host: string) => ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);

export function preflight(c: PreflightInput): Finding[] {
  const out: Finding[] = [];
  const add = (level: Finding['level'], message: string, always = false) => out.push(always ? { level, message, always } : { level, message });
  // Ce qui est une erreur en production n'est qu'un avertissement ailleurs.
  const strict: Finding['level'] = c.production ? 'error' : 'warn';

  for (const [name, value] of [
    ['administrateur', c.adminPassword],
    ['operateur', c.operatorPassword],
    ['MQTT', c.mqttPassword],
  ] as const) {
    if (DEV_PASSWORDS.includes(value)) add(strict, `Mot de passe ${name} : valeur de demonstration publique (changez-la dans .env).`);
    else if (value.length < MIN_PASSWORD_LENGTH) add(strict, `Mot de passe ${name} trop court (${MIN_PASSWORD_LENGTH} caracteres minimum).`);
  }
  // Mots de passe de demonstration PUBLICS + ecoute sur le reseau = acces ouvert a n'importe qui, meme si on a oublie PSIM_ENV=production.
  const usesDevPassword = [c.adminPassword, c.operatorPassword, c.mqttPassword].some((p) => DEV_PASSWORDS.includes(p));
  if (!c.production && usesDevPassword && (!isLoopback(c.host) || !isLoopback(c.mqttHost))) {
    add('error', `Mots de passe de demonstration PUBLICS alors que le PSIM ecoute sur le reseau (${!isLoopback(c.host) ? `interface ${c.host}` : `MQTT ${c.mqttHost}`}) : demarrage refuse. Definissez de vrais mots de passe dans .env (ou PSIM_HOST=127.0.0.1).`, true);
  }
  if (c.trustProxy && !isLoopback(c.host)) {
    add('warn', "PSIM_TRUST_PROXY=1 alors que le PSIM ecoute sur le reseau : un client qui l'atteint DIRECTEMENT peut falsifier X-Forwarded-For et echapper aux limites de tentatives. Le proxy doit ECRASER cet en-tete, et seul le proxy doit pouvoir joindre le PSIM (PSIM_HOST=127.0.0.1 ou pare-feu).");
  }
  if (c.adminPassword === c.operatorPassword) add(strict, "Les mots de passe administrateur et operateur sont identiques.");

  if (c.ingestToken && c.ingestToken.length < MIN_INGEST_TOKEN_LENGTH) {
    add(strict, `Jeton d'entree des equipements (PSIM_INGEST_TOKEN) trop court (${MIN_INGEST_TOKEN_LENGTH} caracteres minimum) : generez-en un avec \`node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"\`.`);
  }
  if (c.heartbeatUrl) {
    const problem = validateHeartbeatUrl(c.heartbeatUrl);
    if (problem) add(strict, `PSIM_HEARTBEAT_URL ${problem} : la supervision externe ne fonctionnerait pas.`);
    else if (c.heartbeatUrl.startsWith('http:')) add(strict, "PSIM_HEARTBEAT_URL en http:// : l'adresse contient en general un jeton, qui circulerait en clair. Utilisez https://.");
  } else if (c.production) {
    add('warn', "Aucune supervision externe (PSIM_HEARTBEAT_URL) : si le PSIM meurt, personne n'est prevenu. Un service externe (healthchecks.io, Uptime Kuma...) doit s'inquieter de ne plus recevoir son signal.");
  }
  if (c.portal && (c.portal.url || c.portal.siteId || c.portal.key)) {
    const p = c.portal;
    const problem = p.url ? validatePortalUrl(p.url) : null;
    if (!p.url || !p.siteId || !p.key) add(strict, 'Portail de suivi incomplet : PSIM_PORTAL_URL, PSIM_PORTAL_SITE_ID et PSIM_PORTAL_KEY vont ensemble. Rien ne serait envoye.');
    if (problem) add(strict, `PSIM_PORTAL_URL ${problem} : le portail ne recevrait rien.`);
    if (p.siteId && !SITE_ID_PATTERN.test(p.siteId)) add(strict, 'PSIM_PORTAL_SITE_ID invalide : 3 a 40 caracteres, minuscules, chiffres et tirets (ex. entrepot-kaloum).');
    if (p.key && p.key.length < MIN_KEY_LENGTH) add(strict, `PSIM_PORTAL_KEY trop courte (${MIN_KEY_LENGTH} caracteres minimum) : elle signe les envois, une cle courte se devine.`);
  }
  // Avertissements seulement : le relais est un confort, son absence n'empeche pas la surveillance.
  if (c.alertRelayUrl) {
    const problem = relayUrlProblem(c.alertRelayUrl);
    if (problem) add('warn', `PSIM_ALERT_RELAY_URL ${problem} : le relais Internet n'est pas annonce aux appareils d'alerte.`);
    else if (!c.portal || !relayPortalReady(c.portal)) add('warn', "PSIM_ALERT_RELAY_URL est defini sans portail de suivi complet (PSIM_PORTAL_URL, PSIM_PORTAL_SITE_ID, PSIM_PORTAL_KEY, PSIM_PORTAL_EVERY_S > 0) : le relais Internet reste coupe.");
  }
  if (c.simEnabled) add(strict, 'Le simulateur est actif (PSIM_SIM_ENABLED) : il permet de declencher de fausses alarmes. Mettre 0 en production.');
  if (c.demoLogin) add(strict, 'Les comptes cliquables de la page de connexion sont actifs (PSIM_DEMO_LOGIN) : les mots de passe seraient lisibles depuis le navigateur.');

  const webExposed = !isLoopback(c.host);
  if (webExposed && !c.tlsEnabled && !c.trustProxy) {
    add(strict, `L'interface ecoute sur ${c.host} sans HTTPS : identifiants et sessions circuleraient en clair. Configurez PSIM_TLS_CERT/PSIM_TLS_KEY, ou placez un proxy HTTPS devant (PSIM_TRUST_PROXY=1).`);
  }
  if (c.production && (c.tlsEnabled || c.trustProxy) && !c.cookieSecure && !c.tlsEnabled) {
    add('warn', 'Derriere un proxy HTTPS, definissez PSIM_COOKIE_SECURE=1 pour que le cookie de session ne circule qu\'en HTTPS.');
  }
  if (!isLoopback(c.mqttHost) && !c.mqttTlsEnabled) {
    const message = `Le broker MQTT ecoute sur ${c.mqttHost} sans TLS : le mot de passe MQTT (partage par tous les detecteurs) circule en clair sur le reseau. Utiliser PSIM_MQTT_TLS_CERT/KEY${c.production ? ', ou, sur un reseau dedie aux detecteurs, PSIM_MQTT_ALLOW_PLAINTEXT=1' : ', ou un reseau dedie aux detecteurs'}.`;
    // En production : refuse, sauf accord explicite (reseau dedie).
    if (c.production && !c.mqttAllowPlaintext) add('error', message);
    else add('warn', message);
  }

  if (c.smtpHost && c.smtpStarttls === false && !isLoopback(c.smtpHost) && !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(c.smtpHost)) {
    add('warn', `PSIM_SMTP_STARTTLS=0 avec un serveur SMTP qui n'est pas sur le reseau local (${c.smtpHost}) : identifiant, mot de passe et alertes circuleraient en clair.`);
  }
  for (const service of c.serviceUrls ?? []) {
    let url: URL;
    try {
      url = new URL(service.url);
    } catch {
      add(strict, `${service.name} illisible : les envois par ce canal echoueraient.`);
      continue;
    }
    if (url.protocol === 'http:' && !isLoopback(url.hostname)) add(strict, `${service.name} en http:// : le jeton ou la cle du service circuleraient en clair. Utilisez https://.`);
    else if (url.protocol !== 'https:' && url.protocol !== 'http:') add(strict, `${service.name} : protocole ${url.protocol} refuse (https:// attendu).`);
  }
  if (c.deviceImages) {
    const d = c.deviceImages;
    if (d.quotaBytes < d.maxBytes) add(strict, "PSIM_DEVICE_IMAGE_QUOTA_MB est plus petit qu'une seule image (PSIM_DEVICE_IMAGE_MAX_KB) : aucune image d'equipement ne serait acceptee.");
    else if (d.quotaCount < d.maxPerIncident) add('warn', "PSIM_DEVICE_IMAGE_QUOTA_COUNT est inferieur au plafond par incident (PSIM_DEVICE_IMAGE_PER_INCIDENT) : un seul incident pourrait epuiser le quota des images d'equipement.");
  }
  for (const channel of c.orphanRecipients ?? []) {
    add(strict, `Destinataires ${channel} declares, mais canal non configure : ils ne recevraient AUCUNE alerte. Completez sa configuration (voir .env.example) ou retirez-les.`);
  }
  if (c.notificationChannels === 0) add('warn', "Aucun canal de notification : une alarme ne previent personne en dehors de l'ecran du PSIM.");
  else if (!c.escalationConfigured) add('warn', "Aucun destinataire de niveau 2 : si personne n'acquitte, l'alerte n'est escaladee a personne.");
  if (c.detectorTimeoutS <= 0) add(c.production ? 'warn' : 'warn', "Surveillance des detecteurs muets desactivee : un detecteur en panne resterait affiche « Normal » (PSIM_DETECTOR_TIMEOUT_S).");
  if ((c.gateways ?? 0) > 0 && c.gatewayTimeoutS !== undefined) {
    if (c.gatewayTimeoutS <= 0) add('warn', "Supervision des passerelles desactivee (PSIM_GATEWAY_TIMEOUT_S=0) : une passerelle coupee ferait declarer ses capteurs muets un par un (une alerte par capteur).");
    // Tant que la passerelle n'est pas declaree injoignable, ses capteurs ne sont plus juges un par un : ils restent affiches dans leur dernier etat.
    else if (c.detectorTimeoutS > 0 && c.gatewayTimeoutS > c.detectorTimeoutS) add('warn', `PSIM_GATEWAY_TIMEOUT_S (${c.gatewayTimeoutS} s) depasse le delai des detecteurs muets (${c.detectorTimeoutS} s) : une passerelle coupee laisserait ses capteurs affiches dans leur dernier etat plus longtemps qu'un detecteur muet.`);
  }
  if (c.ingestMaxAgeS !== undefined && c.ingestMaxAgeS < 86_400) add('warn', `PSIM_INGEST_MAX_AGE_S (${c.ingestMaxAgeS} s) inferieur a un jour : les alertes gardees par une passerelle pendant une coupure plus longue seraient refusees a son retour.`);
  if (c.production && c.requireTotp === 'none') add('warn', "La double authentification n'est imposee a personne (PSIM_REQUIRE_2FA) : un mot de passe vole suffirait pour acceder au PSIM, y compris en administrateur.");
  if (c.production && c.backupEveryH <= 0) add('warn', 'Sauvegarde automatique desactivee (PSIM_BACKUP_EVERY_H) : planifiez `npm run backup`.');
  return out;
}

export function formatFindings(findings: Finding[]): string {
  return findings.map((f) => `  ${f.level === 'error' ? 'ERREUR ' : 'attention'} ${f.message}`).join('\n');
}
