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

## 5. Ecran

Rondes, onglet **Montres** (web/watches-admin.js) : liste (en ligne, batterie, dernier point avec lien OpenStreetMap, dernier SOS), montres detectees non enrolees avec bouton « Enroler », retrait. Operateur : lecture seule. Seul le dernier point est conserve, pas d'historique.

## 6. Relais par VPS (la box est derrière le CGNAT de l'opérateur)

Constat du 20/10/2026 : l'adresse WAN de la box est privée (10.179.170.13) : aucune redirection de port ne peut marcher.
Solution : la montre vise le VPS `alliance` (147.93.44.169, port 9030) ; ce PC ouvre un tunnel SSH SORTANT vers lui.

```
montre --4G--> VPS 147.93.44.169:9030 ==tunnel SSH== ce PC 127.0.0.1:9030 (PSIM)
```

- **VPS** (une fois, avec sudo) : `scripts/vps-watch-setup.sh` crée le compte `psimwatch` (sans shell, une clé, seule la redirection du
  port 9030 permise) dans un fichier `sshd_config.d/50-psim-watch.conf` et ouvre 9030/tcp dans ufw. Le durcissement général de sshd
  (`AllowTcpForwarding no`) n'est pas modifié. Retrait indiqué à la fin du script.
- **PC** : `scripts/watch-tunnel.ps1 -Action Install` (PowerShell administrateur, une fois) : tâche « PSIM-montres-tunnel » au
  démarrage, relance du tunnel s'il tombe. Clé : `secrets/watch-tunnel` (jamais versionnée). Journal : `data-prod/watch-tunnel.log`.
- **SMS à la montre** : `pw,123456,ip,147.93.44.169,9030#`.
- Le tunnel est en clair côté montre (le protocole de la montre n'a pas de chiffrement) : seul l'IMEI identifie la montre.
