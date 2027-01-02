/**
 * Notifications (e-mail, Telegram, WhatsApp officiel ou CallMeBot, appel vocal Vonage, webhook) avec escalade.
 *
 * Regles de conception :
 *  - une alarme notifie TOUJOURS, meme « a confirmer » : les regles anti-fausses alarmes qualifient,
 *    elles ne font jamais taire ;
 *  - jamais bloquant : tout part en tache de fond avec reprises ; l'echec d'un canal n'empeche pas les autres ;
 *  - escalade : si personne n'acquitte, le niveau 2 est prevenu, puis des rappels (nombre plafonne) ;
 *  - aucun secret (mot de passe SMTP, jeton, adresse de webhook complete) dans les journaux.
 */
import { createHmac, createSign, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import nodemailer from 'nodemailer';
import type { Engine } from './engine.ts';
import { CATEGORY_LABEL_PLAIN, eventLabelPlain } from './sources.ts';
import type { Device, Incident } from './types.ts';

export type Kind = 'opened' | 'escalated' | 'confirmed' | 'retriggered' | 'unacked' | 'reminder' | 'silent' | 'restart' | 'integrity' | 'security' | 'test';
export type Level = 1 | 2;

export interface Message {
  kind: Kind;
  incidentId: number | null;
  subject: string;
  text: string;
  data: Record<string, unknown>;
}

export interface ImageAttachment {
  caption: string;
  data: Buffer;
}

/** Portee d'un envoi (voir recipients.ts) : zone de l'alarme, ou null pour un message general ; absente = tout le monde. */
export interface Scope {
  zone: string | null;
}

export interface Channel {
  id: 'email' | 'telegram' | 'whatsapp' | 'callmebot' | 'vonage' | 'webhook' | string;
  label: string;
  /** Types de message que ce canal envoie ; absent = tous. Un appel vocal ne sonne que pour une alarme (jamais pour un redemarrage ou une alerte de compte). */
  accepts?(kind: Kind): boolean;
  /** `kind` : type du message a envoyer, pour un canal dont un destinataire ne peut pas tous les recevoir ; absent = tous les destinataires. */
  recipients(level: Level, scope?: Scope, kind?: Kind): string[];
  send(message: Message, recipient: string): Promise<void>;
  sendImages?(message: Message, recipient: string, images: ImageAttachment[]): Promise<void>;
  /** Forme affichable du destinataire (jamais un secret). */
  mask(recipient: string): string;
}

const TIMEOUT_MS = 15_000;

/** Destinataires : liste fixe par niveau (toutes les alarmes), ou fonction relue a chaque envoi (modifiables a chaud, par zone). */
export type Recipients = string[][] | ((level: Level, scope?: Scope) => string[]);
const resolveRecipients = (r: Recipients) => (level: Level, scope?: Scope): string[] => (typeof r === 'function' ? r(level, scope) : (r[level - 1] ?? []));

// ---------------------------------------------------------------- canaux

export interface EmailConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  password: string;
  from: string;
  /** false = n'essaie pas STARTTLS (relais interne en clair, ou tests). */
  starttls?: boolean;
}

function smtpTransport(cfg: EmailConfig) {
  return nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    ignoreTLS: cfg.starttls === false,
    // STARTTLS OBLIGATOIRE (sauf relais interne explicitement en clair) : sinon un intermediaire qui retire l'annonce STARTTLS
    // obtient l'identifiant et le mot de passe SMTP en clair.
    requireTLS: !cfg.secure && cfg.starttls !== false,
    auth: cfg.user ? { user: cfg.user, pass: cfg.password } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: TIMEOUT_MS,
  });
}

export interface MailMessage {
  to: string[];
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: string | Buffer; contentType: string }[];
}

/** Envoi d'un e-mail complet (HTML, pieces jointes), pour les rapports. Meme serveur SMTP que les alertes. */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export function createMailer(cfg: EmailConfig): Mailer | null {
  if (!cfg.host || !cfg.from) return null;
  const transporter = smtpTransport(cfg);
  return {
    async send(message) {
      await transporter.sendMail({ from: cfg.from, to: message.to, subject: message.subject, text: message.text, html: message.html, attachments: message.attachments });
    },
  };
}

export function emailChannel(cfg: EmailConfig, recipientsSource: Recipients): Channel | null {
  const recipients = resolveRecipients(recipientsSource);
  if (!cfg.host || !cfg.from) return null;
  const transporter = smtpTransport(cfg);
  const safeName = (s: string) => s.replace(/[^\w.-]+/g, '_').slice(0, 60);
  return {
    id: 'email',
    label: 'E-mail',
    recipients: (level, scope) => recipients(level, scope),
    mask: (to) => to.replace(/^(.).*(@.*)$/, '$1***$2'),
    async send(message, to) {
      await transporter.sendMail({ from: cfg.from, to, subject: message.subject, text: message.text });
    },
    async sendImages(message, to, images) {
      await transporter.sendMail({
        from: cfg.from,
        to,
        subject: `${message.subject} (images)`,
        text: `Images prises par les cameras liees a l'incident :\n${images.map((i) => `- ${i.caption}`).join('\n')}`,
        attachments: images.map((i, n) => ({ filename: `${n + 1}-${safeName(i.caption)}.jpg`, content: i.data, contentType: 'image/jpeg' })),
      });
    },
  };
}

export function telegramChannel(cfg: { token: string; apiBase: string }, recipientsSource: Recipients): Channel | null {
  const recipients = resolveRecipients(recipientsSource);
  if (!cfg.token) return null;
  const call = async (method: string, body: FormData | string): Promise<void> => {
    let res: Response;
    try {
      res = await fetch(`${cfg.apiBase.replace(/\/$/, '')}/bot${cfg.token}/${method}`, {
        method: 'POST',
        headers: typeof body === 'string' ? { 'Content-Type': 'application/json' } : undefined,
        body,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // Le message d'origine de fetch contient l'adresse complete, donc le jeton : on ne le propage pas.
      throw new Error('Telegram injoignable');
    }
    if (!res.ok) {
      const detail = await res.json().then((j: { description?: string }) => j.description ?? '', () => '');
      throw new Error(`Telegram HTTP ${res.status}${detail ? ` : ${String(detail).slice(0, 80)}` : ''}`);
    }
  };
  return {
    id: 'telegram',
    label: 'Telegram',
    recipients: (level, scope) => recipients(level, scope),
    mask: (chat) => chat,
    send: (message, chat) => call('sendMessage', JSON.stringify({ chat_id: chat, text: `${message.subject}\n\n${message.text}`.slice(0, 4000) })),
    async sendImages(_message, chat, images) {
      // Une serie (plusieurs images d'un incident) part en UN album : un seul message sur le telephone. 10 images au plus par album.
      for (let i = 0; i < images.length; i += 10) {
        const group = images.slice(i, i + 10);
        const form = new FormData();
        form.set('chat_id', chat);
        if (group.length === 1) {
          form.set('caption', group[0].caption.slice(0, 900));
          form.set('photo', new Blob([new Uint8Array(group[0].data)], { type: 'image/jpeg' }), 'camera.jpg');
          await call('sendPhoto', form);
          continue;
        }
        form.set('media', JSON.stringify(group.map((image, n) => ({ type: 'photo', media: `attach://photo${n}`, caption: image.caption.slice(0, 900) }))));
        group.forEach((image, n) => form.set(`photo${n}`, new Blob([new Uint8Array(image.data)], { type: 'image/jpeg' }), `camera-${n + 1}.jpg`));
        await call('sendMediaGroup', form);
      }
    },
  };
}

/** Numero au format international (« +2250700000000 ») : seul format accepte pour WhatsApp. */
export const PHONE_E164 = /^\+\d{8,15}$/;

/** Numero affichable : indicatif et deux derniers chiffres. */
export function maskPhone(phone: string): string {
  return PHONE_E164.test(phone) ? `${phone.slice(0, 4)}...${phone.slice(-2)}` : 'WhatsApp';
}

/** Coupe a `max` caracteres REELS (points de code) : jamais la moitie d'un emoji, que Meta ou encodeURIComponent refuseraient. */
export function clip(text: string, max: number, ellipsis = ''): string {
  const chars = Array.from(text);
  return chars.length > max ? chars.slice(0, max - ellipsis.length).join('') + ellipsis : text;
}

/**
 * Variable de modele WhatsApp : Meta refuse un retour a la ligne, une tabulation ou plus de 4 espaces consecutifs
 * (erreur 132018), et une variable vide. Tout separateur de ligne devient « | », tout blanc (insecables compris) une espace.
 */
export function templateParam(text: string, max: number): string {
  const flat = text.normalize('NFC').replace(/\s*[\r\n\t\v\f\u0085\u2028\u2029]+\s*/g, ' | ').replace(/\s+/g, ' ').trim();
  return clip(flat, max, '...') || '-';
}

/** Erreurs Meta les plus probables, en clair (le reste : message de Meta, raccourci). */
const META_ERRORS: Record<number, string> = {
  190: 'jeton refuse ou expire (PSIM_WHATSAPP_TOKEN)',
  10: 'permission manquante sur le jeton (whatsapp_business_messaging)',
  100: 'parametre refuse par Meta (identifiant du numero, ou variable du modele)',
  133010: "numero expediteur non enregistre sur la Cloud API (docs/WHATSAPP.md, etape 4 : npm run whatsapp-register)",
  131030: "destinataire non autorise : avec le numero de test de Meta, l'ajouter a la liste des destinataires autorises",
  131026: 'message non distribuable (numero sans WhatsApp, ou destinataire injoignable)',
  131047: 'hors de la fenetre de 24 h : un modele approuve est obligatoire',
  132000: 'nombre de variables different de celui du modele (3 attendues)',
  132001: "modele introuvable, pas encore approuve, ou pas dans cette langue (PSIM_WHATSAPP_TEMPLATE, PSIM_WHATSAPP_LANG)",
  132018: 'variable de modele refusee',
  130429: 'trop de messages (limite de debit Meta)',
  131056: 'trop de messages vers ce destinataire (limite Meta)',
  131042: 'probleme de paiement du compte WhatsApp Business',
};

export interface WhatsappConfig {
  /** Ex. https://graph.facebook.com/v25.0 */
  apiBase: string;
  /** Jeton d'acces permanent (utilisateur systeme Meta) : secret. */
  token: string;
  /** Identifiant du numero expediteur (pas le numero lui-meme). */
  phoneId: string;
  /** Modele approuve (categorie « Utilitaire ») a 3 variables : titre, lieu, details. */
  template: string;
  language: string;
  /** Compte WhatsApp Business (facultatif) : sert a verifier le modele a la mise en service. */
  wabaId?: string;
}

/**
 * WhatsApp officiel (Meta, WhatsApp Cloud API). Une alerte est un message a l'initiative du PSIM : elle passe par un
 * MODELE approuve par Meta (categorie « Utilitaire »), a 3 variables : {{1}} titre, {{2}} lieu, {{3}} details.
 * « Accepte par Meta » n'est pas « lu » : la remise est confirmee plus tard par Meta (webhooks, non branches ici).
 */
export function whatsappChannel(cfg: WhatsappConfig, recipientsSource: Recipients): Channel | null {
  const source = resolveRecipients(recipientsSource);
  if (!cfg.token || !cfg.phoneId) return null;
  const valid = (list: string[]) => list.filter((r) => PHONE_E164.test(r));
  return {
    id: 'whatsapp',
    label: 'WhatsApp',
    recipients: (level, scope) => valid(source(level, scope)),
    mask: maskPhone,
    async send(message, phone) {
      const place = [message.data.zone, message.data.floor].filter((v) => typeof v === 'string' && v).join(' - ');
      const body = {
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: phone.replace(/^\+/, ''),
        type: 'template',
        template: {
          name: cfg.template,
          language: { code: cfg.language },
          components: [
            {
              type: 'body',
              parameters: [
                { type: 'text', text: templateParam(message.subject.replace(/^\[PSIM\]\s*/, ''), 160) },
                { type: 'text', text: templateParam(place || 'PSIM', 120) },
                { type: 'text', text: templateParam(message.text, 600) },
              ],
            },
          ],
        },
      };
      let res: Response;
      try {
        res = await fetch(`${cfg.apiBase.replace(/\/$/, '')}/${encodeURIComponent(cfg.phoneId)}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${cfg.token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: 'error',
        });
      } catch {
        throw new Error('WhatsApp (Meta) injoignable');
      }
      const reply = (await res.json().catch(() => ({}))) as {
        messages?: { id?: string; message_status?: string }[];
        error?: { code?: number; message?: string; error_data?: { details?: string } };
      };
      if (!res.ok || reply.error) {
        const code = reply.error?.code;
        const known = code !== undefined ? META_ERRORS[code] : undefined;
        const clean = (v: unknown) => clip(String(v ?? '').split(cfg.token).join('***'), 120);
        // Le detail de Meta (error_data.details) dit souvent la vraie cause : il suit toujours la traduction.
        const details = clean(reply.error?.error_data?.details);
        const why = known ?? (clean(reply.error?.message) || (res.status >= 500 ? `Meta indisponible` : 'refuse par Meta'));
        throw new Error(`WhatsApp HTTP ${res.status}${code !== undefined ? ` (code ${code})` : ''} : ${why}${details ? ` - ${details}` : ''}`);
      }
      const accepted = reply.messages?.[0];
      if (!accepted?.id) throw new Error('WhatsApp : reponse de Meta sans identifiant de message');
      // Modele mis en pause par Meta (qualite) : le message ne partira pas, c'est un echec.
      if (accepted.message_status === 'paused') throw new Error('WhatsApp : modele mis en pause par Meta (qualite) : message non envoye');
    },
  };
}

/** Destinataire CallMeBot : « +<indicatif><numero>:<cle> » (la cle est propre a chaque telephone, et secrete). */
export const CALLMEBOT_RECIPIENT = /^(\+\d{8,15}):([A-Za-z0-9]{3,64})$/;

/** Numero affichable d'un destinataire CallMeBot (jamais la cle). */
export function maskCallmebot(recipient: string): string {
  return maskPhone(CALLMEBOT_RECIPIENT.exec(recipient)?.[1] ?? recipient.split(':')[0]);
}

/**
 * WhatsApp par CallMeBot (service gratuit, usage personnel, sans garantie de delai) : un GET par message, cle propre a
 * chaque destinataire. Pas d'image (le service gratuit n'envoie que du texte) : les images partent par e-mail ou Telegram.
 * CallMeBot ne documente pas ses reponses : tout code HTTP hors 2xx est un echec, ET une reponse 2xx qui contient un mot
 * d'erreur explicite aussi. La seule preuve reste le message de test recu sur le telephone.
 */
export function callmebotChannel(cfg: { apiBase: string }, recipientsSource: Recipients): Channel | null {
  const source = resolveRecipients(recipientsSource);
  const valid = (list: string[]) => list.filter((r) => CALLMEBOT_RECIPIENT.test(r));
  if (valid(source(1)).length + valid(source(2)).length === 0) return null;
  return {
    id: 'callmebot',
    label: 'WhatsApp (CallMeBot)',
    recipients: (level, scope) => valid(source(level, scope)),
    mask: maskCallmebot,
    async send(message, recipient) {
      const [, phone, key] = CALLMEBOT_RECIPIENT.exec(recipient) ?? [];
      if (!phone || !key) throw new Error('Destinataire CallMeBot invalide');
      // Le texte passe dans l'adresse : il est raccourci (les details restent dans le PSIM).
      const text = clip(`*${message.subject}*\n\n${message.text}`, 1500);
      let res: Response;
      try {
        const url = `${cfg.apiBase.replace(/\/$/, '')}/whatsapp.php?phone=${encodeURIComponent(phone)}&text=${encodeURIComponent(text)}&apikey=${encodeURIComponent(key)}`;
        res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
      } catch {
        // Le message d'origine de fetch contient l'adresse complete, donc la cle : on ne le propage pas.
        throw new Error('WhatsApp (CallMeBot) injoignable');
      }
      const body = (await res.text().catch(() => '')).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      const detail = body.split(key).join('***').slice(0, 100);
      if (!res.ok) throw new Error(`CallMeBot HTTP ${res.status}${detail ? ` : ${detail}` : ''}`);
      if (/\b(invalid|not allowed|not authori[sz]ed|blocked|error|wrong|disabled|too many|banned)\b/i.test(body)) {
        throw new Error(`CallMeBot refuse : ${detail || "reponse d'erreur"}`);
      }
    },
  };
}

export interface VonageConfig {
  /** Ex. https://api.nexmo.com */
  apiBase: string;
  applicationId: string;
  /** Cle privee RSA (PEM) generee avec l'application Vonage : secret. */
  privateKey: string;
  /** Numero Vonage qui appelle, chiffres seulement (sans « + »). */
  from: string;
  /** Langue de la synthese vocale, ex. fr-FR. */
  language: string;
}

/** Messages qui font sonner un telephone : les alarmes et leur escalade, et l'essai. Le reste part par les autres canaux. */
const VONAGE_KINDS: Kind[] = ['opened', 'escalated', 'retriggered', 'unacked', 'reminder', 'test'];

/**
 * Un nouveau declenchement refait sonner, mais un detecteur qui « bat » ne doit pas enchainer les appels (le moteur le laisse
 * relancer toutes les PSIM_RETRIGGER_S, 60 s) : pas d'appel si le meme incident en a deja provoque un a ce niveau depuis
 * moins d'une minute, ou s'il a deja sonne pour un nouveau declenchement depuis moins de 5 minutes. Les messages ecrits partent.
 */
const CALL_QUIET_MS = 60_000;
const CALL_RETRIGGER_GAP_MS = 300_000;

/** Jeton d'acces Vonage : JWT RS256 signe avec la cle privee de l'application, valable 5 minutes. */
export function vonageToken(cfg: Pick<VonageConfig, 'applicationId' | 'privateKey'>, nowMs = Date.now()): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const iat = Math.floor(nowMs / 1000);
  const body = `${b64({ typ: 'JWT', alg: 'RS256' })}.${b64({ application_id: cfg.applicationId, iat, jti: randomUUID(), exp: iat + 300 })}`;
  try {
    return `${body}.${createSign('RSA-SHA256').update(body).sign(cfg.privateKey).toString('base64url')}`;
  } catch {
    throw new Error('Vonage : cle privee illisible (PSIM_VONAGE_PRIVATE_KEY_FILE)');
  }
}

/**
 * Texte lu au telephone : court, sans majuscules (la synthese epelerait les mots en capitales), sans tirets ni signes qui
 * sont lus ou prises pour du balisage vocal (SSML). Dit l'alarme, le lieu, et quoi faire.
 */
export function spokenText(message: Message): string {
  if (message.kind === 'test') return "Ceci est un appel de test du P S I M. Aucune action n'est requise.";
  const plain = (s: string) => s.replace(/[<>&"]/g, ' ').replace(/\s+-\s+/g, ', ').replace(/\s+/g, ' ').trim().toLocaleLowerCase('fr');
  const place = [message.data.zone, message.data.floor].filter((v): v is string => typeof v === 'string' && v !== '').map(plain).join(', ');
  return clip(`Alerte P S I M. ${plain(message.subject.replace(/^\[PSIM\]\s*/, ''))}.${place ? ` Lieu : ${place}.` : ''} Ouvrez le P S I M pour traiter l'alarme.`, 400, '...');
}

/** Erreurs les plus probables de l'API Voice de Vonage, en clair (le reste : le detail de Vonage, raccourci). */
const VONAGE_ERRORS: Record<number, string> = {
  401: "identifiants refuses (PSIM_VONAGE_APPLICATION_ID, ou cle privee qui n'est pas celle de cette application)",
  402: 'credit Vonage insuffisant',
  403: "appel interdit : l'application n'a pas la capacite Voice, ou le compte est en essai (numeros a verifier d'abord)",
  422: "appel refuse : numero appele ou numero appelant (PSIM_VONAGE_FROM) non valide pour ce compte",
  429: "trop d'appels (limite Vonage)",
};

/**
 * Appel vocal par Vonage (API Voice) : le telephone sonne et un message de synthese vocale est lu deux fois. « Accepte par
 * Vonage » n'est pas « decroche » : l'appel est lance, la personne peut ne pas repondre ; c'est pourquoi un appel s'ajoute aux
 * autres canaux sans jamais les remplacer. Pas d'accuse de reception par touche : la personne acquitte dans le PSIM.
 */
export function vonageChannel(cfg: VonageConfig, recipientsSource: Recipients): Channel | null {
  const source = resolveRecipients(recipientsSource);
  if (!cfg.applicationId || !cfg.privateKey || !cfg.from) return null;
  return {
    id: 'vonage',
    label: 'Appel téléphonique', // identique au libelle de l'interface (web/notifications.js), qui s'en sert pour l'icone
    accepts: (kind) => VONAGE_KINDS.includes(kind),
    recipients: (level, scope) => source(level, scope).filter((r) => PHONE_E164.test(r)),
    mask: maskPhone,
    async send(message, phone) {
      const token = vonageToken(cfg);
      const body = {
        to: [{ type: 'phone', number: phone.replace(/^\+/, '') }],
        from: { type: 'phone', number: cfg.from },
        ncco: [{ action: 'talk', text: spokenText(message), language: cfg.language, loop: 2 }],
      };
      let res: Response;
      try {
        res = await fetch(`${cfg.apiBase.replace(/\/$/, '')}/v1/calls`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(TIMEOUT_MS),
          redirect: 'error',
        });
      } catch {
        throw new Error('Vonage injoignable');
      }
      const reply = (await res.json().catch(() => ({}))) as { uuid?: string; title?: string; detail?: string };
      if (!res.ok) {
        const clean = (v: unknown) => clip(String(v ?? '').split(token).join('***'), 120);
        const why = VONAGE_ERRORS[res.status] ?? (clean(reply.detail || reply.title) || (res.status >= 500 ? 'Vonage indisponible' : 'refuse par Vonage'));
        throw new Error(`Vonage HTTP ${res.status} : ${why}`);
      }
      if (!reply.uuid) throw new Error("Vonage : reponse sans identifiant d'appel");
    },
  };
}

export interface PhoneGatewayConfig {
  /** Adresse du telephone-passerelle sur le reseau local, ex. http://192.168.1.50:8080/psim-appel */
  url: string;
  /** Secret partage avec la regle du telephone (facultatif, conseille) : secret. */
  token: string;
}

/**
 * Appel par un telephone Android du site (carte SIM, application d'automatisation comme MacroDroid) : un GET sur le reseau
 * local, le telephone compose le numero par le reseau mobile. Meme canal « Appel telephonique » que Vonage (memes numeros,
 * niveaux, zones, memes messages), sans fournisseur ni credit ; marche meme sans Internet. Aucune voix : le telephone sonne.
 * « Accepte par le telephone » n'est pas « decroche » : comme pour Vonage, un appel s'ajoute aux canaux ecrits.
 */
export function phoneGatewayChannel(cfg: PhoneGatewayConfig, recipientsSource: Recipients): Channel | null {
  const source = resolveRecipients(recipientsSource);
  if (!cfg.url) return null;
  return {
    id: 'vonage',
    label: 'Appel téléphonique', // identique au libelle de l'interface, qui s'en sert pour l'icone
    accepts: (kind) => VONAGE_KINDS.includes(kind),
    recipients: (level, scope) => source(level, scope).filter((r) => PHONE_E164.test(r)),
    mask: maskPhone,
    async send(message, phone) {
      const url = new URL(cfg.url);
      url.searchParams.set('number', phone);
      url.searchParams.set('kind', message.kind);
      url.searchParams.set('text', clip(spokenText(message), 200));
      if (cfg.token) url.searchParams.set('token', cfg.token);
      let res: Response;
      try {
        res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
      } catch {
        // Le message d'origine de fetch contient l'adresse complete, donc le secret : on ne le propage pas.
        throw new Error('Telephone-passerelle injoignable (allume, meme reseau, application lancee ?)');
      }
      if (!res.ok) throw new Error(`Telephone-passerelle HTTP ${res.status}${res.status === 401 || res.status === 403 ? ' : secret refuse (PSIM_PHONE_GATEWAY_TOKEN)' : ''}`);
    },
  };
}

/** Le canal webhook n'a pas de configuration propre : il existe toujours, ses destinataires peuvent etre ajoutes a chaud. */
export function webhookChannel(cfg: { secret: string }, recipientsSource: Recipients): Channel {
  const source = resolveRecipients(recipientsSource);
  const valid = (urls: string[]) =>
    urls.filter((u) => {
      try {
        return ['http:', 'https:'].includes(new URL(u).protocol);
      } catch {
        return false;
      }
    });
  return {
    id: 'webhook',
    label: 'Webhook',
    recipients: (level, scope) => valid(source(level, scope)),
    // L'adresse complete peut contenir un secret (jeton dans le chemin) : on n'affiche que l'hote.
    mask: (url) => {
      try {
        return new URL(url).host;
      } catch {
        return 'webhook';
      }
    },
    async send(message, url) {
      // `event` = TYPE DE MESSAGE (opened, escalated...), contrat historique des recepteurs : reimpose apres les donnees,
      // aucune donnee d'incident ne peut l'ecraser. Le motif de l'incident est publie dans `reason` / `reasonLabel`.
      const payload: Record<string, unknown> = { event: message.kind, incidentId: message.incidentId, subject: message.subject, text: message.text, ...message.data };
      payload.event = message.kind;
      const body = JSON.stringify(payload);
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (cfg.secret) headers['X-PSIM-Signature'] = `sha256=${createHmac('sha256', cfg.secret).update(body).digest('hex')}`;
      let res: Response;
      try {
        // redirect: 'error' : jamais de suite vers une autre adresse (le corps contient des donnees d'incident, la signature un secret)
        res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
      } catch {
        throw new Error('Webhook injoignable');
      }
      if (!res.ok) throw new Error(`Webhook HTTP ${res.status}`);
    },
  };
}

export interface ChannelsConfig {
  smtp: EmailConfig;
  telegram: { token: string; apiBase: string };
  whatsapp: WhatsappConfig;
  callmebot: { apiBase: string };
  vonage: VonageConfig;
  /** Telephone Android du site comme passerelle d'appel : remplace Vonage pour le canal « Appel telephonique ». */
  phoneGateway?: PhoneGatewayConfig;
  webhookSecret: string;
}

/**
 * Les canaux du serveur, chacun relisant ses destinataires a chaque envoi AVEC la portee de l'envoi : un destinataire
 * limite a la zone Portail ne recoit que les alarmes du portail. Seule construction utilisee par le serveur (et les tests).
 */
export function buildChannels(cfg: ChannelsConfig, source: (channel: 'email' | 'telegram' | 'whatsapp' | 'callmebot' | 'vonage' | 'webhook', level: Level, scope?: Scope) => string[]): Channel[] {
  return [
    emailChannel({ ...cfg.smtp }, (level, scope) => source('email', level, scope)),
    telegramChannel({ token: cfg.telegram.token, apiBase: cfg.telegram.apiBase }, (level, scope) => source('telegram', level, scope)),
    whatsappChannel({ ...cfg.whatsapp }, (level, scope) => source('whatsapp', level, scope)),
    callmebotChannel({ apiBase: cfg.callmebot.apiBase }, (level, scope) => source('callmebot', level, scope)),
    cfg.phoneGateway?.url
      ? phoneGatewayChannel({ ...cfg.phoneGateway }, (level, scope) => source('vonage', level, scope))
      : vonageChannel({ ...cfg.vonage }, (level, scope) => source('vonage', level, scope)),
    webhookChannel({ secret: cfg.webhookSecret }, (level, scope) => source('webhook', level, scope)),
  ].filter((c): c is Channel => c !== null);
}

// ---------------------------------------------------------------- notificateur

export interface NotifierDeps {
  db: DatabaseSync;
  engine: Engine;
  channels: Channel[];
  now?: () => number;
  /** 0 = pas d'escalade. */
  escalateAfterMs: number;
  reminderMs: number;
  maxReminders: number;
  publicUrl?: string;
  /** Delais (ms) avant chaque tentative d'envoi ; [0, 2000, 10000] = 3 tentatives. */
  retryDelaysMs?: number[];
  readSnapshot?: (snapshotId: number) => Buffer | null;
  /** Textes a ne jamais laisser apparaitre dans les journaux (jetons, mots de passe). */
  secrets?: string[];
}

const KIND_TITLE: Record<Kind, string> = {
  opened: 'ALARME',
  escalated: 'ALARME AGGRAVEE',
  confirmed: 'ALARME CONFIRMEE',
  retriggered: 'NOUVEAU DECLENCHEMENT',
  unacked: 'NON ACQUITTEE',
  reminder: 'RAPPEL - TOUJOURS NON ACQUITTEE',
  silent: 'DETECTEUR HORS LIGNE',
  restart: 'SURVEILLANCE INTERROMPUE',
  integrity: 'JOURNAL ALTERE',
  security: 'ACTION DE SECURITE',
  test: 'MESSAGE DE TEST',
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export function createNotifier(deps: NotifierDeps) {
  const { db, engine, channels } = deps;
  const now = deps.now ?? Date.now;
  const delays = deps.retryDelaysMs ?? [0, 2_000, 10_000];
  const secrets = (deps.secrets ?? []).filter((s) => s.length >= 4);

  const redact = (text: string): string => secrets.reduce((t, s) => t.split(s).join('***'), text).slice(0, 200);
  const hasRecipients = (level: Level) => channels.some((c) => c.recipients(level).length > 0);

  function minutes(ms: number): string {
    // Sous 90 s on garde les secondes : « 1 min » pour 25 s serait trompeur.
    if (ms < 90_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
    return `${Math.round(ms / 60_000)} min`;
  }

  function incidentMessage(incident: Incident, kind: Kind, ageMs = 0): Message {
    const critical = incident.severity === 'critical';
    const confirmed = incident.confirmedAt !== null;
    // Hors incendie, le type d'alarme figure dans le titre : « ALARME INTRUSION », « PREALARME CONTROLE D'ACCES »...
    const type = incident.category === 'fire' ? '' : ` ${CATEGORY_LABEL_PLAIN[incident.category].toUpperCase()}`;
    // Le motif en clair (« Gaz detecte », « Coupure secteur ») quand l'equipement a envoye un evenement nomme.
    const motive = eventLabelPlain(incident.event);
    const level = `${critical ? 'ALARME' : 'PREALARME'}${type}${motive ? ` : ${motive}` : ''}`;
    let title: string;
    switch (kind) {
      case 'opened':
        title = `${level}${confirmed ? ' CONFIRMEE' : ' - a confirmer'}`;
        break;
      case 'retriggered':
        title = `${level} - NOUVEAU DECLENCHEMENT`;
        break;
      case 'unacked':
        title = `${level} NON ACQUITTEE depuis ${minutes(ageMs)}`;
        break;
      case 'reminder':
        title = `RAPPEL - ${level} TOUJOURS NON ACQUITTEE depuis ${minutes(ageMs)}`;
        break;
      default:
        title = `${KIND_TITLE[kind]}${motive ? ` : ${motive}` : ''}`;
    }
    const cameras = incident.cameraIds.map((id) => engine.getDevice(id)?.name ?? id);
    // Plusieurs etages (duplex) : l'etage dit OU intervenir, une meme zone pouvant exister a chaque niveau.
    const manyFloors = (db.prepare('SELECT COUNT(*) AS n FROM floor').get() as { n: number }).n > 1;
    const lines = [
      `${title} - ${incident.detectorName}`,
      `Zone : ${incident.zone || 'non renseignee'}${manyFloors && incident.floor ? ` - Etage : ${incident.floor}` : ''}`,
      incident.detail ? `Detail : ${incident.detail}` : '',
      incident.lastValue === null ? '' : `Derniere mesure : ${incident.lastValue}${incident.valueUnit ? ` ${incident.valueUnit}` : ''}`,
      `Incident n°${incident.id}, ouvert a ${new Date(incident.openedAt).toLocaleTimeString('fr-FR')}`,
      confirmed ? `Confirmee : ${incident.confirmationReason?.replace('neighbor:', 'detecteur voisin ').replace('persistence', 'persistance')}` : "A confirmer : rien ne la corrobore pour l'instant, a traiter quand meme",
      incident.status === 'open' ? 'Etat : NON ACQUITTEE' : `Etat : acquittee par ${incident.ackedBy}`,
      cameras.length ? `Cameras : ${cameras.join(', ')}` : '',
      deps.publicUrl ? `Ouvrir le PSIM : ${deps.publicUrl}` : '',
    ].filter(Boolean);
    return {
      kind,
      incidentId: incident.id,
      subject: `[PSIM] ${title} - ${incident.detectorName}`,
      text: lines.join('\n'),
      data: {
        severity: incident.severity,
        category: incident.category,
        // Motif de l'incident (nom en code, ex. `gas`, ou null) et son libelle lisible sans accent ; jamais sous la cle `event`,
        // qui designe le type de message dans le corps du webhook.
        reason: incident.event,
        reasonLabel: motive,
        value: incident.lastValue,
        confirmed,
        status: incident.status,
        detectorId: incident.detectorId,
        detector: incident.detectorName,
        zone: incident.zone,
        floor: incident.floor,
        cameras,
        // Precision portee par le message de l'equipement ; absente (et non null) sans precision, comme avant.
        ...(incident.detail ? { detail: incident.detail } : {}),
      },
    };
  }

  function logStart(incidentId: number | null, kind: Kind, channel: string, recipient: string, level: Level): number {
    const res = db
      .prepare("INSERT INTO notification_log (incident_id, kind, channel, recipient, level, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)")
      .run(incidentId, kind, channel, recipient, level, now());
    return Number(res.lastInsertRowid);
  }

  function logEnd(id: number, ok: boolean, attempts: number, error: string | null): void {
    db.prepare('UPDATE notification_log SET status = ?, attempts = ?, error = ? WHERE id = ?').run(ok ? 'sent' : 'failed', attempts, error, id);
  }

  /** Envoie a un destinataire avec reprises. Ne leve jamais d'exception. */
  async function deliver(
    channel: Channel,
    recipient: string,
    message: Message,
    level: Level,
    action: (c: Channel, r: string) => Promise<void> = (c, r) => c.send(message, r),
    attemptDelays: number[] = delays,
  ): Promise<{ ok: boolean; error: string | null }> {
    const row = logStart(message.incidentId, message.kind, channel.id, channel.mask(recipient), level);
    let error: string | null = null;
    let attempts = 0;
    for (const delay of attemptDelays) {
      if (delay > 0) await sleep(delay);
      attempts++;
      try {
        await action(channel, recipient);
        logEnd(row, true, attempts, null);
        return { ok: true, error: null };
      } catch (err) {
        error = redact(err instanceof Error ? err.message : 'echec');
      }
    }
    logEnd(row, false, attempts, error);
    engine.audit('systeme', 'notification_failed', {
      incidentId: message.incidentId ?? undefined,
      details: `${channel.label} ${channel.mask(recipient)} : ${error} (${attempts} tentative${attempts > 1 ? 's' : ''})`,
    });
    return { ok: false, error };
  }

  /**
   * Portee d'un message : une alarme ou un detecteur muet concerne sa zone (un destinataire limite a d'autres zones ne le
   * recoit pas) ; tout autre message (redemarrage, journal, securite) est general : seuls les destinataires sans limite.
   */
  const scopeOf = (message: Message): Scope => ({ zone: typeof message.data.zone === 'string' && message.data.zone ? message.data.zone : null });

  /**
   * Portee effective a un niveau : celle du message, sauf si personne n'y est (tous limites a d'autres zones) ; alors TOUS
   * les destinataires du niveau. Une alarme notifie toujours : mieux vaut prevenir le gardien d'une autre zone que personne
   * (signale a l'avance par status() : uncoveredZones, generalFallback).
   * Un canal qui n'envoie pas ce message (voir sends) ne couvre personne : sinon un numero d'appel dans la zone
   * supprimerait le repli d'un detecteur muet alors qu'il ne sonnerait pas.
   */
  const effectiveScope = (level: Level, scope: Scope, message?: Message): Scope | undefined =>
    channels.some((c) => (!message || sends(c, message, level)) && c.recipients(level, scope, message?.kind).length > 0) ? scope : undefined;

  /** Ce canal envoie-t-il ce message a ce niveau ? Type accepte, et pas d'appel trop rapproche sur un nouveau declenchement. */
  function sends(channel: Channel, message: Message, level: Level): boolean {
    if (channel.accepts && !channel.accepts(message.kind)) return false;
    if (channel.id !== 'vonage' || message.kind !== 'retriggered') return true;
    // Un appel en echec n'a fait sonner personne : il ne retient pas le suivant.
    const recent = db
      .prepare("SELECT 1 FROM notification_log WHERE incident_id = ? AND channel = 'vonage' AND level = ? AND status <> 'failed' AND (created_at > ? OR (kind = 'retriggered' AND created_at > ?)) LIMIT 1")
      .get(message.incidentId, level, now() - CALL_QUIET_MS, now() - CALL_RETRIGGER_GAP_MS);
    return !recent;
  }

  async function dispatch(message: Message, levels: Level[]): Promise<void> {
    const jobs: Promise<unknown>[] = [];
    const scope = scopeOf(message);
    const scopes = new Map(levels.map((level) => [level, effectiveScope(level, scope, message)]));
    for (const channel of channels) {
      for (const level of levels) {
        if (!sends(channel, message, level)) continue;
        for (const recipient of channel.recipients(level, scopes.get(level), message.kind)) jobs.push(deliver(channel, recipient, message, level));
      }
    }
    await Promise.all(jobs);
  }

  /** Ouverture, aggravation, confirmation, nouveau declenchement : niveau 1. A lancer sans attendre. */
  function notifyIncident(incident: Incident, kind: 'opened' | 'escalated' | 'confirmed' | 'retriggered'): Promise<void> {
    return dispatch(incidentMessage(incident, kind), [1]);
  }

  /** Un detecteur muet laisse une zone sans surveillance : niveau 1. */
  function notifySilent(device: Device): Promise<void> {
    const floors = db.prepare('SELECT id, name FROM floor').all() as { id: number; name: string }[];
    const floor = floors.length > 1 ? floors.find((f) => f.id === device.floorId)?.name : undefined;
    const text = `${device.name} (${device.zone || 'zone non renseignee'}${floor ? `, etage : ${floor}` : ''}) ne donne plus signe de vie : la zone n'est peut-etre plus surveillee.`;
    const title = device.category === 'fire' ? KIND_TITLE.silent : `CAPTEUR ${CATEGORY_LABEL_PLAIN[device.category].toUpperCase()} HORS LIGNE`;
    return dispatch({ kind: 'silent', incidentId: null, subject: `[PSIM] ${title} - ${device.name}`, text: deps.publicUrl ? `${text}\nOuvrir le PSIM : ${deps.publicUrl}` : text, data: { detectorId: device.id, detector: device.name, zone: device.zone, floor: floors.find((f) => f.id === device.floorId)?.name ?? '', category: device.category } }, [1]);
  }

  /**
   * Le PSIM redemarre apres une periode ou il ne surveillait rien : des alarmes ont pu passer inapercues.
   * Niveau 1 (les destinataires d'ouverture). Jamais bloquant.
   */
  function notifyRestart(gap: { from: number; to: number; durationMs: number; clean: boolean }, openIncidents: number): Promise<void> {
    const when = (ts: number) => new Date(ts).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
    const text = [
      `Le PSIM n'a rien surveille de ${when(gap.from)} a ${when(gap.to)} (${minutes(gap.durationMs)}).`,
      gap.clean ? 'Cause : arret volontaire (maintenance ?).' : 'Cause : arret INATTENDU (plantage, coupure de courant ou processus tue).',
      "Pendant ce temps, une alarme a pu passer inapercue : verifier les zones et l'etat des detecteurs.",
      openIncidents > 0 ? `${openIncidents} incident(s) restent ouverts.` : '',
      deps.publicUrl ? `Ouvrir le PSIM : ${deps.publicUrl}` : '',
    ].filter(Boolean).join('\n');
    return dispatch({ kind: 'restart', incidentId: null, subject: `[PSIM] ${KIND_TITLE.restart} - ${minutes(gap.durationMs)}`, text, data: { from: gap.from, to: gap.to, durationS: Math.round(gap.durationMs / 1000), clean: gap.clean, openIncidents } }, [1]);
  }

  /**
   * Action de securite sur un compte (double authentification activee ou retiree, compte cree, mot de passe reinitialise...).
   * Personne ne doit pouvoir prendre un compte en main sans que quelqu'un d'autre le sache. Niveau 1.
   */
  function notifySecurity(actor: string, action: string, details: string): Promise<void> {
    const label: Record<string, string> = {
      totp_enabled: 'double authentification ACTIVEE',
      totp_disabled: 'double authentification DESACTIVEE',
      totp_reset: 'double authentification REINITIALISEE par un administrateur',
      recovery_code_used: 'code de secours UTILISE pour se connecter',
      user_created: 'compte CREE',
      user_updated: 'compte MODIFIE (role, statut)',
      user_deleted: 'compte SUPPRIME',
      password_reset: 'mot de passe REINITIALISE par un administrateur',
    };
    const text = [`${label[action] ?? action} - par ${actor}`, details ? `Detail : ${details}` : '', "Si ce n'est pas attendu, traiter comme un incident de securite : verifier le journal et les comptes.", deps.publicUrl ? `Ouvrir le PSIM : ${deps.publicUrl}` : ''].filter(Boolean).join('\n');
    return dispatch({ kind: 'security', incidentId: null, subject: `[PSIM] ${KIND_TITLE.security} - ${label[action] ?? action}`, text, data: { action, actor } }, [1]);
  }

  /** Le journal ne passe plus la verification d'integrite : quelqu'un a modifie ou supprime des entrees. Niveaux 1 et 2. */
  function notifyIntegrity(problems: { id: number; reason: string }[]): Promise<void> {
    const text = [
      "La verification d'integrite du journal a detecte une alteration : des entrees ont ete modifiees, supprimees ou inserees en dehors du PSIM.",
      ...problems.slice(0, 5).map((p) => `- entree n°${p.id} : ${p.reason}`),
      problems.length > 5 ? `(et ${problems.length - 5} autre(s))` : '',
      "A traiter comme un incident de securite : ne rien modifier, conserver une copie de la base, comparer avec les ancres des rapports et des sauvegardes (npm run verify-journal).",
      deps.publicUrl ? `Ouvrir le PSIM : ${deps.publicUrl}` : '',
    ].filter(Boolean).join('\n');
    return dispatch({ kind: 'integrity', incidentId: null, subject: `[PSIM] ${KIND_TITLE.integrity}`, text, data: { problems: problems.slice(0, 10) } }, [1, 2]);
  }

  /** Images prises a l'etape `kind`, envoyees en complement (apres le texte, qui part sans attendre). */
  async function sendImages(incidentId: number, kind: 'opened' | 'escalated' | 'confirmed'): Promise<void> {
    if (!deps.readSnapshot) return;
    const incident = engine.incidentView(incidentId);
    const images: ImageAttachment[] = [];
    for (const shot of incident.snapshots.filter((s) => s.reason === kind)) {
      const data = deps.readSnapshot(shot.id);
      if (data) images.push({ caption: `${engine.getDevice(shot.cameraId)?.name ?? shot.cameraId} - ${new Date(shot.takenAt).toLocaleTimeString('fr-FR')}`, data });
    }
    if (images.length === 0) return;
    const message = incidentMessage(incident, kind);
    const jobs: Promise<unknown>[] = [];
    const scope = effectiveScope(1, scopeOf(message), message); // les memes destinataires que le texte
    for (const channel of channels) {
      if (!channel.sendImages) continue;
      for (const recipient of channel.recipients(1, scope, kind)) {
        jobs.push(deliver(channel, recipient, { ...message, kind }, 1, (c, r) => c.sendImages!(message, r, images)));
      }
    }
    await Promise.all(jobs);
  }

  /** Escalade : a appeler regulierement (une fois par seconde). */
  function tick(): void {
    if (deps.escalateAfterMs <= 0 || !hasRecipients(2)) return;
    const t = now();
    const ids = db.prepare("SELECT id FROM incident WHERE status = 'open'").all() as { id: number }[];
    for (const { id } of ids) {
      const last = (
        db
          .prepare("SELECT MAX(ts) AS t FROM audit_log WHERE incident_id = ? AND action IN ('incident_opened', 'incident_escalated', 'incident_confirmed', 'incident_retriggered')")
          .get(id) as { t: number | null }
      ).t;
      if (last === null || t - last < deps.escalateAfterMs) continue;

      // Les « tours » d'escalade sont materialises par des lignes-repere (canal 'round') : ecrites AVANT
      // l'envoi asynchrone, elles empechent tout double envoi meme si le controle repasse.
      const first = db
        .prepare("SELECT created_at FROM notification_log WHERE incident_id = ? AND channel = 'round' AND kind = 'unacked' AND created_at >= ? LIMIT 1")
        .get(id, last) as { created_at: number } | undefined;
      let round: 'unacked' | 'reminder' | null = null;
      if (!first) round = 'unacked';
      else {
        const rem = db
          .prepare("SELECT COUNT(*) AS n, MAX(created_at) AS m FROM notification_log WHERE incident_id = ? AND channel = 'round' AND kind = 'reminder' AND created_at >= ?")
          .get(id, last) as { n: number; m: number | null };
        if (rem.n < deps.maxReminders && t - (rem.m ?? first.created_at) >= deps.reminderMs) round = 'reminder';
      }
      if (!round) continue;

      db.prepare("INSERT INTO notification_log (incident_id, kind, channel, recipient, level, status, attempts, created_at) VALUES (?, ?, 'round', '-', 0, 'marker', 0, ?)").run(id, round, t);
      engine.audit('systeme', round === 'unacked' ? 'notification_escalated' : 'notification_reminder', {
        incidentId: id,
        details: round === 'unacked' ? `non acquittee depuis ${minutes(t - last)} : niveau 2 prevenu` : `rappel, toujours non acquittee depuis ${minutes(t - last)}`,
      });
      void dispatch(incidentMessage(engine.incidentView(id), round, t - last), round === 'unacked' ? [2] : [1, 2]);
    }
  }

  /** Message de test immediat (une seule tentative) vers tous les destinataires des deux niveaux. */
  async function test(): Promise<{ channel: string; recipient: string; level: Level; ok: boolean; error: string | null }[]> {
    const message: Message = {
      kind: 'test',
      incidentId: null,
      subject: '[PSIM] MESSAGE DE TEST',
      text: `Ceci est un message de test du PSIM, envoye a ${new Date(now()).toLocaleTimeString('fr-FR')}. Aucune action n'est requise.`,
      data: {},
    };
    const results: { channel: string; recipient: string; level: Level; ok: boolean; error: string | null }[] = [];
    await Promise.all(
      channels.flatMap((channel) =>
        ([1, 2] as Level[]).flatMap((level) =>
          channel.recipients(level).map(async (recipient) => {
            const r = await deliver(channel, recipient, message, level, undefined, [0]);
            results.push({ channel: channel.label, recipient: channel.mask(recipient), level, ok: r.ok, error: r.error });
          }),
        ),
      ),
    );
    return results;
  }

  function status() {
    const since = now() - 24 * 3_600_000;
    return {
      escalateAfterS: Math.round(deps.escalateAfterMs / 1000),
      reminderS: Math.round(deps.reminderMs / 1000),
      maxReminders: deps.maxReminders,
      channels: channels.map((c) => ({ id: c.id, label: c.label, level1: c.recipients(1).length, level2: c.recipients(2).length })),
      /** Canaux qui ont au moins un destinataire (ceux qui previennent reellement quelqu'un). */
      activeChannels: channels.filter((c) => c.recipients(1).length + c.recipients(2).length > 0).length,
      /**
       * Zones de detecteurs sans destinataire de niveau 1 qui leur soit propre (tous limites a d'autres zones) : leurs alarmes
       * partiraient a TOUS les destinataires de niveau 1 (repli), pas a la bonne personne.
       */
      uncoveredZones: hasRecipients(1)
        ? (db.prepare("SELECT DISTINCT zone FROM device WHERE kind = 'detector' AND zone <> '' ORDER BY zone").all() as { zone: string }[])
            .map((r) => r.zone)
            .filter((zone) => effectiveScope(1, { zone }) === undefined)
        : [],
      /** Aucun destinataire « toutes les alarmes » : messages generaux (redemarrage, securite, journal) et detecteurs sans zone partiraient a tous. */
      generalFallback: hasRecipients(1) && effectiveScope(1, { zone: null }) === undefined,
      sentLast24h: (db.prepare("SELECT COUNT(*) AS n FROM notification_log WHERE channel <> 'round' AND status = 'sent' AND created_at >= ?").get(since) as { n: number }).n,
      failedLast24h: (db.prepare("SELECT COUNT(*) AS n FROM notification_log WHERE channel <> 'round' AND status = 'failed' AND created_at >= ?").get(since) as { n: number }).n,
      recent: (
        db
          .prepare("SELECT incident_id, kind, channel, recipient, level, status, error, created_at FROM notification_log WHERE channel <> 'round' ORDER BY id DESC LIMIT 20")
          .all() as Record<string, unknown>[]
      ).map((r) => ({ incidentId: r.incident_id, kind: r.kind, channel: r.channel, recipient: r.recipient, level: r.level, status: r.status, error: r.error, at: r.created_at })),
    };
  }

  return { notifyIncident, notifySilent, notifyRestart, notifyIntegrity, notifySecurity, sendImages, tick, test, status };
}

export type Notifier = ReturnType<typeof createNotifier>;
