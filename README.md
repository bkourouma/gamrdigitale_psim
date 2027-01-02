# GAMRdigitale PSIM — MVP incendie + vidéosurveillance

Un seul scénario, de bout en bout : **un détecteur incendie déclenche → l'opérateur voit l'alarme sur le plan → les caméras liées s'affichent automatiquement → il acquitte, puis qualifie l'incident (feu confirmé / fausse alarme) → tout est écrit dans un journal.**

Hors périmètre volontairement : contrôle d'accès, intrusion, IoT, GPS, scoring de risque, tableau de bord décisionnel, SIEM.

> Le **suivi à distance pour les clients** (état des sites, temps d'arrêt, incidents, plusieurs sites) est un composant séparé du PSIM : voir [docs/PORTAIL.md](docs/PORTAIL.md).

> Le PSIM **supervise** l'incendie, il ne remplace pas la centrale de détection incendie certifiée.
> Ce MVP lit des états et n'envoie **aucune commande** vers le système incendie.

## Démarrer

Prérequis : Node.js 24 ou plus.

```bash
npm install
cp .env.example .env     # puis changer les mots de passe
npm start
```

Ouvrir http://127.0.0.1:3033. Comptes : `admin` (administrateur) et `operateur` (opérateur) ; leurs mots de passe sont ceux de `.env` (valeurs de développement dans `.env.example`).

## Démonstration complète en une commande

```bash
npm run demo
```

Cette commande lance tout l'environnement de test, sans aucun équipement :

- **MediaMTX** (serveur RTSP open source), installé automatiquement au premier lancement dans `tools/` (version épinglée, empreinte SHA-256 vérifiée) ;
- **5 caméras RTSP simulées** (C-01 à C-05) qui publient une vraie vidéo H.264, avec fumée et flammes pilotées en direct ;
- **4 faux appareils ONVIF** (ports 8801 à 8804, pour C-01 à C-04) : la 5e caméra reste en RTSP direct, pour montrer les deux chemins ;
- **le PSIM**, sur une base vierge `data-demo/` (recréée à chaque lancement : votre `data/` n'est jamais touché), configuré pour lire ces caméras comme de vraies caméras, avec identifiants ;
- **les détecteurs**, qui publient sur MQTT comme de vrais équipements, avec un signal de vie toutes les 8 secondes (la surveillance des détecteurs muets est active, à 30 s).

La démo applique ces règles avec des délais raccourcis (persistance 25 s au lieu de 120 s). Le PSIM de démonstration est sur http://127.0.0.1:3034 (broker MQTT sur 1884, RTSP sur 8554) : il peut tourner en même temps que votre installation habituelle. Sur la page de connexion, cliquer sur « Administrateur » ou « Opérateur » remplit les champs. Les identifiants de lecture des caméras (générés au hasard à chaque lancement) sont affichés dans le terminal : vous pouvez les saisir à la main dans *Source vidéo* pour essayer le formulaire.

Scénarios (menu dans le terminal : taper le numéro, `r` pour tout remettre au calme, `a` pour le mode automatique, `q` pour quitter) :

| # | Scénario | Ce qu'il montre |
|---|---|---|
| 1 | `fausse-alarme-vapeur` | Un détecteur se déclenche alors que la caméra ne montre que de la vapeur : à qualifier « fausse alarme » |
| 2 | `incendie-atelier` | Préalarme, alarme, flammes à l'atelier, puis propagation à l'entrepôt : deux incidents critiques |
| 3 | `surchauffe-serveurs` | Alarme immédiate en salle serveurs, sans préalarme |
| 4 | `defaut-detecteur` | Défaut technique : le statut change, aucun incident n'est créé |
| 5 | `detecteur-muet` | Un détecteur cesse d'émettre sans rien annoncer : le PSIM le déclare hors ligne de lui-même, compteur « hors service » en haut de l'écran |
| 6 | `confirmation-croisee` | Deux détecteurs voisins (couloir, bureaux) se confirment mutuellement |
| 7 | `detecteur-hors-ligne` | Un détecteur annonce lui-même qu'il est hors ligne |
| 8 | `intrusion-nuit` | Mouvement détecté à l'accueil la nuit : incident d'intrusion avec l'image de la caméra |
| 9 | `porte-forcee` | Porte de service restée ouverte (avertissement), puis forcée (critique) |
| 10 | `derive-temperature` | La température de la salle serveurs franchit les seuils de préalarme (30 °C) puis d'alarme (38 °C) |
| 11 | `fuite-eau` | Fuite d'eau détectée au stockage |

Options : `npm run demo -- --no-onvif` (toutes les caméras en RTSP direct), `--auto` (enchaîne les scénarios en boucle, pour une présentation), `--scenario=incendie-atelier` (lance un scénario au démarrage), `--speed=2` (deux fois plus vite), `--duration=120` (s'arrête seul après 120 s). `Ctrl+C` arrête tout proprement.

> **Attention au son** : tant qu'un incident n'est pas acquitté, l'interface émet une alerte sonore. Fermez l'onglet ou utilisez le bouton « Son activé » (en bas du menu) avant de lancer une démo dans un lieu calme.

### Ce que valident les faux appareils ONVIF

Chaque faux appareil (`scripts/demo/onvif-device.ts`) se comporte comme une caméra réelle sur les points qui comptent pour le PSIM :

- il **exige une authentification** WS-Security et refuse un mauvais identifiant (essayez de changer le mot de passe dans *Source vidéo* : le message « Identifiants refusés » s'affiche) ;
- il propose **deux profils** : un principal lourd (H.265 4K, volontairement sans flux) et un secondaire léger (H.264) : le PSIM doit choisir le second ;
- il annonce une **adresse RTSP interne fausse** (10.255.255.1), défaut fréquent sur le terrain : le PSIM doit l'ignorer et utiliser l'adresse saisie ;
- il **n'implémente pas `GetServices`**, comme beaucoup de caméras anciennes : le PSIM doit se rabattre sur `GetCapabilities` ;
- il répond à la **recherche réseau** (bouton « Rechercher sur le réseau » : 4 caméras doivent apparaître). Cette recherche utilise la multidiffusion UDP : si votre pare-feu la bloque, la démo l'indique et la saisie manuelle reste possible.

Limite : ces appareils valident le dialogue tel que **nous** comprenons ONVIF, pas la conformité complète à la norme. Une vraie caméra peut encore réserver des surprises (autre structure de profils, authentification HTTP Digest, horloge décalée, H.265 seul…).

### Sans la démo complète

- Depuis l'interface (compte admin) : menu **Administration → Simulateur**, boutons Préalarme / Alarme / Défaut / Normal.
- Ou en ligne de commande, comme un vrai détecteur qui publie sur MQTT :

```bash
npm run sim -- D-04 alarm
npm run sim -- D-04 normal
```

Un incident ne peut être clôturé qu'une fois le détecteur revenu à la normale (comme un reset de centrale). Exception : si le détecteur reste bloqué en alarme (capteur débranché, liaison perdue), un **administrateur** peut utiliser **« Clôture forcée »** sur une alarme acquittée, avec un commentaire obligatoire ; le journal garde une ligne « Clôture forcée » (nom, motif, depuis quand le détecteur est en alarme). L'état du détecteur ne change pas, et une nouvelle alarme de sa part ouvre un nouvel incident.

## Se repérer dans l'interface

- **Un menu par activité**, à gauche : *Surveillance*, *Alarmes*, *Caméras*, *Armement* (s'il existe des zones d'intrusion), *Risques*, *Rapports*, *Journal*. L'administrateur voit en plus le groupe **Administration** : *Équipements et plan*, *Personnes prévenues*, *Utilisateurs*, *Système* (et *Simulateur* quand il est actif).
- **En alarme, le cadre de l'écran devient rouge et pulse**, jusqu'à ce que l'alarme soit acquittée.
- **La jauge GAMR**, sous le menu, donne l'indice de sécurité du site, de 1 à 60 : *Faible* jusqu'à 8, *Modéré* jusqu'à 20, *Élevé* jusqu'à 36, *Critique* jusqu'à 60. Un clic ouvre *Risques*.
- **Thème** : en bas du menu, le bouton passe de *Jour* à *Nuit* puis *Automatique* (suit le réglage de l'ordinateur). À côté : le son, *Mon compte* (clic sur son nom) et la déconnexion.
- **Sur téléphone**, une barre d'onglets en bas donne *Surveillance*, *Alarmes*, *Caméras*, *Risques* ; *Menu* ouvre tout le reste.
- **Logo et charte graphique** : dans [docs/marque/](docs/marque/).

## Comptes, accès et double authentification

**Qui peut faire quoi.** Deux rôles : **opérateur** (supervise, acquitte, qualifie les incidents, consulte les risques) et **administrateur** (tout, plus la configuration). Un administrateur gère les comptes dans le menu **Administration → Utilisateurs** : créer, changer le rôle, désactiver, réinitialiser un mot de passe ou la 2FA, supprimer.

**Garde-fous**
- On ne peut **jamais retirer le dernier administrateur actif** (suppression, désactivation, rétrogradation), ni se désactiver ou se supprimer soi-même. Les modifications demandées ensemble sont appliquées en bloc ou pas du tout.
- **Un redémarrage du PSIM ne déconnecte personne** (mise à jour, plantage, coupure) : l'écran d'un opérateur revient seul. Les sessions (12 h) sont gardées en base sous forme d'**empreinte SHA-256** du jeton : le jeton n'existe que dans le cookie du navigateur, une copie de la base ou d'une sauvegarde ne permet pas de se connecter. Expiration, déconnexion et fermeture des sessions d'un compte effacent aussi l'empreinte.
- **Tout changement coupe les sessions immédiatement** : mot de passe, rôle, désactivation, suppression. Le PSIM vérifie le compte à chaque requête ; le rôle vient de la base, jamais du jeton. Cela vaut aussi pour `npm run set-password`.
- Un compte **créé** ou dont le mot de passe est **réinitialisé** par un administrateur doit changer son mot de passe à la première connexion : sa session est « restreinte » (rien d'autre n'est accessible, ni le temps réel, ni l'API).
- Mots de passe : 12 caractères minimum, ni de démonstration, ni contenant l'identifiant. Stockés avec scrypt.
- Limitation des essais **par adresse et par compte** (5 échecs par minute), connexions refusées journalisées (jamais le mot de passe).

**Double authentification (TOTP, RFC 6238)** : compatible Google Authenticator, Microsoft Authenticator, Aegis, FreeOTP, 1Password… Chaque utilisateur l'active dans **Mon compte** (clic sur son nom, en bas du menu) : QR code, saisie d'un premier code de vérification, puis **8 codes de secours à usage unique** à conserver.
- La connexion se fait **en deux étapes** : le mot de passe seul ne donne **aucune session**. Le code est valable 30 s (tolérance d'une fenêtre), **jamais rejouable** ; 5 essais maximum par connexion.
- Le secret est **chiffré en base** ; les codes de secours ne sont stockés que sous forme d'empreinte.
- **Téléphone perdu** : un code de secours, ou un administrateur qui **réinitialise la 2FA** du compte (ses sessions sont fermées).
- **`PSIM_REQUIRE_2FA`** : `none`, `admin` ou `all`. **Par défaut : `admin` en production** (un administrateur doit l'activer avant de pouvoir faire quoi que ce soit), `none` ailleurs. Un compte soumis à cette règle ne peut pas la désactiver.

**Destinataires de notification** : en administrateur, le menu **Administration → Personnes prévenues** permet d'ajouter, de désactiver, de changer de niveau et de retirer des destinataires (e-mail, Telegram, webhook) **sans redémarrer** ; ils s'ajoutent à ceux du `.env`, affichés en lecture seule. Les adresses sont validées (injection d'en-tête e-mail refusée), l'adresse complète d'un webhook n'est jamais renvoyée à l'écran (elle peut contenir un jeton), et un canal dont le secret n'est pas dans le `.env` (SMTP, jeton Telegram) ne peut pas recevoir de destinataire.

**Limites** : pas d'envoi de lien d'invitation ni de réinitialisation par e-mail (l'administrateur communique le mot de passe temporaire par un canal sûr) ; pas de SSO ni d'annuaire (LDAP, Active Directory) ; deux rôles seulement ; les sessions sont en mémoire (un redémarrage déconnecte tout le monde).

## Mise en production

Tout ce qui précède fonctionne en développement avec des valeurs de démonstration. **En production, le PSIM refuse de démarrer s'il est mal configuré.** Procédure complète :

**1. Configurer** : copier `.env.example` en `.env` et y mettre au minimum

```
PSIM_ENV=production
PSIM_ADMIN_PASSWORD=...            # 12 caractères minimum, ni identiques ni de démonstration
PSIM_OPERATOR_PASSWORD=...
PSIM_MQTT_PASSWORD=...
PSIM_HOST=0.0.0.0                  # seulement si le PSIM doit être joint depuis le réseau (alors HTTPS obligatoire)
PSIM_TLS_CERT=...  PSIM_TLS_KEY=...
PSIM_PUBLIC_URL=https://psim.exemple.fr
```

Puis les notifications (voir plus haut) et, si des détecteurs distants publient sur le broker, `PSIM_MQTT_HOST=0.0.0.0` **avec** `PSIM_MQTT_TLS_CERT/KEY` (le broker reste **local par défaut**, même si l'interface web est ouverte au réseau ; en production, un broker ouvert sans TLS est **refusé**, sauf `PSIM_MQTT_ALLOW_PLAINTEXT=1` sur un réseau dédié aux détecteurs). **`npm run check-config`** donne le verdict sans démarrer le PSIM (avec `PSIM_ENV=production` dans le `.env`, le même que celui du démarrage).

**2. Ce que le PSIM refuse en production** (erreurs bloquantes, code de sortie 1) : mots de passe de démonstration, trop courts (< 12 caractères) ou identiques ; simulateur actif (il permet de fabriquer de fausses alarmes : désactivé par défaut en production) ; comptes cliquables sur la page de connexion ; interface ouverte au réseau **sans HTTPS** (ni proxy HTTPS). Il **avertit** pour : MQTT sans TLS sur le réseau, aucun canal de notification, aucun destinataire de niveau 2, surveillance des détecteurs muets coupée, sauvegarde automatique coupée.

**3. HTTPS** : fournir `PSIM_TLS_CERT` et `PSIM_TLS_KEY` (fichiers PEM, TLS 1.2 minimum). Le cookie de session devient `Secure` et l'en-tête HSTS est envoyé. `PSIM_HTTP_REDIRECT_PORT=80` ajoute un port HTTP qui redirige vers HTTPS. Pour un réseau interne sans certificat d'autorité, **`npm run make-cert -- psim.local 192.168.1.10`** génère dans `data/tls/` une petite autorité locale et le certificat du serveur qu'elle signe (OpenSSL requis, livré avec Git for Windows) ; les navigateurs afficheront un avertissement tant que le certificat de l'autorité (`/api/agent-cert`) n'est pas installé sur les postes (une seule fois par poste ; `--autosigne` pour l'ancien certificat unique). Derrière un proxy HTTPS (IIS, nginx, Caddy), mettre `PSIM_TRUST_PROXY=1` et `PSIM_COOKIE_SECURE=1`.

**4. Démarrage automatique et reprise après panne (Windows)** : dans un PowerShell **ouvert en administrateur**, depuis le dossier du projet :

```powershell
.\scripts\windows-service.ps1 -Action Install -WhatIf   # voir ce qui serait fait, sans rien modifier
.\scripts\windows-service.ps1 -Action Install            # installe et démarre
.\scripts\windows-service.ps1 -Action Status
```

Cela crée deux tâches planifiées (sans logiciel supplémentaire) : **`PSIM`** lance au démarrage de la machine le **superviseur** (`scripts/supervise.ts`), qui démarre le PSIM et le **relance en quelques secondes** s'il s'arrête (plantage, processus tué) ou se bloque (le « redémarrer si la tâche échoue » de Windows, lui, ne relance pas un programme qui s'arrête après avoir démarré) ; **`PSIM-healthcheck`** interroge `/healthz` chaque minute et, après 3 échecs consécutifs, arrête un PSIM *bloqué*, et relance la tâche `PSIM` si plus rien ne tourne (superviseur compris). Sur un poste d'un seul utilisateur, **`-Background`** (avec `-EnvFile .env.production` si besoin ; PowerShell en administrateur, une seule fois) fait tourner le PSIM **sous votre compte, sans fenêtre et même sans session ouverte** : fermer une fenêtre ou se déconnecter ne l'arrête plus. `-Action Restart` arrête proprement (superviseur, PSIM, ffmpeg) puis relance ; `-Action Status` indique aussi le compte, le mode et si le PSIM tourne. Le mode `-AtLogon` (fenêtre visible, ouverture de session) est réservé aux essais. Pour un compte de service dédié : `-User DOMAINE\psim`. Linux : `deploy/psim.service` (systemd). Les journaux vont dans `data/logs/psim.log` (rotation 5 × 5 Mo).

**5. Sauvegardes** : automatiques toutes les 24 h en production (`PSIM_BACKUP_EVERY_H`, 14 conservées, dossier `PSIM_BACKUP_DIR`), ou à la demande : `npm run backup`, ou menu **Administration → Système → Sauvegarder maintenant**. Une sauvegarde contient la base (copie cohérente faite à chaud), les plans et les images d'incident, avec l'empreinte SHA-256 de chaque fichier, vérifiée à la création et avant toute restauration.
- **La clé de chiffrement des mots de passe de caméras (`data/secret.key`) n'est pas incluse** (la ranger avec la base annulerait l'intérêt de la chiffrer) : conservez-la dans un coffre. `--with-key` l'inclut si vous le décidez.
- **Une sauvegarde sur le même disque ne protège pas d'une panne de disque** : copiez le dossier ailleurs (disque externe, réseau) ou pointez `PSIM_BACKUP_DIR` vers un autre volume.
- **Restaurer** (PSIM arrêté) : `npm run restore -- backups/psim-AAAAMMJJ-HHMMSS` montre ce qui serait fait ; ajoutez `--yes` pour restaurer. L'ancien dossier de données est **mis de côté** (`data.before-restore-…`), jamais supprimé. **Essayez une restauration sur une machine de test avant d'en avoir besoin.**
- Un **verrou d'instance unique** (`data/psim.lock`) empêche de lancer deux PSIM sur la même base, et la restauration de s'exécuter pendant qu'il tourne.

**0. Installation guidée** : `npm run init-production -- --host <nom> --host <ip>` prépare `.env.production` (mots de passe aléatoires jamais affichés, certificat HTTPS, dossier de données séparé `data-prod`), sans rien démarrer ni installer ; voir docs/MISE-EN-SERVICE.md. En production, le PSIM crée un **site vide** : aucun détecteur de démonstration.

**6. Comptes** : les mots de passe de `.env` ne servent qu'à créer les deux comptes initiaux au premier démarrage (et seulement si le contrôle de démarrage est passé). Ensuite, tout se fait dans l'interface (voir « Comptes, accès et double authentification »), ou en ligne de commande : **`npm run set-password -- operateur`** (saisie masquée, 12 caractères minimum ; ses sessions ouvertes sont fermées immédiatement). **En production, la 2FA est imposée aux administrateurs par défaut** : prévoyez une application d'authentification avant la première connexion.

**7. Surveiller le PSIM lui-même** : `GET /healthz` (sans authentification, volontairement minimal : `ok` ou `degraded` avec la raison, code 200 ou 503) pour un superviseur externe ; en administrateur, le menu **Administration → Système** affiche la santé, l'espace disque, les passerelles MQTT, la dernière sauvegarde et la liste des avertissements, et un badge rouge apparaît en haut de l'écran en cas d'alerte critique (sauvegarde en échec ou trop ancienne, disque presque plein, santé dégradée).

**Limites** : un seul serveur (pas de haute disponibilité) ; une sauvegarde bloque très brièvement le PSIM (quelques centaines de ms pour une base de quelques dizaines de Mo) ; les scripts d'installation du service Windows ont été validés en simulation (`-WhatIf`) mais **pas installés réellement sur une machine** par l'auteur : essayez-les d'abord sur un poste de test.

## Sécurité : ce qui a été relu, corrigé, et ce qui reste

Le PSIM a fait l'objet d'une **relecture de sécurité indépendante** (trois relectures : authentification et sessions ; entrées, injections et réseau ; configuration, secrets et déploiement), chaque constat étant reproduit avant correction et couvert par un test sur un vrai serveur. Les points importants :

- **Arrêt à distance** (corrigé) : un en-tête `Origin: null`, un chemin invalide ou une trame WebSocket de plus de 1 Ko arrêtait tout le PSIM, sans authentification pour les deux premiers. Tout ce qui vient du réseau est désormais analysé sous `try/catch`, et les erreurs de prise ne sont plus fatales.
- **Sessions** : la connexion temps réel est revalidée à chaque événement et coupée dès que la session est révoquée (désactivation, mot de passe changé, déconnexion).
- **Connexion** : verrou par adresse **et** par compte (l'administrateur reste connectable depuis son adresse habituelle), limite **par compte** sur la 2FA (10 échecs / 10 min), verrouillages et échecs 2FA journalisés, mots de passe courants refusés, jamais de texte saisi dans le champ identifiant au journal.
- **Requêtes inter-sites** : toute requête qui modifie est refusée si son `Origin` diffère de l'hôte, ou si `Sec-Fetch-Site` est `cross-site` / `same-site`.
- **Broker MQTT** : plus aucun abonnement possible (hors compte principal sur le topic des détecteurs), messages `retained` supprimés, 1 Ko maximum, essais d'authentification limités par adresse, comparaisons en temps constant, **un compte par passerelle limité à ses détecteurs** (`PSIM_MQTT_GATEWAYS`, JSON : `[{"user":"gw1","password":"…12 car. min…","detectors":["D-*","A-01"]}]`). Sans cela, **n'importe quel équipement qui connaît le mot de passe partagé peut forger ou masquer l'alarme d'un autre** : à utiliser dès que plusieurs passerelles ou plusieurs fournisseurs publient.
- **Journal** : un équipement qui oscille ne remplit plus le disque (au-delà de 30 changements en 10 min, une seule ligne d'alerte) ; les numéros d'entrées doivent être consécutifs et la fin du journal ne peut plus être supprimée sans que ce soit vu, même sans ancre.
- **Démarrage** : `PSIM_ENV` inconnu (« Production », « prod ») et nombres invalides (`PSIM_BACKUP_KEEP=14d` supprimait **toutes** les sauvegardes) sont des erreurs de démarrage ; des **mots de passe de démonstration déjà stockés en base** (base de développement réutilisée) bloquent la production ; des mots de passe de démonstration sur un PSIM ouvert au réseau bloquent le démarrage même sans `PSIM_ENV=production` ; le PSIM crée un **site vide** en production.
- **Installation Windows** : `windows-service.ps1` **refuse** d'installer si le dossier du PSIM est modifiable par des utilisateurs ordinaires (un service SYSTEM exécuterait leur code : **c'est le cas de beaucoup de dossiers créés hors de `Program Files`, vérifiez le vôtre**), lit son fichier d'environnement en mode strict (`-EnvFile`, `.env.production`), et `deploy/psim.service` est durci. Un verrou laissé par une coupure de courant n'empêche plus le redémarrage.
- **E-mail** : STARTTLS est **obligatoire** (sauf relais interne explicitement en clair, `PSIM_SMTP_STARTTLS=0`) : sinon un intermédiaire pouvait obtenir le mot de passe SMTP.
- **Divers** : webhooks sans redirection et sans adresses de métadonnées, noms sans caractères de contrôle, opérateur ne lisant pas les détails de gestion (adresses de caméras, comptes, erreurs système), manifeste de sauvegarde limité aux fichiers attendus, 2FA toujours utilisable par code de secours si la clé de chiffrement est perdue, `npm run reset-2fa` et actions de sécurité notifiées, anti-CSRF, `Cache-Control: no-store` sur l'API.

**Limites connues, à connaître avant d'exposer le PSIM** :
- **Mots de passe de caméras dans la ligne de commande de ffmpeg** (`rtsp://user:mot-de-passe@…`) : lisibles par tout processus local (`ps`, WMI). Machine dédiée, comptes locaux de confiance ; sous Linux `ProtectProc=invisible` (déjà dans l'unité fournie).
- **Un seul jeton** pour l'entrée HTTP des équipements (`PSIM_INGEST_TOKEN`, sauf clés par équipement : `npm run device-key`) et, sans `PSIM_MQTT_GATEWAYS`, un seul mot de passe MQTT : l'équipement compromis peut parler au nom des autres. Pas de limitation de débit à l'entrée (l'oscillation est seulement contenue dans le journal).
- **Administrateur de confiance** : un administrateur peut viser des adresses internes (webhooks, caméras) ; un **opérateur peut désarmer une zone d'intrusion jusqu'à 24 h** (décision d'exploitation à valider avec le client).
- **Premier mot de passe** : pour un compte qui doit enrôler sa 2FA, le mot de passe seul suffit à l'enrôler ; l'action est notifiée, et `npm run reset-2fa` est le recours depuis la machine.
- **Données au repos** : sauvegardes, journaux et images ne sont pas chiffrés ; seule la clé est protégée par ACL. Codes de secours : 40 bits, hachés sans sel (la limitation d'essais en ligne les protège, pas une copie volée de la base).
- **Pas de step-up** : créer un administrateur ou réinitialiser une 2FA n'exige pas de ressaisir un mot de passe ; un cookie d'administrateur volé suffit.
- **HSTS d'un an** avec un certificat auto-signé de 825 jours : à l'expiration, les navigateurs interdisent de passer outre l'erreur. Prévoir le renouvellement.
- **Pas de test d'intrusion externe** : la relecture et l'**auto-test en boîte noire** (`test/e2e-attack.test.ts` : matrice d'autorisations de toutes les routes, fuzzing de chaque corps et paramètre, requêtes HTTP malformées, connexions lentes, rafales ; **aucune erreur interne ni plantage constatés**) sont faits par l'équipe qui a écrit le code, sur des instances jetables, pas par un tiers sur une installation réelle. Un cahier des charges prêt à remettre à un testeur est dans [docs/TEST-INTRUSION.md](docs/TEST-INTRUSION.md).

## Gestion des risques (indice par zone)

Le menu **Risques** (ou un clic sur la jauge GAMR) ouvre une vue qui répond à : *où le risque est-il le plus élevé, pourquoi, et que faire en premier ?* Tout utilisateur connecté la consulte ; seul l'administrateur évalue les zones.

**Indice de sécurité = Probabilité (1-3) × Vulnérabilité (1-4) × Répercussions (1-5), soit de 1 à 60**, calculé **par zone** (les zones sont celles des équipements du plan). Niveaux : Faible ≤ 8, Modéré ≤ 20, Élevé ≤ 36, Critique ≤ 60. L'indice du **site** est celui de sa **zone la plus exposée**.

| Composante | Saisie par l'évaluateur | Corrigée automatiquement par le PSIM |
|---|---|---|
| **Probabilité** (1 improbable, 2 possible, 3 probable) | note de base (environnement, activité) | +1 si 1 à 2 incendies **confirmés** dans la zone sur 180 jours, +2 si 3 ou plus (plafond 3). Une fausse alarme ne compte pas. |
| **Vulnérabilité** (1 bien défendu … 4 peu défendu) | 5 lignes de défense cochées : extincteurs, consignes, personnel formé, compartimentage, désenfumage (0-1 → 4, 2 → 3, 3-4 → 2, 5 → 1) | +1 par défaut constaté : aucun détecteur dans la zone, détecteur hors service ou en défaut, aucune caméra ne couvre la zone (plafond 4) |
| **Répercussions** (1 négligeable … 5 catastrophique) | trois notes : image, économie, humaines | **la plus grave des trois** : un risque humain n'est jamais dilué par un faible impact économique |

- **Chaque note se justifie** : « Voir le calcul » détaille les raisons (par exemple « +1 : détecteur hors service (D-07) »). L'indice réagit donc à l'état réel : un détecteur qui tombe en panne fait monter l'indice de sa zone, et il redescend à sa reprise.
- **Pas de chiffre inventé** : une zone non évaluée (nouvel équipement dans une nouvelle zone) apparaît **« À évaluer »**, sans note, avec une priorité de court terme. Une évaluation de plus de 12 mois est marquée **« à revoir »**.
- **Priorités d'action** en court, moyen et long terme (remettre en service un détecteur, couvrir une zone par une caméra, ajouter un détecteur voisin, lignes de défense manquantes, causes d'incendies répétés…). Chaque mesure chiffrable affiche son **gain** : la baisse d'indice attendue si elle est réalisée (`−12`).
- **Tendances** : un point par jour et par zone est conservé ; les courbes apparaissent au bout de quelques jours.
- Une **nouvelle alarme ramène automatiquement** l'opérateur sur l'écran de supervision : elle n'est jamais cachée derrière une autre vue.
- Réglages : `PSIM_RISK_FIRE_WINDOW_DAYS` (180), `PSIM_RISK_STALE_MONTHS` (12).

> **Cadre d'usage** : cette grille est un outil d'aide à la décision, **pas une méthode réglementaire** (elle ne remplace ni l'analyse de risque d'incendie du site, ni l'avis du préventionniste ou de l'assureur). Les évaluations du site de démonstration sont des valeurs plausibles, à remplacer par celles du site réel ; les seuils et la grille de vulnérabilité sont dans `server/risk.ts`.

## Notifications et escalade

Le PSIM peut prévenir des personnes hors de l'écran, par **e-mail (SMTP)**, **Telegram**, **WhatsApp** (API officielle de Meta, ou CallMeBot pour un essai), **appel téléphonique** (Vonage) et **webhook** (Slack, Teams, passerelle SMS, etc.). Sans aucun canal configuré, les alarmes ne préviennent personne en dehors de l'interface : le démarrage l'indique.

**Qui est prévenu, et quand**

| Événement | Niveau 1 | Niveau 2 |
|---|---|---|
| Ouverture, aggravation, confirmation d'un incident | ✔ immédiatement | |
| Images prises par les caméras liées | ✔ en complément, dès qu'elles sont prêtes | |
| Détecteur muet (zone peut-être non surveillée) | ✔ | |
| Incident **toujours non acquitté** après `PSIM_ESCALATE_AFTER_S` (180 s) | | ✔ **escalade** |
| Rappels ensuite, toutes les `PSIM_REMINDER_S` (300 s), `PSIM_MAX_REMINDERS` fois (3) | ✔ | ✔ |

L'acquittement, ou la clôture, arrête l'escalade. Une confirmation qui rouvre un incident acquitté relance le décompte.

**Garanties**

- **Une alarme notifie toujours**, même « à confirmer » : les règles anti-fausses alarmes qualifient, elles ne font jamais taire.
- **Jamais bloquant** : les envois partent en tâche de fond, avec 3 tentatives (0, 2 puis 10 s). Un canal en panne n'empêche pas les autres, et ne retarde pas l'alarme. Un échec définitif est inscrit au journal (« Notification en échec ») et compté dans l'état des canaux.
- **Aucun secret dans les journaux** : jeton Telegram et mot de passe SMTP sont masqués dans les erreurs ; un webhook n'est affiché que par son hôte (son adresse complète peut contenir un jeton) ; les adresses e-mail sont abrégées (`a***@domaine`).
- Webhook : corps JSON, signé en HMAC SHA-256 dans l'en-tête `X-PSIM-Signature` si `PSIM_WEBHOOK_SECRET` est défini (vérifiez-le côté récepteur). Champs communs : `event` (**type de message** : `opened`, `escalated`, `confirmed`, `unacked`, `reminder`, `silent`, `restart`, `integrity`, `security`, `test`), `incidentId` (ou `null`), `subject`, `text`. Pour un message d'incident s'y ajoutent : `severity`, `category`, **`reason`** (motif en code de l'alarme, par exemple `gas` ou `power_loss`, ou `null` s'il n'y en a pas), **`reasonLabel`** (le même motif en clair sans accent, par exemple `Gaz detecte`, ou `null`), `value`, `confirmed`, `status`, `detectorId`, `detector`, `zone`, `floor`, `cameras`. `event` ne désigne jamais le motif : celui-ci n'est que dans `reason` / `reasonLabel` (un récepteur qui lisait `event` pour le type de message continue de fonctionner).

**Configuration** (voir `.env.example`) : serveur SMTP (`PSIM_SMTP_*`), jeton Telegram (`PSIM_TELEGRAM_TOKEN`), destinataires par niveau (`PSIM_NOTIFY_EMAIL_L1/L2`, `PSIM_NOTIFY_TELEGRAM_L1/L2` = identifiants de conversation, `PSIM_NOTIFY_WEBHOOK_L1/L2`), `PSIM_PUBLIC_URL` (lien ajouté aux messages). En administrateur, **Administration → Personnes prévenues → Envoyer un message de test** vérifie chaque destinataire des deux niveaux et affiche le résultat par destinataire.

**Limites** : pas de limitation de débit (un incendie qui se propage peut produire beaucoup de messages : c'est voulu, on ne perd pas d'alarme) ; pas de file persistante : si le PSIM s'arrête pendant un envoi, les tentatives en cours sont perdues (l'escalade, elle, repart de la base).

**WhatsApp officiel (Meta)** : le canal à privilégier là où WhatsApp est la messagerie de tous les jours. Guide pas à pas : [docs/WHATSAPP.md](docs/WHATSAPP.md) (application Meta, modèle `psim_alerte` approuvé en catégorie *Utilitaire*, jeton permanent, numéro expéditeur). Chaque alerte part par ce **modèle** à 3 variables : titre, lieu (zone et étage), détails ; Meta refusant retours à la ligne et tabulations dans une variable, les lignes y deviennent « | ». Réglages : `PSIM_WHATSAPP_TOKEN`, `PSIM_WHATSAPP_PHONE_ID`, destinataires `PSIM_NOTIFY_WHATSAPP_L1/L2` (numéros internationaux, une entrée mal formée bloque le démarrage) ou ajoutés dans l'interface. Erreurs de Meta traduites en clair (modèle non approuvé, jeton expiré, numéro de test non autorisé…), jeton jamais affiché. « Accepté par Meta » n'est pas « lu » : la remise n'est pas suivie (accusés de Meta non branchés) ; pas d'image par WhatsApp. Coût : Meta facture chaque message (gratuit seulement dans les 24 h qui suivent un message du destinataire). Le numéro de production doit être **enregistré** une fois sur la Cloud API : `npm run whatsapp-register:prod -- <PIN à 6 chiffres>`. Vérification : `npm run commission -- --whatsapp-to +225…` ; sans l'option, rien n'est envoyé mais tout est contrôlé chez Meta (jeton, enregistrement du numéro, **modèle approuvé** en `fr` avec 3 variables : un modèle en attente est un échec). Des destinataires WhatsApp sans jeton, ou une adresse de service en `http://`, font refuser le démarrage en production. Un modèle mis en pause par Meta compte comme un échec d'envoi.

**WhatsApp par CallMeBot** (canal « WhatsApp (CallMeBot) ») : service **gratuit, à usage personnel, sans garantie** de délai ni de disponibilité : pour un essai personnel, jamais seul pour une alarme. Pas de compte : chaque téléphone envoie une fois « I allow callmebot to send me messages » au numéro indiqué sur la [page CallMeBot](https://www.callmebot.com/blog/free-api-whatsapp-messages/) et reçoit **sa clé**. Destinataires dans le `.env` uniquement (la clé est secrète) : `PSIM_NOTIFY_CALLMEBOT_L1=+2250700000000:1234567` ; une entrée mal formée **bloque le démarrage** (le message donne sa position, jamais son contenu). Texte seulement (1 500 caractères). L'interface et le journal des envois n'affichent que `+225...00`, jamais la clé. CallMeBot ne documente pas ses réponses : un code HTTP d'erreur, ou une réponse qui annonce une erreur, compte comme un échec ; seule la réception prouve l'envoi (`npm run commission -- --callmebot-test`). En octobre 2026, la page CallMeBot indiquait le service **complet** pour les nouvelles activations.

**Appel téléphonique (Vonage)** : le téléphone du destinataire **sonne** et une voix lit l'alarme (deux fois, en français). Utile pour réveiller une personne d'astreinte qui ne regarde pas ses messages. Guide pas à pas : [docs/VONAGE.md](docs/VONAGE.md). L'appel ne part que pour une **alarme** (ouverture, aggravation, nouveau déclenchement, non-acquittement, rappels) et pour le message de test, jamais pour un redémarrage, un détecteur muet ou une alerte de compte. Il **complète** les autres canaux sans les remplacer : « accepté par Vonage » veut dire que l'appel est lancé, pas que la personne a décroché, et il n'y a pas d'acquittement par touche (on acquitte dans le PSIM). Réglages : `PSIM_VONAGE_APPLICATION_ID`, `PSIM_VONAGE_PRIVATE_KEY_FILE` (fichier de la clé privée), `PSIM_VONAGE_FROM` (numéro Vonage qui appelle), destinataires `PSIM_NOTIFY_VONAGE_L1/L2` (numéros internationaux, aussi dans l'interface). `npm run commission -- --vonage-to +2250700000000` vérifie les identifiants, puis passe un appel de test.

**Application d'alerte** (canal « Application d'alerte ») : la personne prévenue reçoit l'alarme sur une application **Android** ou **Windows** qui sonne comme un téléphone ; pas encore sur iPhone, et sans images. Guide pas à pas (mise en service, Firebase facultatif, contrat d'interface) : [docs/APPLICATION-ALERTE.md](docs/APPLICATION-ALERTE.md). Les appareils s'ajoutent dans l'interface (Administration → Personnes prévenues → Appareils avec l'application d'alerte) avec un code d'appairage à usage unique. Réglages : `PSIM_PUBLIC_URL` (adresse https joignable par l'appareil, écrite dans le QR code), et pour la réception hors site par Google, `PSIM_FCM_SERVICE_ACCOUNT_FILE`, `PSIM_FCM_APP_ID`, `PSIM_FCM_API_KEY`, `PSIM_FCM_SENDER_ID` (les quatre vont ensemble).

Pour acquitter « J'ai vu » depuis l'extérieur du site, l'appareil passe par le portail de suivi (relais Internet) : il faut alors le portail en HTTPS public et `PSIM_PORTAL_*` renseignés, avec `PSIM_ALERT_RELAY_URL` si l'adresse donnée aux appareils diffère de `PSIM_PORTAL_URL`. Mise en service et contrat : section 5 et section 6.4 de [docs/APPLICATION-ALERTE.md](docs/APPLICATION-ALERTE.md), protocole dans [docs/PORTAIL.md](docs/PORTAIL.md).

**Démonstration** : la démo lance un faux serveur SMTP et un faux Telegram locaux et **affiche dans le terminal** chaque message (`[courrier]`, `[telegram]`), avec une escalade à 25 s : rien ne quitte la machine.

## Images jointes aux incidents

À chaque étape d'un incident (**ouverture**, **aggravation**, **confirmation**), le PSIM prend une image de chaque caméra liée au détecteur et la joint à l'incident : l'opérateur (et la personne qui relit l'incident le lendemain) voit ce que les caméras montraient *à ce moment-là*, même si la vidéo en direct a changé depuis. Les miniatures apparaissent sous l'incident (clic = agrandir, Échap = fermer) et restent visibles dans les incidents clôturés.

- La capture se fait **après** la publication de l'alarme, en tâche de fond : une caméra lente ou en panne ne retarde jamais l'alarme. Un échec est inscrit au journal (« Image non prise »).
- Seules les caméras à **source réelle** (ONVIF ou RTSP) sont capturées : une caméra simulée dans le navigateur n'a pas d'image côté serveur.
- Si la caméra est déjà affichée, la dernière image du flux est reprise (instantané) ; sinon le PSIM se connecte à la caméra pour en lire une.
- **À l'ouverture**, une **série** de 5 images par caméra (`PSIM_SNAPSHOT_SERIES`, 1 à 10 ; `1` = une seule image), une toutes les 1,5 s, sur une seule connexion : une personne qui traverse le champ en 3 ou 4 s échappe facilement à une image unique, la détection de l'enregistreur ayant elle-même 1 à 3 s de retard. Les premières images d'un flux pouvant être anciennes (certains enregistreurs envoient d'abord les secondes gardées en mémoire), la série commence 0,5 s après la première image reçue ; une image identique à la précédente (flux figé) n'est pas reprise. Chaque image porte son heure réelle. Telegram reçoit la série en **un seul album** ; l'e-mail, en pièces jointes. Aggravation et confirmation : une image, comme avant.
- Plafond de 12 images par incident (série comprise). Conservation **30 jours** par défaut (`PSIM_SNAPSHOT_DAYS`, `0` = illimité) ; nettoyage au démarrage puis toutes les 6 heures.
- Les images sont dans `data/snapshots/` et ne sont servies qu'aux utilisateurs connectés. Elles font partie des données à sauvegarder avec la base.
- Chaque image est **scellée au journal** (empreinte SHA-256) ; la conservation ne supprime jamais les images d'un incident non clos (voir ci-dessous).

## Images envoyées par les équipements (preuve scellée)

Une caméra solaire 4G (ou tout capteur avec photo) peut envoyer **sa photo avec l'alerte**. L'image est jointe à l'incident du détecteur, affichée comme celles des caméras liées (« envoyée par l'équipement ») et **scellée au journal infalsifiable** : elle peut servir de preuve (assureur, police, banque).

```bash
curl -X POST "https://serveur:3033/api/ingest/I-01/image?event=motion" \
  -H "Authorization: Bearer psk_3_…" -H "Content-Type: image/jpeg" \
  --data-binary @photo.jpg
```

- **Corps** : l'image brute, `Content-Type: image/jpeg` ou `image/png` ; `event` (facultatif, 32 caractères) est noté au journal. Le type est vérifié sur les **octets** (structure JPEG/PNG complète, dimensions lues sans rien décompresser, 16 384 px de côté et 50 Mpx au plus) et doit correspondre au `Content-Type` ; rien n'est décodé ni transformé côté serveur ; le nom du fichier est un numéro choisi par le PSIM.
- **Réponses** : `201` image rattachée à l'incident ouvert ; `202` aucun incident ouvert : l'image **attend** `PSIM_DEVICE_IMAGE_PENDING_S` secondes (300) et se rattache à l'incident qui s'ouvre (la photo part souvent juste avant l'alarme), sinon elle est supprimée (5 en attente au plus par équipement) ; `400` paramètre invalide ; `401` clé absente, inconnue, révoquée, ou jeton partagé ; `403` clé d'un autre équipement ; `404` détecteur inconnu ; `409` plafond par incident (`PSIM_DEVICE_IMAGE_PER_INCIDENT`, 20) ou pas d'incident et attente désactivée ; `413` trop gros (`PSIM_DEVICE_IMAGE_MAX_KB`, 2 048 Ko ; refusé sur `Content-Length` sans lire le corps, ou coupé en cours de lecture) ; `415` pas une image valide, type mensonger, dimensions absurdes ou contenu compressé ; `429` débit dépassé (`PSIM_DEVICE_IMAGE_PER_MIN` par équipement, 6 ; `PSIM_DEVICE_IMAGE_IP_PER_MIN` par adresse, 30 ; 5 échecs d'authentification par minute bloquent l'adresse) ; `503` trop d'envois simultanés ; `507` quota plein d'images d'incidents en cours.
- **Quota global** des images d'équipement (`PSIM_DEVICE_IMAGE_QUOTA_MB`, 500 ; `PSIM_DEVICE_IMAGE_QUOTA_COUNT`, 5 000) : au-delà, les images en attente puis les plus anciennes images d'équipement d'incidents **clos** cèdent la place (suppression inscrite au journal) ; jamais une image d'incident en cours, jamais une image de caméra liée.
- **Conservation** : `PSIM_SNAPSHOT_DAYS` (30 jours) pour toutes les images d'incident, **sauf celles d'un incident non clos**. Les images sont incluses dans les sauvegardes (pas celles en attente). Elles **ne partent jamais au portail** de suivi ni dans les résumés.

**Clés par équipement** : chaque équipement (ou passerelle) a sa propre clé `psk_<n>_…`, limitée à **ses** détecteurs (identifiants exacts ou préfixes `D-*`, comme les passerelles MQTT). Le PSIM ne garde que son empreinte SHA-256 : la clé n'est affichée **qu'une fois**, à la création. La même clé vaut pour les messages d'état (`POST /api/ingest/<id>`) ; le jeton partagé `PSIM_INGEST_TOKEN` reste accepté pour les messages d'état mais **jamais pour les images**.

```bash
npm run device-key -- create --label "Caméra 4G portail" --devices I-01   # affiche la clé une seule fois
npm run device-key -- list
npm run device-key -- rotate 3 --grace 60   # nouvelle clé ; l'ancienne reste valable 60 min
npm run device-key -- revoke 3
```

**Où cliquer** : menu **Administration → Clés et passerelles** (administrateurs seulement) : créer une clé (nom + équipements), la copier (affichée une seule fois, avec un exemple `curl`), la remplacer avec un délai de grâce, la révoquer ; la même page montre l'état des passerelles MQTT (connectée ou non, dernier message reçu, capteurs non surveillés). Détail : [docs/PASSERELLE.md](docs/PASSERELLE.md).

Même chose en API d'administration (session administrateur) : `GET /api/device-keys`, `POST /api/device-keys` `{"label", "devices": ["I-01"]}`, `POST /api/device-keys/<n>/rotate` `{"graceMinutes": 60}`, `DELETE /api/device-keys/<n>`. Création, rotation, révocation et refus sont inscrits au journal, sans jamais la clé.

**Scellement** : toute image d'incident (caméra liée ou équipement) inscrit au journal une entrée « Image enregistrée et scellée » avec son empreinte SHA-256 et sa taille ; une image arrivée sans incident est scellée dès son arrivée (« en attente »), puis à son rattachement. `npm run verify-journal -- --images` recalcule l'empreinte de chaque fichier et signale toute image **modifiée**, **manquante**, supprimée hors purge, ou dont l'empreinte a été changée en base. Les images antérieures à cette version ne sont pas protégées (comptées à part).

## Règles anti-fausses alarmes

> **Principe : une règle anti-fausse alarme ne cache, ne retarde et ne ferme jamais une alarme.** Elle ne fait que **qualifier** l'incident pour aider l'opérateur à prioriser. Une alarme s'ouvre toujours immédiatement, à sa vraie gravité, reste visible et sonne ; seul un opérateur peut la clôturer, avec sa qualification (« feu confirmé » ou « fausse alarme »).

Chaque incident porte une étiquette :

| Étiquette | Signification |
|---|---|
| **À CONFIRMER** | Rien ne la corrobore pour l'instant. Elle reste à traiter. |
| **CONFIRMÉE** | Corroborée par un détecteur voisin, ou persistante. Alerte renforcée (double bip aigu, tri prioritaire). |
| *Probable fausse alarme* (indice bleu) | Suggestion : détecteur isolé revenu très vite à la normale. L'incident reste ouvert et à vérifier. |

Trois règles, réglables (secondes ; `0` désactive la règle) :

1. **Coïncidence** (`PSIM_CONFIRM_WINDOW_S`, 60) : un **détecteur voisin** est en préalarme ou en alarme, ou s'est déclenché dans cette fenêtre : les **deux** incidents sont confirmés. Sont voisins deux détecteurs de la **même zone**, ou qui partagent **au moins une caméra** (section *Caméras liées* de l'éditeur d'un détecteur : c'est donc l'administrateur qui définit le voisinage).
2. **Persistance** (`PSIM_CONFIRM_PERSIST_S`, 120) : un détecteur toujours en alarme ou préalarme après ce délai est confirmé. Les signaux de vie répétés ne remettent pas le compteur à zéro ; un retour à la normale, si.
3. **Indice de fausse alarme** (`PSIM_FALSE_ALARM_HINT_S`, 30) : un détecteur **isolé** (sans voisin) revenu à la normale en moins de ce délai reçoit l'indice « probable fausse alarme ». Il disparaît si le détecteur se redéclenche ou si un voisin confirme ensuite.

Une confirmation est traitée comme une **aggravation** : un incident déjà acquitté redevient « non acquitté » et l'alerte repart. Chaque confirmation et chaque indice sont inscrits au journal avec leur raison.

**Nouveau déclenchement** (`PSIM_RETRIGGER_S`, 60 ; `0` désactive) : un détecteur revenu à la normale qui se redéclenche alors que son incident est encore ouvert n'ouvre pas un second incident, mais **relance l'alerte** : l'incident redevient « non acquitté », l'alerte sonore repart et les destinataires de niveau 1 reçoivent « NOUVEAU DÉCLENCHEMENT » (e-mail, Telegram, WhatsApp, appel téléphonique). Au plus une fois par ce délai et par incident, pour qu'un détecteur de mouvement ne sonne pas à chaque pas. Le téléphone sonne moins souvent : pas d'appel si un appel du même incident date de moins d'une minute, ni plus d'un appel de nouveau déclenchement par 5 minutes (les messages écrits partent quand même). Les SOS et les rondes manquées ne sont pas concernés.

Les bases créées avant ces règles sont migrées automatiquement au démarrage, sans perte de données.

## Surveillance des détecteurs muets

Un détecteur qui tombe en panne ou perd son réseau ne prévient pas : sans surveillance, il resterait affiché « Normal » et sa zone ne serait plus protégée à l'insu de l'opérateur. Les détecteurs réels émettent un **signal de vie** périodique ; le PSIM considère donc le silence comme un défaut.

- Un détecteur « normal » ou « défaut » qui n'a rien émis depuis `PSIM_DETECTOR_TIMEOUT_S` secondes passe **« hors ligne »**. L'événement est inscrit au journal (`Détecteur muet — aucun message depuis 3 min`), la pastille devient grise et un compteur orange **« N détecteurs hors service »** s'affiche en haut de l'écran (il compte aussi les détecteurs en défaut). L'infobulle de chaque détecteur donne l'heure de son dernier message.
- Dès qu'il émet à nouveau, il reprend son état réel. S'il reprend avec une alarme, l'incident s'ouvre normalement.
- **Un détecteur en préalarme ou en alarme n'est jamais déclassé par le silence** : il garde son état, comme une centrale, tant qu'il n'est pas revenu à la normale. Sinon un silence pourrait masquer un feu en cours.
- Un détecteur jamais entendu depuis le démarrage du PSIM dispose du même délai, compté depuis le démarrage.
- Les caméras ne sont pas concernées (leur flux affiche déjà sa propre panne).

Réglage : **`PSIM_DETECTOR_TIMEOUT_S`**. Comptez 3 à 4 fois la période d'émission de vos détecteurs (période de 60 s : 180-240 s). `0` désactive. Valeur par défaut : **180 en exploitation** (`PSIM_SIM_ENABLED=0`), **désactivé en mode simulateur** : le simulateur et `npm run sim` n'envoient qu'un message ponctuel, sans signal de vie, et les détecteurs simulés passeraient sinon hors ligne au bout de 3 minutes. Le démarrage du PSIM affiche l'état de cette surveillance.

## Supervision réseau des équipements d'infrastructure

Un routeur 4G, un switch PoE, une passerelle, un point d'accès, un enregistreur ou un serveur n'envoient aucun message : s'ils tombent, rien ne le dit. Le PSIM peut donc les **tester lui-même** : il ouvre une connexion TCP (rien n'est envoyé, aucun identifiant) vers l'adresse et le port que vous indiquez, toutes les `PSIM_NETWORK_CHECK_S` secondes (60 par défaut, `0` coupe).

- **Déclarer** : ajouter l'équipement comme un détecteur de catégorie **Environnement**, puis, dans sa fiche, section **Supervision réseau** : adresse (IPv4 ou nom de machine), port à tester (80, 443, 22, 161… : celui que l'équipement écoute vraiment, 1 à 65535) et bouton **Tester maintenant** avant d'enregistrer. Administrateur seulement (`GET/PUT/DELETE /api/devices/:id/network`, essai `POST /api/network/test`).
- **Hors ligne** après 3 échecs de suite, daté du **premier** échec ; **de retour** au premier succès. Journal : `network_offline` / `network_online` (sans l'adresse). L'écran Système affiche **un seul avertissement** qui liste les équipements hors ligne.
- **Verrouillé** tant que la supervision réseau est en place : catégorie **Environnement** (pas Énergie, Personnes ni autre) et délai « aucun message » à `0` (il n'émet rien : il serait déclaré muet à tort). Retirer la supervision réseau pour en changer.
- **Jamais testé = aucun état** : l'équipement n'est pas affiché « normal » avant son premier test. Au portail, il apparaît comme les autres détecteurs (disponibilité, pannes) une fois mesuré, et « non mesuré » avant.
- **Limites** : une réponse prouve que l'équipement accepte une connexion sur ce port, pas qu'il rend son service (un routeur 4G peut répondre sans signal). Comme pour les caméras, l'état affiché sur le plan n'est pas modifié ; seuls l'écran Système, le journal et le portail changent. Aucune alerte n'est envoyée par courriel ou message.

## Autres sources d'alarme : intrusion, contrôle d'accès, environnement, énergie, personnes

Un détecteur a une **catégorie** : `fire` (incendie, par défaut), `intrusion`, `access` (contrôle d'accès), `environment` (température, fuite d'eau, humidité, gaz, monoxyde de carbone…), `energy` (énergie : coupure secteur, onduleur) ou `people` (personnes : appel de détresse SOS, chute). Toutes passent par **le même circuit** : incident, acquittement, clôture, journal, notifications avec escalade, images des caméras liées, confirmation par un voisin. Seul change ce que dit l'équipement et la façon de le lire.

**Ce qu'un équipement peut envoyer** (MQTT `psim/detectors/<id>/state`, ou HTTP, voir plus bas). Un message contient l'un des trois, dans cet ordre de priorité :

| Message | Effet |
|---|---|
| `{"state": "alarm"}` | État déjà interprété par l'équipement : `normal`, `prealarm`, `alarm`, `fault`, `offline` |
| `{"event": "door_forced"}` | Événement nommé, voir ci-dessous |
| `{"value": 41.5}` | Mesure, comparée aux **seuils réglés dans le PSIM** (préalarme, alarme, sens « trop haut » ou « trop bas », unité) |

`value` peut accompagner `state` ou `event` : la mesure est alors seulement mémorisée et affichée. Une mesure sans seuil réglé est affichée sans rien déclencher.

Événements reconnus : **alarme** `intrusion`, `motion`, `glass_break`, `tamper`, `panic`, `door_forced`, `forced_entry`, `leak`, `flood`, `over_temperature`, `gas`, `co`, `power_loss`, `vibration`, `camera_masked`, `line_crossing`, `loitering`, `sos`, `fall` ; **préalarme** `door_held_open`, `badge_denied_repeated` ; **normal** `normal`, `clear`, `restored`, `door_closed`, `alarm_reset`, `dry`, `power_restored` ; **défaut** `fault`, `low_battery` ; **simple signe de vie** `heartbeat`, `ping`, `badge_granted`, `badge_denied`, `door_opened`. Tout autre message est refusé (HTTP 400, ou ignoré en MQTT).

L'événement à l'origine d'une alarme est conservé avec l'incident et nommé en clair dans les notifications, l'écran Alarmes et le journal (« ALARME ENVIRONNEMENT : Gaz detecte », « ALARME ENERGIE : Coupure secteur ») ; un équipement qui n'envoie qu'un état ou une mesure reste annoncé « Alarme ». Les événements `tamper`, `panic`, `sos` et `fall` alarment toujours, zone armée ou non ; les catégories énergie et personnes ne dépendent d'aucun armement.

Un badge refusé isolé est un fait courant, pas un incident : c'est à la passerelle d'envoyer `badge_denied_repeated` après plusieurs refus rapprochés.

**Entrée HTTP** pour les systèmes qui poussent leurs événements sans parler MQTT :

```bash
curl -X POST http://serveur:3033/api/ingest/A-01 \
  -H "Authorization: Bearer $PSIM_INGEST_TOKEN" -H "Content-Type: application/json" \
  -d '{"event": "door_forced"}'
```

Elle n'existe que si **`PSIM_INGEST_TOKEN`** est défini (24 caractères minimum, sinon le contrôle de démarrage le signale et l'entrée reste fermée). Jeton comparé en temps constant ; 5 échecs par minute bloquent l'adresse ; corps limité à 2 Ko ; le jeton n'apparaît jamais dans les journaux ni dans les réponses. Un seul jeton partagé : à placer derrière HTTPS dès que le réseau n'est pas isolé.

**Réglages** (administrateur, menu *Équipements et plan* → choisir le détecteur) : catégorie, unité, seuils, sens, et **supervision**. Les capteurs hors incendie ne sont **pas supervisés par défaut** : un contact de porte n'émet qu'aux changements, le déclarer « muet » après quelques minutes serait une fausse panne. Pour un capteur qui émet en continu (température), renseignez le délai attendu ; vide = délai général, `0` = non supervisé. **Conséquence à connaître** : un capteur non supervisé qui tombe en panne ne le dit pas.

**Messages datés et rejouables (passerelle sur liaison instable, 4G…)** — deux champs **facultatifs**, à ajouter à n'importe quel message ci-dessus (MQTT ou HTTP) ; sans eux, rien ne change :

| Champ | Format | Effet |
|---|---|---|
| `ts` | heure réelle de l'événement, en **millisecondes** depuis le 1er janvier 1970 UTC, nombre entier (comme `Date.now()`) | L'incident, l'état et le journal gardent l'heure **réelle**, pas l'heure d'arrivée. Une valeur en secondes est refusée avec un message qui le dit. |
| `msgId` | identifiant unique du message **pour cet équipement**, 1 à 64 caractères : lettres, chiffres, `.` `_` `:` `-` (un UUID, « gw1-000123 ») | Un message déjà traité renvoyé avec le même `msgId` est un **succès sans effet** (HTTP 200 `{"ok":true,"duplicate":true}`, au lieu de 204) : jamais deux fois le même incident. |

```json
{"state": "alarm", "ts": 1760090400000, "msgId": "gw1-000123"}
```

- `ts` **dans le futur** : ramené à l'heure de réception, jamais refusé (une alarme n'est pas perdue pour une horloge en avance, et une date future ne peut pas bloquer les messages suivants) ; au-delà de 2 min d'avance, le journal technique le signale. `ts` **plus vieux que `PSIM_INGEST_MAX_AGE_S`** (7 jours par défaut) : refusé (HTTP 400, ignoré en MQTT). Les `msgId` sont retenus pendant la même durée (purge automatique, taille bornée).
- **Ordre** : un message daté plus ancien que l'état déjà connu (renvoyé après un message plus récent) ne change pas l'état actuel. S'il porte une alarme ou une préalarme, elle n'est **pas perdue** : un incident est ouvert **à sa date réelle**, marqué « Alarme reçue en différé » dans le journal, et notifié ; il n'est pas clos tout seul (un opérateur le qualifie), mais le détecteur n'est pas affiché en alarme et l'incident peut être clôturé aussitôt. Une alarme déjà couverte par un incident n'en crée pas un second. Toute alarme reçue avec plus d'une minute de retard est marquée de la même façon. Une alarme rejouée garde son **motif** (`event` : « Gaz détecté », « Appel de détresse »…), qu'elle ouvre l'incident ou l'aggrave.
- **Images d'une alarme reçue en différé** : l'envoi d'image (`/api/ingest/<id>/image`) n'accepte pas `ts` ; une image garde son heure de **réception**. Rattachée à un incident ouvert en différé, sa note dit qu'elle précède la réception de l'alarme, pas l'alarme elle-même. Une image prise pendant la coupure et envoyée au retour n'est donc pas datée de sa prise de vue.
- **Passerelle coupée** (comptes `PSIM_MQTT_GATEWAYS`) : tant que la passerelle est déconnectée du broker, ses capteurs ne sont **pas** déclarés muets un par un. Au-delà de `PSIM_GATEWAY_TIMEOUT_S` (120 s), ses capteurs « normal » ou « défaut » sont affichés **hors ligne** (jamais « normal » : leur état n'est pas connu), avec **un seul** avertissement (journal « Passerelle injoignable » et écran *Système*) ; ce temps est compté **non surveillé** dans la disponibilité (ni disponible ni indisponible), comme un arrêt du PSIM. Un capteur en alarme garde son état. Au retour de la passerelle, chaque capteur reprend son état d'avant la coupure, ses messages datés le mettent à jour, et son silence n'est jugé qu'après `PSIM_GATEWAY_GRACE_S` (120 s). Les capteurs que le PSIM lit lui-même (Dahua, Tuya) et les équipements sous **supervision réseau** ne dépendent d'aucune passerelle, même couverts par un motif `*`.

**Précisions de comportement**
- La confirmation par un voisin ne joue qu'entre détecteurs **de même catégorie** (un détecteur de fumée ne corrobore pas un contact de porte). Deux détecteurs de mouvement voisins se confirment.
- L'**indice de risque incendie** ne compte que les détecteurs et incidents d'incendie.
- Les notifications précisent le type (`ALARME INTRUSION`, `PREALARME CONTROLE D'ACCES`…) et la dernière mesure.
- La clôture d'un incident hors incendie propose « Intrusion avérée », « Accès anormal avéré » ou « Incident avéré ». En base, la qualification d'un événement réel reste `fire` pour toutes les catégories (donnée historique, pas de migration risquée) : à savoir si vous exploitez la base directement.
- Les caméras simulées ne dessinent fumée et flammes que pour l'incendie.
- Changer la catégorie d'un détecteur en incident est refusé.

Démonstration : le site contient un détecteur de mouvement (`I-01`), une porte de service (`A-01`), un capteur de température 30/38 °C (`E-01`) et un capteur d'eau (`E-02`), avec les scénarios `intrusion-nuit`, `porte-forcee`, `derive-temperature` et `fuite-eau` (`npm run demo -- --scenario=<id>`).

## Étages (duplex, immeuble)

Un site peut avoir **plusieurs étages**, chacun avec **son plan** ; chaque équipement appartient à **un seul étage**. Une installation existante (un seul plan) devient automatiquement un étage « Rez-de-chaussée » qui garde son plan et tous ses équipements : rien à refaire.

**Supervision**
- Au-dessus du plan, un **bouton par étage** (du plus bas au plus haut) avec son état : « 1 alarme, 1 à acquitter », « 2 préalarmes », « 1 hors service ». Le plan n'affiche que les équipements de l'étage choisi ; pendant le chargement du plan d'un autre étage, un fond neutre (jamais le dessin de l'étage précédent). Les plans de tous les étages sont préchargés.
- **Une alarme n'attend jamais sur un étage qu'on ne regarde pas** : à l'ouverture (ou à l'aggravation) d'un incident, l'écran bascule sur l'étage du détecteur (annoncé aux lecteurs d'écran) ; si l'opérateur revient sur un autre étage, le bouton de l'étage en alarme reste **rouge et son cadre clignote** ; à la connexion, et à la reconnexion après une coupure, une alarme non acquittée impose son étage. Un incident critique garde son étage en rouge jusqu'à sa clôture. La légende des vignettes vidéo cite l'étage de la caméra.
- **Vue éclatée** : tous les étages empilés en perspective (CSS 3D, sans bibliothèque), le plus haut en haut, espacement adapté au nombre d'étages (jusqu'à 20). L'étage en alarme s'entoure de rouge, chaque détecteur qui sonne porte une **balise dressée** avec son identifiant, et les étages **au-dessus** deviennent transparents pour ne pas le cacher. Une liste à côté dit la même chose en texte, identifiants en alarme compris (lecteur d'écran, petit écran) ; un clic sur un plateau ou sur sa ligne ouvre l'étage à plat. Boutons et plateaux sont mis à jour sur place : un message d'équipement ne fait jamais perdre un clic ni le focus. Choix de l'étage et de la vue mémorisés par poste.
- Les fiches d'incident, les **notifications** (e-mail, Telegram, webhook : champ `floor`), l'export **CSV** (colonne « Étage ») et la fiche imprimable citent l'étage dès qu'il y en a plusieurs : une « Chambre » peut exister à chaque niveau.
- Un étage **sans plan** reste affiché (fond quadrillé) : ses équipements restent visibles et déplaçables.

**Administration** (menu *Équipements et plan*)
- Ajouter un étage (au-dessus des autres), le renommer, le monter ou le descendre, le supprimer. Refusé : supprimer le **dernier** étage, ou un étage qui porte encore des équipements (ils disparaîtraient du plan), raison écrite sur la ligne. 20 étages au plus, noms uniques (même écrits avec des accents codés autrement ; caractères invisibles et de contrôle refusés, comme pour les noms d'équipements).
- **Une zone appartient à un seul étage** : une zone déjà utilisée à un autre étage est refusée (création, changement de zone ou d'étage), avec la marche à suivre. Deux « Chambre » sur deux niveaux formeraient une seule zone pour l'armement (désarmer l'une ferait ignorer les intrusions de l'autre), la confirmation par un voisin et le risque. Nommer par niveau : « Étage - Chambre 1 ».
- *Remplacer le plan de « … »* et *Ajouter au centre du plan* (le texte sous le formulaire nomme l'étage) visent l'étage **indiqué à l'écran au moment du clic** (une alarme qui change l'étage affiché entre-temps ne détourne ni le plan ni l'équipement) ; le sélecteur **Étage** d'un équipement puis *Déplacer vers cet étage* le change d'étage (position en % conservée, l'écran suit).
- Chaque changement est au journal (`floor_created`, `floor_updated`, `floor_deleted`, `plan_updated` avec le nom de l'étage, `device_updated` « déplacé vers l'étage … »).

**Obtenir les plans** : une image par niveau (PNG, JPEG, WEBP ou SVG). Depuis **Sweet Home 3D** : *Plan > Exporter au format SVG*, un niveau à la fois. Depuis un **dossier d'architecte en PDF** : le PSIM n'accepte pas le PDF ; extraire la page « aménagement » de chaque niveau en image (de préférence en noir et blanc : des pièces colorées en vert, orange ou rouge gêneraient la lecture des pastilles d'état).

**Mise en service** : `npm run commission` signale les étages **sans plan** et les **zones à cheval sur plusieurs étages** (possibles seulement dans une base ancienne ou modifiée à la main) ; la fiche de recette et `commission -- watch` indiquent l'étage de chaque équipement, et l'essai de bout en bout vérifie « le bon étage ».

**API** : `GET /api/floors/:id/plan` (tout utilisateur), `PUT /api/floors/:id/plan`, `POST /api/floors`, `PATCH /api/floors/:id` (`name`, `position` : 0 = le plus bas), `DELETE /api/floors/:id` (administrateur) ; `floorId` dans `POST/PATCH /api/devices`. `GET/PUT /api/plan` restent, pour l'étage le plus bas.

**Limites** : pas de vraie 3D (modèle de la maison, rotation libre) ; les plans des étages ne sont pas superposés à l'échelle (chaque plan garde son cadrage) ; une image de vue d'ensemble dessinée à part (2,5D) n'est pas utilisée ; l'étage cité dans les rapports est l'étage **actuel** du détecteur (comme sa zone).

## Détection des enregistreurs Dahua et alertes par zone

Exemple type : **« mouvement devant le portail la nuit → prévenir le gardien par WhatsApp »**. Trois réglages, sans programmation :

1. **Le mouvement vient de l'enregistreur.** Un enregistreur ou une caméra **Dahua** (XVR, NVR, caméra IP) détecte déjà les mouvements, et sur les modèles récents distingue **humains et véhicules** (SMD). Le PSIM s'abonne à ses événements (`/cgi-bin/eventManager.cgi?action=attach`, authentification Digest, signe de vie toutes les 5 s) avec les **identifiants déjà enregistrés pour la caméra**. Dans l'éditeur d'un **détecteur d'intrusion** (par exemple `I-PORTAIL`, zone `Portail`) : section *Détection par l'enregistreur vidéo*, choisir la caméra, la **voie** (déduite du chemin RTSP `channel=N`), le type d'événement (humain, humain ou véhicule, tout mouvement, franchissement de ligne), puis **Écouter 20 secondes** : la liste montre ce que l'appareil émet réellement, voie par voie, en vert ce qui déclenchera **ce** détecteur (bonne voie **et** type suivi), avec un avertissement si rien de tel n'est arrivé. *Enregistrer la source* : le PSIM écoute en permanence. Le détecteur doit avoir une **zone**.
   - Début d'événement → **alarme** du détecteur ; fin → retour au calme ; un humain **et** un véhicule : le calme ne revient qu'à la fin des deux ; événement ponctuel (franchissement) : alarme puis calme après 10 s. Une alarme en cours n'est jamais bloquée : connexion coupée, source retirée ou réglage changé avant la fin → retour au calme (l'incident ouvert, lui, reste à traiter).
   - **Perte vidéo** de la voie (`VideoLoss`) : zone **armée** (la nuit) → **alarme de sabotage** (caméra du portail aveuglée : le gardien est prévenu) ; zone désarmée → simple **défaut** du détecteur (coupure de courant de la caméra en journée) ; une perte commencée le jour et toujours en cours quand la zone s'arme devient l'alarme de sabotage.
   - Une connexion par appareil, quel que soit le nombre de détecteurs. Tant qu'elle vit, les détecteurs reçoivent un signe de vie ; la source pose une **supervision d'au moins 120 s** (les signes de vie partent toutes les 30 s) : appareil éteint, câble coupé ou mot de passe changé → détecteur **« hors ligne »** et notification « détecteur muet ». L'appareil n'est « connecté » qu'à sa première partie lue (un simple « 200 » ou une page web ne suffit pas).
   - Tant que la source existe, le détecteur reste **d'intrusion**, **avec une zone** et une supervision **≥ 120 s** (sinon la règle « la nuit seulement » ne tiendrait plus) : retirer d'abord la source pour changer cela.
   - Authentification **Digest** seulement (MD5, SHA-256) : un appareil qui demande **Basic** est refusé (le mot de passe passerait en clair sur le réseau). Nom d'utilisateur de la caméra en lettres simples (sans accent ni guillemet).
   - Identifiants refusés : nouvel essai après **5 minutes** seulement (un appareil Dahua bloque le compte après quelques échecs) ; reconnexion automatique sinon (2 s… 60 s).
   - Vérifié sur un vrai `DH-XVR5108HS-I3/T` : authentification acceptée, signes de vie, événements `SmartMotionHuman` et `VideoMotion` reçus voie par voie.
2. **La nuit** : le planning d'armement de la zone (menu *Armement*, par exemple 19:00 → 07:00). Zone désarmée : le mouvement est ignoré (noté au journal, une fois par minute au plus).
3. **Le gardien** : dans *Personnes prévenues* (menu Administration), un destinataire peut être **limité à certaines zones** (colonne *Alarmes reçues* → *Modifier* → « Seulement les alarmes de certaines zones »). Il ne reçoit alors que les alarmes (et détecteurs muets) de ces zones, jamais les messages généraux (redémarrage, sécurité des comptes, journal). Les destinataires du `.env` reçoivent tout. Seules les zones **existantes** (celles des détecteurs) sont acceptées, ramenées à leur écriture exacte.
   - **Une alarme notifie toujours** : si personne n'est désigné pour une zone (tous limités à d'autres zones), ou si aucun destinataire ne reçoit « toutes les alarmes », le message part à **tous** les destinataires du niveau plutôt qu'à personne. L'état des notifications le signale en rouge à l'avance, ainsi qu'un destinataire limité à une zone qui n'a plus de détecteur (zone renommée) ; `npm run commission` aussi.

**Prérequis côté enregistreur** : la détection activée sur la voie (*Menu → Événement → Détection vidéo* ou *SMD*), et l'accès HTTP (port 80 par défaut) depuis le poste du PSIM.

**Limites** : appareils Dahua seulement (Hikvision et ONVIF « events » non pris en charge) ; zones de détection et sensibilité se règlent sur l'enregistreur, pas dans le PSIM.

## Détecteurs de fumée WiFi Tuya / Smart Life

Les détecteurs de fumée WiFi de l'application **Smart Life** (plateforme Tuya) sont lus dans le **cloud Tuya** et deviennent des détecteurs **incendie** du PSIM (plan, incident, caméras liées, notifications). Le compte du projet Tuya (`PSIM_TUYA_ACCESS_ID`, `PSIM_TUYA_ACCESS_SECRET`, `PSIM_TUYA_REGION`) se règle une fois, dans l'écran *Équipements et plan* (panneau *Capteurs Tuya / Smart Life* : test de connexion, recherche des appareils, création du détecteur d'un clic) ou dans le `.env` ; on peut aussi coller l'identifiant Tuya de l'appareil dans l'éditeur du détecteur, section *Détecteur de fumée WiFi (Smart Life)*, **tester la lecture**, puis enregistrer. Une seule requête groupée lit tous les détecteurs (toutes les 60 s par défaut) ; chaque lecture réussie vaut signe de vie, et si le cloud ou Internet se tait les détecteurs passent « Hors ligne » (supervision de 300 s). Pas à pas, états et dépannage : [docs/TUYA.md](docs/TUYA.md).

**Limites** : la sirène du détecteur sonne seule, sur place ; le PSIM reçoit l'alarme avec le délai de lecture (60 s) et seulement si Internet fonctionne. Lecture seule : le PSIM ne pilote pas le détecteur. Protocole Tuya cloud implémenté d'après sa documentation et validé contre un faux cloud : à valider une première fois avec un vrai détecteur (bouton TEST).

**Autres capteurs Tuya (à qualifier)** : le même compte lit aussi les contacts de porte ou fenêtre, détecteurs de mouvement, fuite d'eau, température et humidité, gaz, monoxyde de carbone et boutons SOS (section *Capteur WiFi Tuya (Smart Life)* des détecteurs Intrusion, Contrôle d'accès, Environnement et Personnes ; type reconnu automatiquement ou choisi). Seule la fumée a été validée sur un vrai appareil ; lecture toutes les 60 s, donc un événement bref (porte ouverte puis refermée, appui SOS) peut passer inaperçu : pour ces usages, préférer Zigbee via la Passerelle GAMR. Un détecteur n'a qu'une source (Tuya, Dahua ou supervision réseau). Détails : [docs/TUYA.md](docs/TUYA.md).

## Passerelle GAMR (Zigbee, Modbus, onduleurs, centrales SIA, LoRaWAN)

Les équipements qui ne parlent ni MQTT ni HTTP passent par la **Passerelle GAMR** (dossier `gateway/`, livrée avec le PSIM) : un client MQTT du PSIM, avec un **compte par passerelle** limité à ses équipements (`PSIM_MQTT_GATEWAYS`), une **file d'envoi sur disque** (aucune alarme perdue pendant une coupure, renvoi dans l'ordre avec l'heure réelle et un `msgId` anti-doublon) et un service Windows (`scripts\gateway-service.ps1`). Six modules : `heartbeat` (signe de vie de la passerelle), `zigbee` (Zigbee2MQTT), `modbus` (Modbus TCP en lecture seule : contacts secs, 4-20 mA, compteurs), `ups` (onduleurs NUT ou SNMP), `sia` (centrales d'alarme en SIA DC-09 chiffré) et `lorawan` (ChirpStack v4). Mise en route : `npm run gateway:check-config`, puis `npm run gateway`. Installation, ordre conseillé, secrets (`{"$env": …}`, `{"$file": …}`), correspondance équipement du catalogue → module : [docs/PASSERELLE.md](docs/PASSERELLE.md) ; une page par module dans `gateway/docs/`. **Limites** : tous les modules ont été écrits d'après la documentation des protocoles et éprouvés contre des équipements simulés ; chaque modèle réel est à qualifier.

## Armement des zones d'intrusion

Un détecteur de mouvement n'a de sens que lorsque la zone est vide : en journée, il déclencherait en permanence. Chaque zone qui contient un détecteur d'**intrusion** est donc **armée** ou **désarmée**. Menu **Armement** (visible dès qu'il existe une telle zone).

**État effectif d'une zone**, du plus au moins prioritaire :
1. une **dérogation manuelle** (« Désarmer pendant 1 h / 4 h / 12 h / 24 h », « Armer maintenant »), ouverte à l'opérateur comme à l'administrateur. Elle **expire toujours** (24 h maximum, durée obligatoire) : un désarmement oublié ne laisse jamais une zone sans surveillance indéfiniment ;
2. le **planning hebdomadaire** de la zone, s'il y en a un (administrateur) : plages pendant lesquelles la zone est armée, en **heure locale du serveur**. Une plage de nuit (`19:00 → 07:00`, du lundi au vendredi) se termine le lendemain matin, donc la nuit du vendredi se prolonge le samedi matin ;
3. sinon, **armée en permanence**. Rien ne change tant qu'on ne configure rien.

**Ce que le désarmement ne masque jamais**
- le **sabotage** (`tamper`) et la **panique** (`panic`) d'un détecteur d'intrusion alarment toujours ;
- l'**incendie**, le **contrôle d'accès** et l'**environnement** ne sont jamais concernés par l'armement ;
- un incident **déjà ouvert** n'est pas fermé par un désarmement ; un retour à la normale ou un défaut passent toujours.

Un mouvement ignoré dans une zone désarmée est noté au journal (`Intrusion ignorée`), au plus une fois par minute et par détecteur. Chaque armement, désarmement et changement de planning est journalisé avec son auteur, y compris les changements automatiques dus au planning. Sur le plan, les détecteurs d'une zone désarmée sont estompés (contour pointillé).

**Limites** : pas de temporisation d'entrée/sortie (le désarmement est un geste manuel avant d'entrer) ; un mouvement survenu pendant le désarmement n'est pas rejoué à l'armement ; le planning suit l'heure du serveur (vérifiez le fuseau horaire de la machine) ; seuls les détecteurs d'intrusion sont armables.

## Rapports et exports

Menu **Rapports** (tout utilisateur connecté) : choisir une période (jours inclus, 366 maximum, 30 derniers jours par défaut) et éventuellement une catégorie.

- **Rapport imprimable** : synthèse chiffrée (incidents, critiques, événements réels, **taux de fausses alarmes**, **délai d'acquittement** médian et maximal, durée de clôture, alertes envoyées ou en échec), répartition par catégorie, zones et détecteurs les plus sollicités, détail de chaque incident. Il s'ouvre dans un onglet ; **Imprimer, puis « Enregistrer au format PDF »** produit le PDF (le PSIM ne fabrique pas de PDF lui-même : pas de composant supplémentaire à installer ni à surveiller).
- **Fiche d'incident** (lien « fiche » sur chaque incident clôturé, ou depuis le rapport) : chronologie complète du journal, alertes envoyées avec leur résultat, images des caméras. Pensée pour un assureur ou une enquête.
- **Exports CSV** des incidents et (administrateur) du **journal complet**, prêts pour Excel : séparateur `;`, UTF-8 avec marque BOM (accents corrects), dates à l'heure du serveur.

**Sûretés** : lecture seule, rien n'est modifié. Les textes saisis (noms, commentaires) sont **échappés** dans les pages et **neutralisés** dans les CSV (une cellule commençant par `=`, `+`, `-` ou `@` est préfixée, pour qu'Excel ne l'exécute pas comme une formule). Les pages n'embarquent aucun script en ligne. Chaque rapport ou export est **inscrit au journal** avec son auteur. Le rapport HTML liste au plus 2 000 incidents (il le dit), les exports CSV 50 000.

### Rapport automatique par e-mail

Pour que la direction reçoive le rapport sans rien demander : *Rapports et exports → Rapport automatique par e-mail* (administrateur).

- **Rythme** : chaque semaine (jour et heure au choix) ou chaque mois (jour 1 à 28). Hebdomadaire : les **7 jours entiers précédents** ; mensuel : le **mois civil précédent**. Heure du serveur.
- **Contenu** : le corps du message donne la synthèse (incidents, réels, fausses alarmes et leur taux, délai d'acquittement, alertes en échec, répartition par catégorie) et **dit si le PSIM a été aveugle** pendant la période, s'il y a des détecteurs hors service, ou si le journal a été signalé altéré. En pièces jointes : le **rapport complet autonome** (HTML sans script, à ouvrir dans un navigateur ou à imprimer en PDF) et l'**export CSV**. L'**empreinte du journal** y figure, ce qui l'ancre hors de la machine (voir « Journal infalsifiable »). Une semaine calme est envoyée aussi : c'est une preuve de bon fonctionnement.
- **Prérequis** : le serveur SMTP des alertes (`PSIM_SMTP_HOST`, `PSIM_SMTP_FROM`, etc.). Sans lui, l'activation est refusée. Jusqu'à 20 destinataires.
- **Garde-fous** : l'activation **n'envoie rien d'arrière** (seul le prochain envoi prévu part) ; un envoi manqué parce que le PSIM était arrêté est **rattrapé pendant 3 jours**, pas au-delà (un rapport périmé n'est pas envoyé, et le journal le dit) ; en cas d'échec, **3 essais espacés de 10 minutes**, puis abandon journalisé et avertissement dans *Système* ; jamais deux envois pour la même période.
- **Envoyer le dernier rapport maintenant** : envoi immédiat de la dernière période complète, pour vérifier le rendu ; il ne modifie pas le calendrier.

**Limites** : les durées sont mesurées entre l'ouverture de l'incident et l'action de l'opérateur (pas le temps d'intervention sur le terrain) ; les dates suivent le fuseau horaire du serveur ; le message n'est ni signé ni chiffré (le rapport ne contient pas d'identifiants, mais des noms d'équipements et de zones : choisir les destinataires en conséquence) ; si le PSIM est coupé du réseau ou éteint à l'heure prévue, le rapport n'est pas envoyé, et seule la supervision externe le signale.

## Reprise après panne et supervision externe

Un PSIM arrêté ne surveille rien, et ne peut pas le dire. Trois protections complémentaires :

**1. Savoir qu'on a été aveugle.** Le PSIM inscrit en base un signe de vie toutes les 10 s, et une marque à l'arrêt volontaire. Au redémarrage, l'écart est la **période sans surveillance** : inscrite au journal (`Période sans surveillance`, arrêt volontaire ou **INATTENDU**), affichée dans *Système*, signalée par un avertissement pendant 24 h après un arrêt inattendu, et **notifiée** (niveau 1) si elle dure au moins `PSIM_GAP_NOTIFY_S` secondes (60 par défaut) : « le PSIM n'a rien surveillé de 02:10 à 02:17, une alarme a pu passer inaperçue, vérifier les zones ». Un redémarrage volontaire court n'est pas signalé ; une horloge revenue en arrière n'invente pas d'écart.

**2. Être prévenu quand le PSIM meurt.** Il envoie un simple signal HTTP à un service **externe** qui s'inquiète de ne plus le recevoir (*dead man's switch*). Réglage : **`PSIM_HEARTBEAT_URL`** (et `PSIM_HEARTBEAT_EVERY_S`, 60 s par défaut). Compatible [healthchecks.io](https://healthchecks.io) (gratuit pour un petit usage), Uptime Kuma (monitor « push ») ou tout service qui attend un appel. Quand la santé du PSIM est dégradée (boucle de contrôle figée, base inaccessible), il appelle `<adresse>/fail`. Rien du site n'est transmis, seulement un appel vide. L'adresse contient en général un jeton : elle n'apparaît **jamais** en entier (journaux, écran : seul l'hôte), les redirections ne sont pas suivies, et **`https://` est exigé en production**. Un échec d'envoi ne gêne pas le PSIM ; il est journalisé une fois, avec le rétablissement. Au démarrage en production, l'absence de supervision externe est signalée.

> À configurer côté service : une « période » égale à l'intervalle choisi et un délai de grâce de quelques minutes, avec alerte par e-mail ou SMS **vers quelqu'un qui n'est pas derrière le même réseau que le PSIM**. Un service externe qui prévient la même boîte e-mail que le PSIM ne vaut rien si le PSIM est coupé du réseau.

**3. Relance automatique, y compris des blocages : `npm run supervise`.** Superviseur portable (Windows, Linux, macOS), sans composant à installer :
- PSIM **planté ou tué** : relancé avec une pause croissante (1, 2, 4… 60 s au plus), remise à 1 s après 10 minutes de bon fonctionnement. Il **ne renonce jamais** ; chaque redémarrage est tracé et notifié par le PSIM lui-même (point 1) ;
- PSIM **bloqué** (il tourne mais `/healthz` ne répond plus ou signale une boucle de contrôle figée) : arrêté de force après **3 échecs consécutifs** (sonde toutes les 30 s, après 60 s de démarrage), puis relancé, y compris ses processus enfants (ffmpeg) ;
- **arrêt volontaire** (Ctrl+C, arrêt du service) : le PSIM reçoit une demande d'arrêt **propre** (canal interne, valable sous Windows où SIGTERM n'existe pas), forcée au bout de 10 s ; rien n'est relancé et le prochain démarrage ne parlera pas de plantage.

Sous Windows, le lancer à l'ouverture de la machine (tâche planifiée, voir `scripts/windows-service.ps1`) ; sous Linux, `deploy/psim.service` (systemd, `Restart=always`) relance déjà, et `npm run supervise` ou `npm run healthcheck -- --restart 3` y ajoute la détection des blocages. **Limite** : le superviseur et le PSIM tournent sur la même machine : une machine éteinte ou coupée du réseau n'est détectée que par la supervision externe (point 2), pas par le superviseur. Pas de bascule vers une seconde machine : une seule instance (verrou de données), pas de haute disponibilité.

## Journal infalsifiable

Chaque entrée du journal contient l'**empreinte SHA-256 de la précédente** (chaîne, comme une blockchain sans réseau) : modifier, supprimer ou insérer une ligne après coup rompt la chaîne **à cet endroit**, et la vérification désigne l'entrée en cause.

- **Vérification automatique** au démarrage puis toutes les 6 h, et à la demande (*Système → Vérifier le journal*). Une altération est inscrite au journal, affichée en **alerte critique**, et **notifiée** aux niveaux 1 et 2 (`JOURNAL ALTERE`). Une seule alerte par altération, et un message quand la chaîne redevient cohérente.
- **Hors PSIM** : `npm run verify-journal` (lecture seule, sans démarrer le PSIM ; `--db <fichier>` pour une copie ou une sauvegarde). Code de sortie 0 (intègre), 1 (altéré), 2 (erreur d'usage). `--images` recalcule aussi l'empreinte des images d'incident (dossier de la base, ou `--data <dossier>`).
- **Ancres** : l'empreinte de la dernière entrée (`1234:ab12…`) est mémorisée chaque jour, **imprimée en pied des rapports et fiches d'incident**, et **enregistrée dans le manifeste de chaque sauvegarde**. Comparer à une ancre conservée ailleurs : `npm run verify-journal -- --anchor 1234:ab12…` ou `-- --manifest backups/<sauvegarde>/manifest.json`.

**Ce que cela protège, et ce que cela ne protège pas** (à dire tel quel à un assureur ou un auditeur) :
- Protège contre une modification ou une suppression **maladroite ou partielle** : quelqu'un qui change une ligne, en efface une ou en ajoute une dans la base.
- Ne protège **pas, seule**, contre quelqu'un qui a un accès complet à la base **et** connaît ce mécanisme : il peut recalculer toute la chaîne depuis la ligne modifiée. C'est le rôle des **ancres conservées hors de la machine** : une chaîne réécrite ne correspond plus à l'ancre d'un rapport envoyé par e-mail ou d'une sauvegarde copiée ailleurs, et la vérification le montre. Sans ancre externe, ce cas n'est pas détecté. De même, la suppression de la **fin** du journal n'est détectée qu'avec une ancre plus récente.
- Ne couvre que le **journal** (`audit_log`) : pas les incidents, les comptes, ni l'historique des notifications. Les entrées **antérieures** à l'activation (mise à jour) ne sont pas protégées ; elles sont comptées à part.
- Ce n'est pas un horodatage certifié : l'heure reste celle du serveur.

## Dossier de preuve d'un incident

Pour un incident (même clos), le bouton **« Dossier de preuve »** (fiche de l'alarme et liste des alarmes clôturées) télécharge un **fichier `.zip` unique** (`GET /api/incidents/:id/proof`, opérateurs et administrateurs connectés, débit limité) : `LISEZ-MOI.txt`, `rapport.html` (imprimable, sans script), `incident.json` (identité, équipement, zone, étage, états, acquittement, qualification, clôture, personnes intervenues), `journal-extrait.json` (entrées liées à l'incident et à l'équipement, avec leurs empreintes et l'ancre du journal), `images/` (originaux scellés), `notifications.json` (sans secret) et `MANIFEST.sha256` (empreinte de chaque fichier). Chaque export est inscrit au journal (`export_preuve`, avec l'empreinte du `.zip`) **avant** la livraison ; une image manquante ou modifiée n'empêche pas l'export, elle est signalée en clair.

**Vérification hors ligne**, sans accès à la base : `npm run verify-proof -- dossier.zip` (verdict en français, code de sortie 0 conforme / 1 altéré, anomalie ou refusé ; fichier traité comme non fiable : zip tronqué, noms piégés, bombe de décompression refusés). `--anchor 1234:<empreinte>` compare à une ancre conservée ailleurs, `--sha256 <empreinte>` à l'empreinte du `.zip` relevée au journal. **Limites** : heure du serveur sans horodatage certifié ; un dossier entièrement refabriqué par quelqu'un qui a un accès complet à la base n'est révélé que par une ancre externe ou l'empreinte du `.zip` inscrite au journal ; l'extrait ne prouve pas son propre caractère complet. Mode d'emploi pour un gestionnaire : [`docs/PREUVE.md`](docs/PREUVE.md).

## Architecture

```
détecteur ──MQTT──► broker embarqué (aedes) ─┐
  psim/detectors/<id>/state                  ▼
                                    moteur de corrélation ──► SQLite (node:sqlite)
caméras (simulées) ◄── mur vidéo             │
                                             ▼
                          API REST + WebSocket ──► interface web (un écran)
```

| Fichier | Rôle |
|---|---|
| `server/index.ts` | Point d'entrée : charge `server/main.ts` ; une erreur de démarrage (configuration invalide) est aussi écrite dans `logs/psim.log` (une tâche planifiée n'a pas de console) |
| `server/main.ts` | Démarrage : contrôle de configuration, base, services, serveurs HTTP / WebSocket / MQTT |
| `server/engine.ts` | Règle unique : alarme → incident → caméras liées ; acquittement, clôture, inventaire, journal |
| `server/mqtt.ts` | Broker MQTT (127.0.0.1, authentifié, publication limitée aux topics détecteurs) |
| `server/api.ts` | API REST, sessions par cookie, rôles, étages et plans |
| `server/db.ts` | Schéma SQLite (un seul incident actif par détecteur, garanti par la base) |
| `web/` | Interface : plan, mur vidéo, incidents, journal, simulateur, édition |
| `server/onvif.ts` | Client ONVIF (Profile S/T) : choix du flux le plus léger, recherche réseau |
| `server/video.ts` | Sources caméra chiffrées, ffmpeg RTSP → images JPEG, un seul flux partagé par caméra |
| `server/preflight.ts` | Contrôle de démarrage : refus en production si mal configuré |
| `server/users.ts`, `server/totp.ts` | Comptes, rôles, sessions, double authentification TOTP et codes de secours |
| `server/recipients.ts` | Destinataires de notification modifiables à chaud |
| `server/backup.ts`, `server/lock.ts` | Sauvegarde / restauration vérifiées ; verrou d'instance unique |
| `server/system.ts`, `server/tls.ts`, `server/logger.ts` | Santé et état système ; HTTPS ; journaux avec rotation |
| `server/sources.ts` | Lecture des messages d'équipements : états, événements nommés, mesures et seuils (intrusion, accès, environnement) |
| `server/arming.ts` | Armement des zones d'intrusion : planning hebdomadaire, dérogations qui expirent, journal |
| `server/floors.ts` | Étages : migration du plan unique, ajout / ordre / suppression, plan de chaque étage |
| `server/targethealth.ts`, `camerahealth.ts`, `networkhealth.ts` | Test de connexion TCP régulier (3 échecs de suite = hors ligne) : mécanique commune, caméras réelles, équipements réseau |
| `server/dahua.ts` | Événements des appareils Dahua (Digest, flux multipart) → alarmes des détecteurs d'intrusion, supervision de la connexion |
| `server/tuya.ts` | Détecteurs de fumée WiFi Tuya / Smart Life : client du cloud Tuya (signature, jeton, lecture groupée) → états des détecteurs incendie |
| `server/reports.ts` | Rapports et exports : statistiques d'incidents, CSV sûrs pour Excel, rapport imprimable, fiche d'incident |
| `server/continuity.ts` | Signe de vie en base, période sans surveillance au redémarrage (arrêt propre ou inattendu) |
| `server/heartbeat.ts` | Signal de supervision externe (dead man's switch), adresse jamais exposée |
| `scripts/commission.ts`, `scripts/commission/` | Mise en service : contrôles d'installation, recette des détecteurs (watch), fiche de recette imprimable |
| `scripts/supervise.ts` | Superviseur portable : relance avec pause croissante, détection des blocages, arrêt propre |
| `server/auditchain.ts`, `server/journal.ts` | Journal infalsifiable : chaîne d'empreintes, vérification, ancres, alerte d'altération |
| `scripts/verify-journal.ts` | Vérification du journal hors PSIM (base, sauvegarde, ancre externe) |
| `server/proofpack.ts`, `server/proofformat.ts`, `server/zip.ts`, `scripts/verify-proof.ts` | Dossier de preuve d'un incident (zip sans dépendance, manifeste, journal extrait, images scellées) et sa vérification hors ligne |
| `server/reportmail.ts` | Rapport périodique par e-mail : calendrier, rattrapage borné, reprises, contenu |
| `server/risk.ts` | Indice de risque par zone, priorités d'action chiffrées, tendances |
| `server/notifications.ts` | Notifications e-mail / Telegram / webhook, niveaux, escalade, rappels, reprises |
| `server/snapshots.ts` | Images des caméras prises à l'ouverture, l'aggravation et la confirmation d'un incident |
| `server/secrets.ts` | Chiffrement AES-256-GCM des mots de passe des caméras |
| `web/account.js`, `web/users.js` | Mon compte (mot de passe, 2FA), utilisateurs, destinataires |
| `web/sources.js` | Catégories : libellés, simulateur, réglages d'un capteur (seuils, supervision) |
| `web/arming.js` | Vue *Armement* : zones et éditeur de planning |
| `web/floors.js` | Onglets d'étages avec leur état, vue éclatée en perspective, gestion des étages |
| `web/detsource.js` | Source d'un détecteur : détection d'un enregistreur Dahua, essai de 20 s |
| `web/tuyasource.js` | Source d'un détecteur incendie : détecteur de fumée Tuya (identifiant, test de lecture) |
| `web/netsource.js` | Supervision réseau d'un équipement d'infrastructure : adresse, port, essai immédiat |
| `web/reports.js`, `web/report.css` | Vue *Rapports* (exports) ; style des pages de rapport imprimables |
| `web/risk.js` | Vue « Risques » : indice du site, zones, priorités, évaluation |
| `web/camera.js` | Caméra simulée dans le navigateur (démonstration rapide, sans RTSP) |
| `scripts/demo.ts`, `scripts/demo/` | Environnement de démonstration : caméras RTSP simulées, scénarios, orchestration |
| `scripts/install-mediamtx.ts` | Installation vérifiée de MediaMTX |
| `web/live.js` | Lecteur de caméra réelle : lit le flux du serveur, détecte coupures et gels |

Message MQTT attendu sur `psim/detectors/<id>/state` : `{"state": "normal" | "prealarm" | "alarm" | "fault" | "offline"}`, ou `{"event": …}` / `{"value": …}` pour les autres sources (voir plus haut).

## Qualification en atelier du matériel

**Aucune référence n'entre dans un pack sans recette en atelier** : chaque équipement du catalogue est marqué `qualified`, `to_qualify` ou `rejected` dans `qualification/registry.json`. État honnête aujourd'hui : seuls **une voie d'un enregistreur Dahua DH-XVR5108HS-I3/T** et **un détecteur de fumée WiFi Tuya** sont qualifiés (portée précise écrite au registre) ; tout le reste, y compris les modèles cités dans les packs (XVR5104HS-I3, HAC-HFW1500TH-I8, Heiman HS1SA-E), est **à qualifier** : le tout a été éprouvé avec des équipements simulés, ce qui ne qualifie rien.

```
npm run qualify -- list [--status to_qualify]     statuts de tous les modèles
npm run qualify -- sheet <id>                     fiche de recette vierge (HTML imprimable + Markdown)
npm run qualify -- record <id> --file saisie.json résultat d'essai (ne change pas le statut)
npm run qualify -- promote <id> --result … --by … --scope …   qualifie si tout est « pass » sur matériel réel
npm run qualify -- check-pack packs/mon-pack.json signale les modèles non qualifiés d'un pack
npm run bench -- --all                            rejoue les fiches contre un PSIM simulé (vérifie les fiches, pas le matériel)
```

Les fiches par famille sont dans [docs/qualification/](docs/qualification/) ; le processus complet (qui signe, où ranger les résultats, API `isQualified`) dans [docs/QUALIFICATION.md](docs/QUALIFICATION.md).

## Mise en service sur site

Tout le PSIM a été éprouvé avec des équipements **simulés** ; **aucun équipement réel n'a été testé**. Pour que la première rencontre avec le matériel réel soit méthodique, le PSIM livre un **guide** ([docs/MISE-EN-SERVICE.md](docs/MISE-EN-SERVICE.md) : de la machine vide à la recette signée) et trois outils, en lecture seule, qui n'envoient aucune alerte :

- **`npm run commission`** contrôle l'installation réelle, point par point, avec la marche à suivre pour chaque problème : configuration, **heure** (écart mesuré si une référence externe est réglée), **certificat HTTPS** (expiration, correspondance avec la clé), **ffmpeg**, **SMTP** (connexion et authentification sans rien envoyer), **Telegram** (jeton valide), **webhooks** (joignables, sans requête), **supervision externe** (signal réel), **disque**, **sauvegardes** (intégrité de la dernière), **caméras** (une image reçue de chacune), **inventaire** (détecteurs jamais entendus, sans zone, sans caméra liée, administrateurs sans 2FA) et **intégrité du journal**. Messages de test sur demande uniquement : `--send-mail <adresse>`, `--telegram-chat <id>`. Code de sortie 1 s'il y a un échec. Une base d'une version antérieure est reconnue (le PSIM doit d'abord la migrer en démarrant).
- **`npm run commission -- watch`** est la **recette des détecteurs** : écoute le broker et dit, message par message, ce que le PSIM comprend (`OK … -> ALARME`, `INCONNU` : identifiant absent de l'inventaire, `ILLISIBLE` : JSON, état, événement ou valeur invalides, message de plus de 1 Ko). Au bilan : détecteurs entendus, **silencieux**, inconnus, illisibles. Options : `--minutes`, `--until-all`, `--allow-missing`. Les messages reçus sont traités par le PSIM comme de vraies alarmes : prévenir les destinataires avant.
- **`npm run commission -- sheet --out recette.html`** produit la **fiche de recette** imprimable : une ligne par équipement de l'inventaire (message reçu, alarme testée, image visible, retour à la normale), les essais de bout en bout (alarme, escalade, pannes, sécurité) et les signatures.

**Limites** : ces outils vérifient ce qu'ils peuvent mesurer depuis le serveur ; ils ne remplacent pas la constatation sur place (le détecteur déclenche-t-il vraiment, la sirène retentit-elle, le destinataire a-t-il reçu l'alerte). Les équipements qui ne parlent pas MQTT/JSON passent par la **Passerelle GAMR** (voir plus haut et [docs/PASSERELLE.md](docs/PASSERELLE.md)).

## Packs d'installation

Un **pack** (dossier `packs/<nom>/` : un `pack.json` et ses plans d'étage) décrit une installation type du catalogue (segment, niveau Essentiel / Confort / Renforcé) : étages, zones, équipements avec leur **modèle** (identifiant du registre de qualification, qui fait foi sur le statut `qualified` / `to_qualify` ; un modèle rejeté ou un registre invalide fait refuser le pack), sources (voie d'enregistreur Dahua, Tuya, caméra RTSP/ONVIF, supervision réseau), liens détecteur → caméras, planning d'armement, évaluation de risque, destinataires **en gabarit**, comptes et modules de passerelle. **Jamais de secret dans un pack** : mots de passe, identifiants et adresses sont des questions (`{"$ask": "libellé"}`) ou des variables (`{"$env": "NOM"}`) ; un mot de passe écrit en clair fait refuser le pack.

- `npm run pack -- check <pack>` : validation stricte (clé inconnue refusée, chemin fautif cité) ;
- `npm run pack -- plan <pack>` : **simulation** sur une copie de la base (rien n'est écrit, PSIM en marche ou non) ;
- `npm run pack -- apply <pack>` : montre le plan, pose les questions, demande confirmation, applique **tout ou rien** en une transaction, par les fonctions du PSIM (même journal) et inscrit `pack_applique` au journal. Réappliquer ne crée aucun doublon ; une différence avec l'existant est un **conflit** (rien n'est appliqué) sauf `--update` ou `--keep-existing`. Modèles à qualifier : `--allow-unqualified`. Refuse d'agir pendant que le PSIM tourne ;
- `npm run pack -- export --out <dossier>` : l'installation courante en pack, sans secret, pour reproduire un site ;
- recette : `npm run commission -- --pack <pack>` (« le pack est complet »), `watch --pack`, `sheet --pack` (la fiche cite le pack et sa version).

Trois packs d'exemple : `pack-standard-4cam-2fumee` (4 caméras Dahua HAC-HFW1500TH-I8, enregistreur XVR5104HS-I3, 2 détecteurs de fumée Heiman HS1SA-E), `villa-essentiel`, `appartement-confort`. Guide de l'installateur : [docs/PACKS.md](docs/PACKS.md).

## Passer aux équipements réels

- **Détecteurs** : publier sur le topic ci-dessus (directement ou via une passerelle vers MQTT). Rien d'autre à changer. Voir « Mise en service sur site » pour la recette, détecteur par détecteur.
- **Plan** : en administrateur, menu *Équipements et plan* → *Remplacer le plan* (PNG, JPEG, WEBP ou SVG), puis glisser les pastilles à leur emplacement réel. Plusieurs niveaux : voir « Étages ».
- **Caméras** : voir la section suivante.

## Brancher une caméra ONVIF réelle

Prérequis : `ffmpeg` installé (dans le `PATH`, ou chemin dans `PSIM_FFMPEG`) et une caméra joignable depuis le poste qui fait tourner le PSIM. Sur la caméra, créer un compte dédié en **lecture seule** et vérifier que son **heure est correcte** (ONVIF refuse les identifiants si l'horloge dérive).

1. Se connecter en `admin` → menu *Administration → Équipements et plan*.
2. Cliquer sur la pastille de la caméra à remplacer (ou en ajouter une, puis la glisser à sa place).
3. Dans *Source vidéo* : choisir **Caméra réseau** (ONVIF), puis *Rechercher sur le réseau* (ou saisir l'adresse IP à la main), renseigner utilisateur et mot de passe.
4. Cliquer **Enregistrer et tester** : le message indique le modèle de la caméra, le profil choisi et confirme qu'une image a été reçue.

Si ONVIF ne fonctionne pas sur votre modèle, choisir **Flux vidéo direct** (RTSP) avec le chemin du flux (souvent indiqué dans la fiche du constructeur, par exemple `/Streaming/Channels/102`).

**Enregistreur (DVR/XVR/NVR)** : une seule adresse, une caméra du PSIM par voie. Dahua : port 554, chemin `/cam/realmonitor?channel=<voie>&subtype=1` (`subtype=1` = flux secondaire, léger), avec un compte de l'enregistreur en lecture seule. Vérifié sur la voie 1 d'un `DH-XVR5108HS-I3/T`. Si le poste du PSIM a un **VPN** qui annonce le même réseau (`192.168.1.0/24` par exemple), le trafic vers l'enregistreur part dans le tunnel : couper le VPN ou ajouter une route vers l'enregistreur.

Fonctionnement :

- Le PSIM interroge la caméra en ONVIF, choisit le profil **le moins lourd** (H.264 ou JPEG, plus petite résolution) et reçoit son adresse RTSP. L'adresse annoncée par la caméra est ignorée au profit de celle que vous avez saisie.
- `ffmpeg` convertit le flux en images JPEG (640 px, 8 images/s), affichées dans le mur vidéo. **Un seul `ffmpeg` par caméra**, quel que soit le nombre d'opérateurs, arrêté 5 secondes après le départ du dernier.
- **Format de l'image** (*Source vidéo*, « Format de l'image ») : un enregistreur envoie souvent une image **compressée en largeur**, sans dire comment l'afficher : 704×576, 352×288 ou 176×144 (tailles analogiques), 1440×1620 ou 960×1080 (demi-largeur d'une image 16:9), 1296×1944 (demi-largeur d'une image 4:3). Mesuré sur le vrai `DH-XVR5108HS-I3/T` : flux secondaire 704×576, flux principal 1440×1620. Telle quelle, l'image paraît écrasée. **Automatique** (par défaut) : le rapport de pixel annoncé par le flux s'il est plausible ; sinon ces tailles connues sont affichées en **16:9** (4:3 pour la demi-largeur 4:3) ; sinon l'image garde ses proportions. Une taille analogique est ambiguë : une **ancienne caméra analogique 4:3** branchée sur l'enregistreur se règle à la main en **4:3** (personnes trop larges) ; une image encore trop mince se règle en **16:9**. La correction se fait dans `ffmpeg`, avec une sortie toujours en 640×360 (bandes noires si besoin, même si l'enregistreur change la taille de son flux en cours de route) : mur vidéo, images d'incident, rapports et notifications ont le même format. *Enregistrer et tester* donne la taille **reçue** et le format **affiché** (ex. « Image reçue en 704x576, affichée en 16:9 (correction automatique…) »). Changer la source d'une caméra regardée relance son flux sans couper le mur des opérateurs.
- 6 flux simultanés au maximum (le mur en affiche 4, il en reste pour les images jointes aux incidents). Au-delà de 4 caméras, les boutons ◀ ▶ du mur feuillettent par 4 ; la vue générale montre les caméras de l'**étage affiché** (toutes, en vue éclatée ou s'il n'y en a aucune à cet étage), un incident montre ses caméras liées, un clic sur des pastilles de caméra en compose une sélection (4 au plus).
- Les mots de passe sont **chiffrés en base** (AES-256-GCM). La clé est dans `data/secret.key` (ou `PSIM_SECRET_KEY`) : la sauvegarder séparément de la base, la perdre oblige à ressaisir les mots de passe. Ils ne sont jamais renvoyés au navigateur, ni écrits dans le journal ni dans les logs.
- Une caméra en panne affiche la cause dans sa vignette (connexion refusée, identifiants refusés, chemin introuvable…) et le PSIM retente automatiquement.

Limites :

- Image seule (pas de son, pas de pilotage PTZ, pas d'enregistrement).
- Le mot de passe apparaît dans les arguments du processus `ffmpeg` le temps du flux : réserver le poste PSIM à des utilisateurs de confiance.
- Caméras en H.265 : décodées par `ffmpeg`, plus coûteux en processeur ; le PSIM préfère le profil H.264 quand la caméra en propose un.
- La recherche réseau utilise la multidiffusion UDP : elle peut être bloquée par le pare-feu Windows ou ne pas traverser un autre sous-réseau. Saisir l'adresse à la main dans ce cas.

## Tests

```bash
npm test          # moteur, chiffrement, flux vidéo (ffmpeg réel), dialogue ONVIF simulé, scénarios de démo, Passerelle GAMR (gateway/test, contre le vrai broker)
npm run typecheck
```

## Limites connues du MVP

- Sessions gardées en mémoire : une déconnexion des utilisateurs a lieu à chaque redémarrage.
- Un seul site (plusieurs étages possibles), une seule instance (pas de haute disponibilité).
- Armement : seuls les détecteurs d'intrusion sont armables (voir plus haut). Pas de gestion de badges ni de portes, pas de commande des équipements : le PSIM écoute, il ne pilote rien.
- Pas de prise en charge native des protocoles de terrain dans le PSIM : Zigbee, Modbus TCP, SIA DC-09, LoRaWAN et onduleurs passent par la Passerelle GAMR ; BACnet, OPC UA, Wiegand… restent à traiter par une passerelle vers MQTT ou HTTP.
- Matériel réel : seule **une voie d'un enregistreur Dahua** (XVR, flux RTSP direct) a été affichée dans le PSIM ; détecteurs, autres caméras, SMTP et Telegram n'ont été validés qu'avec des équipements simulés.

