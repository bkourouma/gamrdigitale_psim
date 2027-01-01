# Application d'alerte

L'application d'alerte prévient une personne **sur son propre appareil** quand une alarme s'ouvre. Elle existe pour **Android** et **Windows**. Il n'y a pas encore d'application iPhone.

Ce guide se lit en deux parties : la mise en service sur site (sections 1 à 5, pour l'installateur), puis le contrat d'interface (section 6, pour les développeurs des applications).

## 1. À quoi ça sert

- La personne prévenue reçoit l'alarme sur une application qui **sonne comme un téléphone**. Elle n'a pas besoin de regarder ses messages.
- L'application affiche le titre de l'alarme, la zone et le détail. **Elle n'affiche pas d'images.**
- La personne peut dire « j'ai vu » depuis l'appareil. Cet acquittement est envoyé au PSIM, directement ou, hors du site, par le portail de suivi (section 5).
- Chaque appareil s'ajoute séparément, avec son **niveau** (1 ou 2) et ses **zones**, comme les autres destinataires.

## 2. Mise en service sur site

Suivre les étapes dans l'ordre.

### Étape 1 : régler l'adresse du PSIM

1. Dans le `.env` du PSIM, régler `PSIM_PUBLIC_URL` sur l'adresse **https** du PSIM, celle que l'appareil peut joindre. Exemple : `https://psim.exemple.fr:3033`.
2. Redémarrer le PSIM.

Cette adresse est écrite dans le QR code d'appairage. Si elle n'est pas réglée, le QR pointe vers l'adresse tapée dans le navigateur, souvent `localhost`, et l'appareil ne pourra pas s'appairer.

### Étape 2 : installer le certificat sur l'appareil

Le PSIM utilise HTTPS avec une autorité locale. L'appareil doit lui faire confiance. Cette opération se fait **une seule fois** par appareil.

1. Sur l'appareil, ouvrir `https://<adresse du PSIM>/api/agent-cert`. Un fichier de certificat est téléchargé.
2. Installer ce certificat dans les réglages de sécurité de l'appareil.
3. Sans cette étape, l'application ne peut pas se connecter au PSIM.

La procédure exacte dépend du système de l'appareil (Android ou Windows).

### Étape 3 : ajouter l'appareil dans le PSIM

1. Se connecter au PSIM en administrateur.
2. Aller dans **Administration → Personnes prévenues**, puis dans le panneau **Appareils avec l'application d'alerte**.
3. Ajouter un appareil. Renseigner :
   - le **nom** (par exemple « Tablette accueil ») : il doit être unique et différent d'un nom de compte, car il signe les acquittements au journal ;
   - le **type** (Android ou Windows) ;
   - le **niveau** : 1 (tout de suite) ou 2 (en renfort, ne sonne qu'après l'escalade), expliqué en section 4 ;
   - les **zones** concernées, ou toutes les zones.
4. Le PSIM affiche un **QR code** et un **code**. Ils servent **une seule fois** et expirent au bout de **15 minutes**. Sur l'appareil, scanner le QR code, ou saisir le code à la main.
5. Un code expiré ou perdu **ne se renouvelle pas** : révoquer l'appareil, puis l'ajouter de nouveau.

### Étape 4 : envoyer un essai

Depuis le panneau, envoyer un **essai** à l'appareil. L'appareil doit sonner.

Si l'appareil ne sonne pas, voir la section 4 : l'envoi peut être marqué **« appareil non joignable »**.

### Étape 5 : réglages Android

Sur Android, autoriser :

- les **notifications** ;
- le **service au premier plan** (l'application reste active pour rester joignable par le PSIM) ;
- l'**exemption d'économie de batterie** (sans elle, le système peut endormir l'application).

### Suspendre ou révoquer

- **Suspendre** : l'appareil ne reçoit plus rien, et l'application est refusée par le PSIM. Utile pour une panne ou un prêt temporaire.
- **Révoquer** : à faire si le téléphone est **perdu** ou volé. L'appareil ne peut plus se reconnecter. Pour le remettre en service, il faut en ajouter un nouveau.

## 3. Réception hors du site (facultatif, Google Firebase)

Sans Firebase, l'application ne reçoit les alarmes que tant qu'elle peut joindre le PSIM, donc sur le Wi-Fi du site.

Pour recevoir aussi hors du site, il faut ajouter **Google Firebase Cloud Messaging (FCM)**. Cette étape concerne les appareils **Android**.

**À dire au client avant l'installation :**

- **Google voit passer le texte de l'alarme** : titre, zone et détail. Les images ne passent jamais par Google.
- Les quatre réglages Firebase vont **ensemble**. S'il en manque un, le PSIM refuse de démarrer et le dit.
- Rien n'est à placer dans l'application. Il n'y a **pas** de fichier `google-services.json` à mettre dans l'application : la configuration est donnée à l'exécution par le PSIM.

**Étapes (client ou installateur) :**

1. Créer un projet sur **console.firebase.google.com**.
2. Ajouter une application Android. Son nom de paquet est **celui indiqué par l'installateur**.
3. Dans les paramètres du projet, relever trois valeurs :
   - l'**ID de l'application** → `PSIM_FCM_APP_ID` ;
   - la **clé API** Web/Android → `PSIM_FCM_API_KEY` ;
   - le **numéro de l'expéditeur** → `PSIM_FCM_SENDER_ID`.
4. Vérifier que l'API **Firebase Cloud Messaging (V1)** est activée pour le projet.
5. Dans **Comptes de service**, générer une **clé privée** (fichier JSON).
6. Ranger ce fichier sur le PC du PSIM, **hors du dépôt git**, par exemple `secrets/fcm-compte-de-service.json`. Le désigner par `PSIM_FCM_SERVICE_ACCOUNT_FILE`.
7. Renseigner les quatre réglages dans le `.env`, puis **redémarrer le PSIM**.
8. Envoyer de nouveau un essai à l'appareil.

Le fichier de compte de service est un **secret** : ne pas l'envoyer par messagerie, ne pas le publier, ne pas le copier dans le dépôt. Les valeurs ne doivent figurer dans aucun fichier versionné.

**Réseau** : le PC du PSIM doit pouvoir sortir en **HTTPS** vers `oauth2.googleapis.com` et `fcm.googleapis.com`. Un pare-feu ou un proxy qui bloque ces adresses empêche la réception hors du site.

## 4. Ce qui est envoyé, et quand

**Niveaux.** Comme les destinataires par message :

- au **niveau 1**, l'appareil sonne **dès l'ouverture** de l'alarme ;
- au **niveau 2**, il ne sonne qu'**en renfort**, quand personne n'a acquitté dans le délai d'escalade (`PSIM_ESCALATE_AFTER_S`, 180 secondes par défaut). Avant l'escalade, l'alarme est **visible et acquittable** sur l'appareil, mais **sans sonnerie**.

Une fois l'alarme escaladée, l'appareil de niveau 2 continue de sonner jusqu'à l'acquittement, même si le PSIM redémarre ou si l'alarme s'aggrave. Si un nouveau déclenchement lève ensuite l'acquittement, il attend une **nouvelle escalade**. Si l'escalade est désactivée (`PSIM_ESCALATE_AFTER_S=0`), le niveau 2 **ne sonne jamais**. Même quand personne de niveau 1 ne couvre la zone, le niveau 2 n'est pas prévenu dès l'ouverture.

**Portée.** Un appareil voit les alarmes de ses zones, plus celles pour lesquelles le PSIM l'a désigné quand personne ne couvre la zone. Les rappels suivent `PSIM_REMINDER_S` (300 secondes) et `PSIM_MAX_REMINDERS` (3 rappels au plus).

**Ce qui fait sonner l'appareil.** Ces messages font sonner l'appareil (`ring` vrai) :

| Type (`kind`) | Quand |
|---|---|
| `opened` | Une alarme s'ouvre |
| `escalated` | Une préalarme est aggravée en alarme |
| `confirmed` | Une alarme est confirmée |
| `retriggered` | Nouveau déclenchement d'un incident encore ouvert |
| `unacked` | Alarme non acquittée |
| `reminder` | Rappel |
| `test` | Essai envoyé depuis le PSIM |

**Ce qui ne fait pas sonner l'appareil.** Ces messages sont de **simples notifications** (`ring` faux) :

| Type (`kind`) | Quand |
|---|---|
| `silent` | Détecteur muet (il ne donne plus signe de vie) |
| `restart` | Redémarrage du PSIM |
| `integrity` | Journal altéré |
| `security` | Alerte de sécurité du compte |

**Appareil sans réception Google.** Pour une alarme ou un essai, l'envoi n'est marqué **réussi** que si l'appareil a interrogé le PSIM **depuis moins de 60 secondes** et si cette interrogation lui montre bien le message. Sinon, l'envoi est marqué en échec (par exemple **« appareil non joignable »**). Le PSIM n'affiche jamais « envoyé » à tort.

**Appareil avec réception Google.** Si Google est configuré et refuse l'envoi, c'est un échec, même si l'appareil est sur le Wi-Fi du site.

**Messages simples.** Les quatre types ci-dessus (détecteur muet, redémarrage, intégrité, sécurité) n'arrivent **que par Google**. Un appareil sans réception Google (Firebase non configuré, appareil Windows, ou jeton pas encore envoyé) **n'est pas destinataire** de ces messages : rien n'est tenté et rien n'est compté en échec. Les autres destinataires les reçoivent, par repli si besoin (quand aucun destinataire restant ne couvre la zone, tout le niveau est prévenu).

**Attention.** Un site qui n'aurait **que** des appareils sans réception Google (dont tous les ordinateurs Windows) ne prévient **personne** de ces messages en dehors de l'écran du PSIM. Ajouter aussi un destinataire e-mail, Telegram ou autre.

## 5. « J'ai vu » hors du site

Quand la personne appuie sur « J'ai vu » sur son appareil :

- le téléphone **se tait tout de suite** ;
- l'application essaie d'abord de joindre le PSIM directement ;
- si le PSIM est injoignable (hors du site, sans le Wi-Fi du site), elle dépose la confirmation sur le **portail de suivi** (relais Internet). Le PSIM n'ouvre aucun port : c'est lui qui vient la chercher sur le portail, toutes les **5 secondes** quand un incident est ouvert, toutes les **30 secondes** sinon ;
- en attendant, l'**escalade continue**. Le PSIM ne sait pas encore que l'alarme est vue, donc le niveau 2 peut être prévenu.

Le portail ne peut ni acquitter une alarme ni fabriquer une confirmation : chaque confirmation est signée avec la clé de l'appareil, que le portail n'a pas. Le PSIM vérifie avant d'acquitter :

- la signature, l'âge de la confirmation (moins de **24 heures**), que l'appareil est actif, et la zone de l'alarme ;
- qu'elle n'est pas antérieure à une **relance** de l'alarme (nouveau déclenchement, aggravation, confirmation) : la personne n'a pas vu ce qui sonne à présent.

Une confirmation acceptée apparaît au journal comme « acquitté depuis un appareil » (relais Internet). Une confirmation refusée laisse une trace au journal, sans acquitter. Par le relais, le PSIM ne renvoie pas de réponse à l'appareil : si l'alarme a été relancée, elle reste à acquitter et continue de suivre ses rappels. Une confirmation déjà traitée n'est jamais rejouée. Si le portail est injoignable, le PSIM réessaie en silence, et l'escalade continue entre-temps.

**Ce que voit le portail** : l'identifiant du site, les numéros d'appareil et d'incident, l'heure et la signature. **Aucun texte d'alarme.**

### Mise en service du relais

Le relais ne sert que si le portail de suivi est prêt :

1. **Portail** : hébergé en **HTTPS public** (à faire par le client ; rien n'est déployé par ce dépôt). Derrière son proxy HTTPS, sa configuration porte `PORTAL_TRUST_PROXY=1`.
2. **PSIM** : dans le `.env`, renseigner `PSIM_PORTAL_URL`, `PSIM_PORTAL_SITE_ID`, `PSIM_PORTAL_KEY`, avec `PSIM_PORTAL_EVERY_S` différent de `0`. Si l'adresse donnée aux appareils doit différer de celle du portail, renseigner aussi `PSIM_ALERT_RELAY_URL` (https, sans `/api/...` à la fin ; `http` n'est toléré que vers cette machine, pour les essais). Sans elle, l'adresse est déduite de `PSIM_PORTAL_URL`, seulement si elle est en https et non locale. Puis redémarrer le PSIM.
3. **Appareils** : le PSIM ne relève le portail que s'il existe au moins un appareil d'alerte actif et appairé. Chaque appareil reçoit les informations du relais quand il **joint le PSIM** ; il faut donc qu'il l'ait fait au moins une fois après la mise en service du portail, et à nouveau après un `rotate-site-key`, qui annule aussi les jetons du site.
4. **Essai** : couper le Wi-Fi du téléphone (données mobiles seules), appuyer sur « J'ai vu » sur une alarme d'essai réelle (un incident ouvert ; le bouton « essai » du panneau n'ouvre pas d'incident), puis vérifier dans le PSIM que l'acquittement apparaît **en moins d'une minute**.

Le protocole (formats, signatures, bornes) est décrit dans [docs/PORTAIL.md](PORTAIL.md), section « Relais des confirmations d'alarme ».

## 6. Contrat d'interface (développeurs des applications)

Cette section recopie le contrat du PSIM. Les exemples utilisent des valeurs **fictives**. Ce ne sont pas de vraies clés ni de vrais codes.

### 6.1 Règles générales

- **Transport** : HTTPS. Le certificat est celui de l'autorité locale du site, à récupérer sur `GET /api/agent-cert`.
- **Heures** : millisecondes depuis l'époque Unix (epoch), en nombre entier.
- **Erreurs** : le corps est `{"error": "message"}`.
- **Authentification**
  - Routes administrateur : session du PSIM, réservées à l'administrateur.
  - Routes appareil : en-tête `Authorization: Bearer <deviceKey>`. Jamais de cookie.
  - Appareil révoqué, suspendu ou inconnu : **401**.
- **`deviceKey`** : au format `pad_<id>_<43 caractères>`. Le PSIM ne garde que son empreinte (hash) : la clé ne peut pas être retrouvée côté PSIM. L'appareil la stocke de façon protégée et ne la journalise pas.

### 6.2 Routes administrateur

| Méthode | Route | Rôle |
|---|---|---|
| GET | `/api/alert-devices` | Liste des appareils |
| POST | `/api/alert-devices` | Ajouter un appareil, créer son code d'appairage |
| PATCH | `/api/alert-devices/:id` | Modifier un appareil |
| DELETE | `/api/alert-devices/:id` | Supprimer (révoquer) un appareil |
| POST | `/api/alert-devices/:id/test` | Envoyer un essai |

**Objet `device`** (présent dans les réponses ci-dessous) :

| Champ | Type | Sens |
|---|---|---|
| `id` | nombre | Identifiant de l'appareil |
| `label` | texte | Nom donné par l'administrateur |
| `level` | 1 ou 2 | Niveau de prévenance |
| `zones` | tableau, ou `null` | Zones suivies ; `null` = toutes les zones |
| `platform` | `android` ou `windows` | Plateforme |
| `active` | booléen | `false` = suspendu |
| `createdAt` | epoch ms | Date de création |
| `lastSeenAt` | epoch ms, ou `null` | Dernier contact avec le PSIM |
| `paired` | booléen | L'appareil s'est appairé |
| `pairExpiresAt` | epoch ms, ou `null` | Fin de validité du code d'appairage |
| `push` | booléen | Joignable hors du site : jeton push enregistré et Google configuré |

**GET `/api/alert-devices`** — réponse : tableau d'objets `device`.

```json
[
  {
    "id": 3,
    "label": "Tablette accueil",
    "level": 1,
    "zones": ["Zone exemple A"],
    "platform": "android",
    "active": true,
    "createdAt": 1798761600000,
    "lastSeenAt": 1798848000000,
    "paired": true,
    "pairExpiresAt": null,
    "push": true
  }
]
```

**POST `/api/alert-devices`** — corps : `{label, level, zones, platform}` (`zones` : tableau, ou `null` pour toutes les zones). Réponse **201** :

```json
{
  "device": {
    "id": 4,
    "label": "Téléphone ronde",
    "level": 2,
    "zones": null,
    "platform": "android",
    "active": true,
    "createdAt": 1798761600000,
    "lastSeenAt": null,
    "paired": false,
    "pairExpiresAt": 1798762500000,
    "push": false
  },
  "pairCode": "EXEMPLE234",
  "pairUrl": "psimalerte://pair?url=https%3A%2F%2Fpsim.exemple.fr%3A3033&code=EXEMPLE234",
  "expiresAt": 1798762500000,
  "qrSvg": "<svg xmlns=\"http://www.w3.org/2000/svg\">…</svg>",
  "urlWarning": null
}
```

`pairUrl` est l'adresse contenue dans le QR code : `psimalerte://pair?url=<PSIM_PUBLIC_URL encodé>&code=<CODE>`. Le code fait **10 caractères** en base32 : lettres **majuscules** A à Z et chiffres 2 à 7. À la saisie, les minuscules, les espaces et les tirets sont acceptés. Il est valable **15 minutes**, à **usage unique**.

**PATCH `/api/alert-devices/:id`** — corps : un ou plusieurs champs parmi `label`, `level`, `zones`, `active`. Réponse : l'objet `device` mis à jour.

```json
{ "level": 2, "zones": ["Zone exemple A", "Zone exemple B"], "active": false }
```

**DELETE `/api/alert-devices/:id`** — pas de corps. Réponse **204**.

**POST `/api/alert-devices/:id/test`** — pas de corps. Réponse :

```json
{ "ok": false, "error": "appareil non joignable" }
```

Pour un envoi réussi : `{"ok": true, "error": null}`.

**Erreurs des routes administrateur** :

| Code | Cas |
|---|---|
| 400 | Saisie invalide (libellé, niveau, plate-forme, zone inconnue ou liste de zones vide) |
| 401 / 403 | Pas de session, ou compte non administrateur |
| 404 | Appareil introuvable |
| 409 | Libellé déjà pris ou réservé (nom d'un compte ou du système), ou plafond de 100 appareils atteint |

### 6.3 Appairage (public)

**POST `/api/alert/pair`** — corps : `{code, platform}`. Réponse :

```json
{
  "deviceKey": "pad_3_<43 caractères>",
  "deviceId": 3,
  "label": "Tablette accueil",
  "siteName": "Site exemple"
}
```

| Code | Cas |
|---|---|
| 400 | Plate-forme invalide (le code n'est pas consommé) |
| 401 | Code invalide ou expiré (usage unique, 15 minutes) |
| 429 | Après **10 essais ratés par minute et par adresse IP** |

Après un appairage réussi, le code ne peut plus servir. L'appareil garde `deviceKey` et s'identifie ensuite avec l'en-tête `Authorization: Bearer <deviceKey>`.

### 6.4 Routes appareil

Toutes ces routes demandent `Authorization: Bearer <deviceKey>`. Appareil révoqué, suspendu ou inconnu : **401**.

**GET `/api/alert/me`** — réponse :

```json
{
  "deviceId": 3,
  "label": "Tablette accueil",
  "level": 1,
  "siteName": "Site exemple",
  "push": {
    "projectId": "projet-exemple",
    "appId": "<ID d'application Firebase>",
    "apiKey": "<clé API Firebase>",
    "senderId": "<numéro de l'expéditeur>"
  },
  "relay": {
    "url": "https://suivi.exemple.com",
    "siteId": "site-exemple",
    "token": "<jeton de 64 caractères hexadécimaux>"
  }
}
```

`push` vaut `null` si Firebase n'est pas configuré sur le PSIM, et toujours pour un appareil **Windows**.

`relay` vaut `null` tant que le portail de suivi n'est pas configuré pour ce site (section 5). Sinon :

- `url` : adresse de base du portail (sans `/api/...`) ;
- `siteId` : identifiant du site chez le portail ;
- `token` : jeton à envoyer dans l'en-tête `X-Relay-Token`.

L'appareil garde ces valeurs. Il faut donc qu'il ait joint le PSIM au moins une fois après la mise en service du portail, et à nouveau après un `rotate-site-key`. Le format de la confirmation et la signature sont dans [docs/PORTAIL.md](PORTAIL.md), section « Relais des confirmations d'alarme ».

Les valeurs ci-dessus sont des emplacements à remplacer, pas des valeurs réelles.

**PUT `/api/alert/push-token`** — corps : `{"pushToken": "<jeton FCM de l'appareil>"}`. Réponse **204** ; **400** si le jeton est invalide, **409** pour un appareil Windows. Si Google répond que le jeton n'est plus valide (`UNREGISTERED`), le PSIM efface le jeton : l'application doit le renvoyer à chaque démarrage.

**GET `/api/alert/alarms`** — réponse :

```json
{
  "serverTime": 1798761600000,
  "alarms": [
    {
      "id": 42,
      "severity": "critical",
      "title": "ALARME INCENDIE - Détecteur exemple",
      "zone": "Zone exemple A",
      "floor": "RDC",
      "category": "fire",
      "openedAt": 1798761540000,
      "status": "open",
      "ackedAt": null,
      "ackedBy": null,
      "ring": true
    }
  ],
  "test": null
}
```

- `alarms` : incidents non clos des zones de l'appareil, plus ceux pour lesquels le PSIM l'a désigné quand personne ne couvre la zone.
- `severity` : `critical` ou `warning`.
- `category` : `fire`, `intrusion`, `access`, `environment`, `energy` ou `people`.
- `status` : `open` ou `acknowledged`.
- `ring` : vrai quand le statut est `open` et que l'appareil est de niveau 1, ou de niveau 2 sur une alarme escaladée depuis son dernier acquittement (section 4). Faux pour un appareil de niveau 2 avant l'escalade : l'alarme figure dans la liste et peut être acquittée, sans sonner.
- `test` : `null`, ou l'essai envoyé il y a moins de 60 secondes : `{"id": 7, "sentAt": 1798761600000}`.

**POST `/api/alert/alarms/:id/ack`** — corps JSON **facultatif** : `{"ts": 1798761600000}`, l'heure de l'appui sur « J'ai vu ». Réponse : `{"alarm": {...}}`, même forme qu'un élément de `alarms`, avec `status: "acknowledged"`. L'acteur enregistré est le nom (`label`) de l'appareil.

| Code | Cas |
|---|---|
| 400 | `ts` présent mais qui n'est pas un nombre entier positif |
| 404 | Alarme hors de la portée de l'appareil (autre zone, inexistante, ou close) |
| 409 | Alarme déjà acquittée |
| 409 | « Alarme relancée depuis » : `ts` est antérieur à la dernière ouverture, aggravation, confirmation ou relance de l'alarme ; rien n'est acquitté |

Sans corps, ou avec `ts` à `null`, l'alarme est acquittée sans ce contrôle.

Quand le PSIM est injoignable, la même confirmation part vers le portail (`POST {relay.url}/api/relay/ack`, en-tête `X-Relay-Token`) au lieu de cette route. En cas de réessai, **renvoyer la même confirmation** (même `ts`, même signature), sans en signer une nouvelle.

**Recommandations pour les applications :**

- envoyer `ts` **au moment de l'appui**, et le conserver tel quel si l'envoi est différé ;
- l'exprimer à **l'heure du PSIM** : corriger l'horloge de l'appareil avec l'écart mesuré entre elle et le `serverTime` de `/api/alert/alarms`. Sinon un appareil en retard verrait ses acquittements refusés ;
- après un 409 « Alarme relancée depuis », relire les alarmes et **redemander une confirmation** à la personne. Ne pas renvoyer l'ancien `ts`.

### 6.5 Message Firebase (FCM)

Message de type **data seul** : pas de bloc `notification`. Priorité **HIGH**, durée de vie (ttl) **3600 secondes**. **Tous les champs sont des chaînes**.

```json
{
  "data": {
    "v": "1",
    "kind": "opened",
    "incidentId": "42",
    "ring": "1",
    "severity": "critical",
    "title": "ALARME INCENDIE - Détecteur exemple",
    "body": "Détail fictif de l'alarme",
    "zone": "Zone exemple A",
    "sentAt": "1798761600000"
  }
}
```

- `kind` : l'un des types de la section 4.
- `incidentId` : chaîne vide `""` pour un message sans incident.
- `ring` : `"1"` fait sonner l'appareil, `"0"` est une simple notification.

### 6.6 Récapitulatif des codes

| Route | Réussite | Erreurs |
|---|---|---|
| GET `/api/alert-devices` | tableau | 401, 403 |
| POST `/api/alert-devices` | 201 | 400, 401, 403, 409 |
| PATCH `/api/alert-devices/:id` | objet `device` | 400, 401, 403, 404, 409 |
| DELETE `/api/alert-devices/:id` | 204 | 401, 403, 404 |
| POST `/api/alert-devices/:id/test` | `{ok, error}` | 401, 403, 404 |
| POST `/api/alert/pair` | objet d'appairage | 400 (plate-forme invalide), 401 (code invalide ou expiré), 429 (10 essais ratés par minute et par IP) |
| GET `/api/alert/me` | objet `me` | 401 |
| PUT `/api/alert/push-token` | 204 | 400, 401, 409 (Windows) |
| GET `/api/alert/alarms` | `{serverTime, alarms, test}` | 401 |
| POST `/api/alert/alarms/:id/ack` | `{alarm}` | 400 (`ts` invalide), 401, 404 (hors de portée ou alarme close), 409 (déjà acquittée, ou relancée depuis) |

**Certificat** : `GET /api/agent-cert` (public) donne l'autorité locale du site, à installer sur l'appareil (section 2, étape 2).
