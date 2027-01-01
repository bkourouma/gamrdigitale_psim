/**
 * Protocole du relais des confirmations d'alarme, partage entre le portail et le PSIM pour que les deux cotes ne puissent
 * pas diverger. Ne depend que de node:crypto. Format, vecteurs de test et regles : docs/PORTAIL.md.
 *
 * Deux secrets differents, a dessein :
 *   - le JETON prouve au portail que l'appareil a ete declare par le site (derive de la cle du site) ;
 *   - la SIGNATURE prouve au PSIM que c'est bien cet appareil qui confirme cet incident (derivee de la cle de l'appareil).
 *     Le portail ne peut ni la verifier ni la fabriquer : un portail compromis ne peut pas acquitter une alarme.
 *
 * Les identifiants sont des entiers positifs : leur forme decimale sans zero de tete est celle du jeton et de la signature.
 */
import { createHash, createHmac } from 'node:crypto';

export const RELAY_ACK_PATH = '/api/relay/ack';
export const RELAY_PULL_PATH = '/api/relay/pull';
export const RELAY_TOKEN_HEADER = 'x-relay-token';
/** Une confirmation plus ancienne (d'apres son horodatage `ts`) n'est plus ni acceptee, ni remise au PSIM. */
export const RELAY_ACK_TTL_MS = 24 * 3_600_000;
/** Nombre maximal d'identifiants dans `done` : au-dela, le PSIM doit decouper. */
export const RELAY_MAX_DONE = 500;

/** Jeton d'un appareil. `siteKey` : la CHAINE hexadecimale de la cle du site (PSIM_PORTAL_KEY), comme pour signer un envoi. */
export function relayToken(siteKey: string, siteId: string, deviceId: number): string {
  return createHmac('sha256', siteKey).update(`relay\n${siteId}\n${deviceId}`).digest('hex');
}

/** SHA-256 de la cle d'appareil, en hexadecimal minuscule : c'est ce que le PSIM garde, jamais la cle elle-meme. */
export function deviceKeyHash(deviceKey: string): string {
  return createHash('sha256').update(deviceKey).digest('hex');
}

/** Signature d'une confirmation. La cle HMAC est le TEXTE de `keyHash` (64 caracteres ASCII), pas les 32 octets decodes. */
export function ackSignature(keyHash: string, siteId: string, deviceId: number, incidentId: number, ts: number): string {
  return createHmac('sha256', keyHash).update(`ack\n${siteId}\n${deviceId}\n${incidentId}\n${ts}`).digest('hex');
}
