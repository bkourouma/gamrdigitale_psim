/**
 * Limiteur de debit en memoire : au plus `max` passages par cle et par fenetre. Un compteur par cle (pas une liste de
 * dates) et un nombre de cles borne : un flot d'adresses differentes ne fait pas grossir la memoire, il chasse les
 * fenetres les plus anciennes.
 */
export interface RateLimiter {
  /** Compte un passage. 0 : autorise ; sinon, le nombre de millisecondes a attendre. */
  hit: (key: string, now: number) => number;
  size: () => number;
}

export function createRateLimiter(max: number, windowMs = 60_000, maxKeys = 5000): RateLimiter {
  // Ordre d'insertion = ordre d'ouverture des fenetres : la premiere cle est toujours la plus ancienne.
  const windows = new Map<string, { start: number; count: number }>();
  return {
    hit(key, now) {
      let w = windows.get(key);
      if (!w || now - w.start >= windowMs || now < w.start) {
        windows.delete(key);
        w = { start: now, count: 0 };
        windows.set(key, w);
        if (windows.size > maxKeys) windows.delete(windows.keys().next().value!);
      }
      if (w.count >= max) return w.start + windowMs - now;
      w.count++;
      return 0;
    },
    size: () => windows.size,
  };
}

/**
 * Cle d'une adresse : une IPv4 telle quelle (meme ecrite ::ffff:a.b.c.d), une IPv6 par son reseau /64, car un seul abonne
 * dispose de toutes les adresses de son /64. Tronquee : l'adresse peut venir d'un en-tete.
 */
export function addressKey(ip: string | undefined): string {
  if (!ip) return '?';
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const text = ip.slice(0, 64);
  if (!text.includes(':')) return text;
  const [head, tail] = text.toLowerCase().split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = tail === undefined ? 0 : Math.max(0, 8 - left.length - right.length);
  const groups = [...left, ...Array<string>(zeros).fill('0'), ...right];
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}
