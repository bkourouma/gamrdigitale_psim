# Montres connectées des agents (position GPS et SOS)

Statut : récepteur et enrôlement faits et testés avec des trames simulées. **Jamais essayé avec une vraie montre** : voir § 4.

## 1. Principe

Les montres « SeTracker / Dowear » (oteeto KS1 et clones) ouvrent une connexion TCP vers un serveur dont l'adresse leur est donnée
par SMS. Le PSIM écoute sur `PSIM_WATCH_PORT` (0 = désactivé, par défaut) et `PSIM_WATCH_HOST` (`0.0.0.0` par défaut).

Trame : `[FF*IMEI*LLLL*contenu]`, `LLLL` = longueur du contenu en hexadécimal. Contenus gérés :

| Contenu | Rôle | Réponse |
|---|---|---|
| `LK,…` | battement (batterie dans le 4e champ) | `LK` |
| `UD` / `UD2,date,heure,A\|V,lat,N\|S,lon,E\|W,…,batterie,…,état` | position | écho du mot |
| `AL,…` (même format) | alarme | écho du mot |

## 2. Règles

- Une montre est **enrôlée** (IMEI + agent) par un administrateur : `POST /api/watches {imei, label, username}`,
  `GET /api/watches` (admin + opérateur), `DELETE /api/watches/:imei`. Un IMEI inconnu n'obtient aucune réponse.
- L'IMEI n'est pas un secret : n'ouvrir le port qu'aux montres (pare-feu, APN privé de l'opérateur).
- Seul le **dernier point GPS valide** est gardé (`A`), jamais l'historique des déplacements. Une montre muette depuis 10 min est « hors ligne ».
- Une alarme `AL` devient un **SOS d'agent** (même circuit que l'application : incident `A-<agent>`, visible de tous les agents en
  service), avec le texte « Agent X (montre Y), dernier point …, GPS lat,lon (il y a n min) ». Alarme répétée = un seul SOS par
  tranche de 2 min. Si l'enregistrement échoue, aucune réponse n'est renvoyée : la montre recommence.
- Une alarme de pile faible, de zone ou de retrait seule n'est pas un SOS ; une alarme **sans cause connue** en est un (mieux vaut une fausse alerte qu'un SOS perdu).

## 3. Essai sans montre

```
PSIM_WATCH_PORT=9030 npm start        # puis enrôler la montre dans l'API
node scripts/sim-watch.ts 127.0.0.1 9030 8800000015 sos
```

## 4. À faire avec la vraie montre (non vérifié)

1. Lire l'IMEI (menu de la montre ou dos) et l'enrôler.
2. Mettre une carte SIM nano avec données, puis envoyer à la montre par SMS la commande de serveur de cette famille de montres
   (souvent `pw,123456,ip,<adresse>,<port>#`, code d'accès par défaut `123456`) ; la montre ne vise sinon que le serveur du fabricant.
3. Contrôler avec `GET /api/watches` : « en ligne », batterie, position.
4. Appui long sur la touche SOS : vérifier l'incident. **Le bit SOS (`0x10000` de l'état) et l'adresse du serveur sont tirés de la
   documentation générale du protocole, pas du manuel de la KS1** ; si l'alarme n'a pas ce format, regarder la trame brute (journal
   `[watches]`) et corriger `STATUS_SOS` dans `server/watches.ts`.
5. Le PSIM doit être joignable depuis Internet (IP publique ou redirection de port) : la montre passe par le réseau mobile, pas par le Wi‑Fi du site.

## 5. Pas encore fait

Affichage des montres dans l'interface (liste, carte), enrôlement par écran : pour l'instant API seulement.
