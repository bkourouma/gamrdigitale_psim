# Portail de suivi à distance

Un tableau de bord **pour le client**, sans vidéo en direct : état de chaque site, équipements, temps d'arrêt, incidents, statistiques. Il complète le PSIM, il ne le remplace pas : le PSIM reste sur chaque site et décide seul des alarmes. Le portail n'a **aucun moyen de commander le PSIM** et ne fabrique aucun ordre. Il fait une seule chose dans ce sens : garder les **confirmations d'alarme** déposées par les téléphones hors du site, que le PSIM vient chercher et vérifie lui-même avant d'acquitter (voir « Relais des confirmations d'alarme »).

```
 Site A (PSIM)  ──┐
 Site B (PSIM)  ──┼── résumé signé, toutes les 5 min (HTTPS, sortant) ──▶  Portail  ◀── client (navigateur, téléphone)
 Site C (PSIM)  ──┘
```

Le site appelle le portail, jamais l'inverse, y compris pour relever les confirmations : **rien n'est ouvert sur le réseau du client**.

## Essayer tout de suite

```bash
npm run portal:demo
```

Ouvrir http://127.0.0.1:4301. Comptes `prestataire`, `diallo` (direction, 4 sites), `kaloum` (un seul site), `autre` (autre client) ; le mot de passe est affiché dans le terminal. La démo recrée une base vierge (`portal-demo-data/`) avec treize sites dans des états différents (alarme, injoignable, équipement hors service, tout va bien). Elle montre aussi **une banque à deux régions** (« Banque du Fouta ») : `dg-banque` voit toute la banque, `dir-conakry` et `dir-haute-guinee` ne voient que leur région (un site muet et un site qui n'a jamais rien envoyé en Haute-Guinée ; une alerte énergie à Ratoma ; un incident « personne » à Kankan).

## Installer le portail

1. Créer `.env.portal` (jamais versionné) :

   ```
   PORTAL_ENV=production
   PORTAL_HOST=127.0.0.1             # le proxy HTTPS écoute dehors, le portail reste local
   PORTAL_PORT=4300
   PORTAL_TRUST_PROXY=1              # derrière le proxy : adresse réelle du client, cookie « Secure »
   PORTAL_MASTER_KEY=<64 caractères hexadécimaux>
   PORTAL_PUBLIC_URL=https://suivi.exemple.com
   # PORTAL_STALE_AFTER_S=900        silence au-delà duquel un site est « injoignable »
   ```

   Générer la clé : `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.

2. Placer un **proxy HTTPS** devant (IIS, nginx, Caddy). Sans HTTPS, mots de passe et sessions circulent en clair : le portail le dit au démarrage.
3. `npm run portal`.

## Ajouter un client, un site, des comptes

Tout se fait en ligne de commande : l'interface web est en lecture seule, il n'y a aucune page d'administration à attaquer depuis internet.

```bash
npm run portal:admin -- add-org "Groupe Diallo"
npm run portal:admin -- add-site "Groupe Diallo" entrepot-kaloum "Entrepôt Kaloum"
npm run portal:admin -- add-user diallo director --org "Groupe Diallo" --name "M. Diallo"
npm run portal:admin -- add-user kaloum site_manager --site entrepot-kaloum
npm run portal:admin -- list
```

| Rôle | Voit |
|---|---|
| `admin` (vous) | tous les clients et tous les sites |
| `director` | tous les sites de son organisation, ou seulement ceux de ses groupes (voir plus bas) |
| `site_manager` | un seul site |

### Clients à plusieurs sites : groupes, régions, agences

Pour une banque, une microfinance, une chaîne de boutiques : **organisation → groupes → sites**. Un groupe (région, agence, branche) peut avoir des **sous-groupes**, sur **deux niveaux au plus** (groupe puis sous-groupe). Un groupe a un **code** (minuscules, chiffres, tirets, 3 à 40 caractères) qui sert dans les commandes, et un nom affiché. Un site est dans **un seul** groupe ou dans aucun (« Sans groupe »), toujours de sa propre organisation.

```bash
npm run portal:admin -- add-group region-conakry Région Conakry --org "Banque du Fouta"
npm run portal:admin -- add-group agences-kaloum Agences de Kaloum --parent region-conakry
npm run portal:admin -- assign-site agence-kaloum-centre agences-kaloum
npm run portal:admin -- unassign-site agence-kaloum-centre           # retour à « Sans groupe »
npm run portal:admin -- rename-group region-conakry Région de Conakry
npm run portal:admin -- remove-group agences-kaloum                  # refusé si le groupe n'est pas vide
npm run portal:admin -- add-user dir-conakry director --org "Banque du Fouta" --groups region-conakry
npm run portal:admin -- limit-user dir-conakry region-conakry region-kankan   # limite (ou change la limite) d'un directeur
npm run portal:admin -- unlimit-user dir-conakry                     # il revoit toute son organisation
```

**Périmètre d'un compte.** Un `director` sans limite voit toute son organisation (siège « Sans groupe » compris). Un `director` **limité à des groupes** (directeur régional) ne voit que ces groupes et leurs sous-groupes, y compris ceux créés plus tard ; limité à un sous-groupe, il ne voit ni son groupe parent (même pas son nom) ni ses voisins. Les sites « Sans groupe » ne sont vus que d'un directeur non limité. Un compte marqué limité mais **sans aucun groupe ne voit rien** (jamais « toute l'organisation » par défaut). Un `site_manager` garde un seul site et ne voit aucun groupe ; `admin` voit tout. La limite est relue **à chaque requête** (changer le périmètre ou déplacer un site agit aussitôt, sans reconnexion) ; un groupe ou un site hors périmètre est « introuvable » (404), identique à un identifiant inexistant.

**Refus de la ligne de commande.** `remove-group` refuse un groupe qui contient des sites (même désactivés) ou des sous-groupes, et un groupe qui limite encore un compte (le supprimer élargirait en silence le périmètre de ce compte : changer d'abord sa limite). La base elle-même refuse trois niveaux, un site rangé dans le groupe d'une autre organisation, et une limite vers un groupe d'une autre organisation. Chaque geste (création, renommage, suppression, rattachement, limite) est écrit dans le journal du portail (`audit`).

**Ce que voit la direction.** Pour une organisation à groupes, l'accueil est un tableau de bord : groupes classés **du plus préoccupant au plus serein**, puis chaque groupe, sous-groupe et site, avec fil d'Ariane (organisation › groupe › site). Un directeur régional limité à un seul groupe arrive directement sur son groupe ; un prestataire qui suit plusieurs clients arrive sur la liste de ses clients. Par groupe :

- **états** des sites (alarme, muet, à surveiller, incident récent, sans mesure, en bon état) ; le pire état classe le groupe ; un groupe vide dit « Aucun site » ;
- **disponibilité du mois** : temps en service ÷ temps observé, **sur les sites mesurés seulement** (un site non mesuré ou muet depuis plus de 30 jours ne compte pas comme 100 %) ; l'écran dit sur combien de sites elle repose ;
- **sites muets** (plus de résumé récent) et sites **qui n'ont jamais rien envoyé**, nommés dans « À vérifier » ; leurs incidents encore ouverts sont des « derniers états connus », comptés à part des incidents confirmés ;
- **incidents ouverts** par catégorie (incendie, intrusion, accès, environnement, **énergie**, **personnes**) ;
- **indice de sécurité GAMR** : moyenne des sites évalués et site le plus exposé ; un site sans indice n'entre pas dans la moyenne (jamais compté pour 0), un site muet y compte avec son dernier indice connu, dit ;
- **contrôle d'accès** : nombre de portes des sites équipés et, parmi elles, celles **hors ligne** ou **en défaut** (sites qui répondent seulement). Les portes d'un site muet sont leur dernier état connu : elles figurent à part, dans « À vérifier », jamais dans le compte confirmé. Un groupe sans porte n'a pas cette ligne.

Un client sans groupe garde exactement l'écran d'avant.

Un compte reçoit un **mot de passe provisoire**, affiché une seule fois ; il ne voit rien tant qu'il ne l'a pas changé. Un site hors du périmètre d'un compte est « introuvable » (404), jamais « interdit » : on ne révèle pas qu'il existe.

## Mise à jour : le portail AVANT les PSIM

Le portail se met à jour **avant** les PSIM des sites : les groupes et le contrôle d'accès ne changent pas le format du résumé (`v: 1` ; le bloc `access` est un champ en plus, facultatif), donc les PSIM déjà déployés continuent d'envoyer sans rien changer, et un portail à jour accepte aussi les catégories `energy` et `people` envoyées par les PSIM de l'étape 2. L'inverse n'est pas vrai : un portail ancien refuserait ces catégories. Ordre : sauvegarder `portal-data/`, arrêter le portail, déployer le nouveau code, relancer (`npm run portal`), puis mettre à jour les PSIM site par site.

**Compatibilité du bloc `access` dans les deux sens.** Un portail ancien reçoit un résumé de PSIM récent sans erreur : il ne rejette pas les champs qu'il ne connaît pas, il ne garde que les siens et ignore `access` (HTTP 200, site affiché). Un PSIM ancien envoie un résumé sans bloc à un portail récent : accepté, la carte dit « Non transmis » s'il a des détecteurs d'accès et rien du tout sinon. Ces deux cas ont été essayés pour de vrai en faisant tourner le code d'avant (extrait de l'historique) contre le code récent, dans les deux sens. Un portail récent refuse en revanche un bloc `access` mal formé (type, borne, liste trop longue) avec une erreur 400 précise, comme il le fait pour l'indice de sécurité : le PSIM le voit comme un échec d'envoi (écran système, `portal.lastError`) et l'erreur précise est dans la réponse du portail.

À la première ouverture, le portail **migre sa base tout seul** (ajout de `site.group_id`, `portal_user.group_limited` et des tables de groupes) : opération unique, atomique, sans perte, notée dans le journal (`schema_migrated`) ; tous les sites existants restent « Sans groupe » et tous les comptes gardent leur périmètre d'avant. La ligne de commande `portal:admin` fait la même migration si elle ouvre la base la première. La table du relais (`relay_ack`) est créée de la même façon, sans toucher aux données existantes. Revenir à l'ancien code après migration est possible (les colonnes ajoutées sont ignorées) mais les groupes et limites ne seraient plus appliqués : un directeur limité verrait alors toute son organisation. Ne pas revenir en arrière sur un portail qui sert des directeurs régionaux sans d'abord lever leurs limites.

## Brancher le PSIM d'un site

`add-site` affiche trois lignes à copier dans le `.env.production` **de ce site**, puis redémarrer son PSIM :

```
PSIM_PORTAL_URL=https://suivi.exemple.com/api/ingest
PSIM_PORTAL_SITE_ID=entrepot-kaloum
PSIM_PORTAL_KEY=<clé propre à ce site>
```

`npm run check-config:prod` contrôle la configuration. L'état de l'envoi figure dans l'écran système du PSIM (`/api/system`, champ `portal`) ; trois échecs de suite déclenchent un avertissement. La clé d'un site n'est pas stockée : elle se dérive de la clé maîtresse. `rotate-site-key <site>` en produit une nouvelle (l'ancienne cesse de marcher) ; `site-env <site>` réaffiche les lignes.

## Ce qui part du site, ce qui n'en part jamais

Part : équipements (nom, zone, étage, état), disponibilité et périodes d'arrêt, incidents (heures, gravité, qualification), nombre de notifications, **indice de sécurité GAMR** (celui du site, celui de chaque zone, et un point par jour pour la tendance), et, si le site a des portes, un **bloc `access`** de simples comptes (voir ci-dessous).

Le bloc `access` (champ facultatif du résumé, absent d'un site sans porte déclarée) contient : `doors` (nombre de portes déclarées), `states` (nombre de portes par état du moment : hors ligne, en défaut, forcée, maintenue ouverte, ouverte, fermée, inconnu), `availability` (`upS`, `downS`, `unmonitoredS`, `pct` : disponibilité cumulée des portes sur la fenêtre de 35 jours, `pct` à `null` si rien n'a été observé) et `incidents` (sur la fenêtre : `total`, `forced`, `heldOpen`, `repeatedDenials`, `tamper`, `other`, plus `openNow` : ceux qui sont encore ouverts, et `byDay` : un compte par jour local, les jours sans incident omis). Il est calculé en lecture seule (`server/accessportal.ts`) ; l'état affiché d'une porte suit la même priorité que dans le PSIM : hors ligne, en défaut, forcée, maintenue ouverte, ouverte, fermée, inconnu.

Ne part **jamais** : adresses ou identifiants des caméras, images, comptes et noms d'opérateurs, commentaires d'incident, journal, destinataires de notification, notes d'évaluation des risques et nom de l'évaluateur. **Contrôle d'accès** : aucun nom de titulaire, aucun numéro de badge, aucune référence de titulaire, aucun identifiant ni adresse de contrôleur, aucun nom de porte dans le bloc (les détecteurs-portes figurent dans la liste des équipements comme n'importe quel détecteur), et **aucun nombre de passages**, même agrégé : le portail ne reçoit que des comptes de portes, d'états et d'incidents. C'est vérifié par des tests (`test/portal-access-privacy.test.ts` : un site avec contrôleur, passages nominatifs, refus répétés et porte forcée ; tous les envois et toutes les réponses du portail pour chaque rôle, plus la base du portail, sont fouillés).

## Relais des confirmations d'alarme

Une personne hors du site reçoit une alarme sur son téléphone et la confirme. Son téléphone ne peut pas joindre le PSIM (aucun port ouvert chez le client) : il dépose la confirmation sur le portail, et le PSIM vient la chercher.

```
 téléphone ── POST /api/relay/ack (jeton) ──▶  Portail (file d'attente, 24 h)  ◀── POST /api/relay/pull (signé, sortant) ── PSIM
```

**Le portail transporte, le PSIM décide.** Il y a deux secrets différents :

- le **jeton** (`X-Relay-Token`) prouve au portail que l'appareil a été déclaré par ce site. Il dérive de la clé du site ;
- la **signature** (`sig`) prouve au PSIM que c'est bien cet appareil qui confirme cet incident. Elle dérive de la clé de l'appareil, que le portail n'a pas : il ne peut ni la vérifier ni la fabriquer. Un portail compromis peut retarder ou perdre des confirmations, pas acquitter une alarme.

« `queued` » veut donc dire « déposé sur le portail », **pas** « alarme acquittée » : l'application doit le dire ainsi.

> **HTTPS public obligatoire.** Le relais ne sert que si le portail est joignable depuis Internet en HTTPS. En HTTP, le jeton circulerait en clair. Derrière le proxy, `PORTAL_TRUST_PROXY=1` est nécessaire : sans lui, tous les appareils semblent venir de l'adresse du proxy et partagent le même compteur de refus.

### Format

`POST /api/relay/ack` (application), corps de 1 ko au plus, non compressé :

```
X-Relay-Token: <jeton>
{"siteId":"site-exemple","deviceId":7,"incidentId":42,"ts":1767225600000,"sig":"<64 hexadécimaux>"}
→ 202 {"status":"queued"}
```

- `deviceId` et `incidentId` : entier positif, ou sa forme décimale en chaîne (`"42"`, jamais `"042"`). Le jeton et la signature utilisent toujours cette forme décimale.
- `ts` : heure de la confirmation en millisecondes, **nombre** ; moins de 24 h, et pas plus de 10 minutes dans le futur.
- Un champ inconnu est ignoré et n'est pas conservé.

`POST /api/relay/pull` (PSIM), corps de 16 ko au plus, signé **comme un envoi de résumé** (`X-Psim-Site`, `X-Psim-Timestamp`, `X-Psim-Signature` sur le corps brut) :

```
{"done":[12,13]}
→ 200 {"acks":[{"id":14,"deviceId":7,"incidentId":42,"ts":1767225600000,"sig":"…"}]}
```

- Le corps contient **exactement** la clé `done` (500 identifiants au plus, liste vide permise). La signature des envois ne couvre pas le chemin appelé : c'est cette forme stricte qui rend un résumé capturé inutilisable ici.
- Les identifiants de `done` sont retirés d'abord, puis le portail remet ce qui reste, **200 au plus**, du plus ancien au plus récent. Une confirmation est remise à chaque relève tant qu'elle n'est pas dans `done`.

| Réponse | Sens |
|---|---|
| `400` | corps mal formé, ou heure trop éloignée (message « horloge ») |
| `401` | jeton ou signature faux, site inconnu ou désactivé : **même réponse dans tous les cas** ; ou horloge du PSIM décalée de plus de 10 minutes |
| `413`, `415` | corps trop gros, corps compressé |
| `429` | trop de demandes (`Retry-After` donne l'attente), ou file pleine |

### Calculs et vecteurs de test

Les calculs sont dans `portal/relayproto.ts`, qui ne dépend que de `node:crypto` : le PSIM s'en sert aussi.

- jeton = hex HMAC-SHA256(clé du site, `relay\n{siteId}\n{deviceId}`). La clé du site est la **chaîne** hexadécimale de `PSIM_PORTAL_KEY`, pas ses octets décodés.
- empreinte = hex minuscule de SHA-256(clé d'appareil).
- signature = hex HMAC-SHA256(empreinte, `ack\n{siteId}\n{deviceId}\n{incidentId}\n{ts}`). Là aussi, la clé est le **texte** de l'empreinte (64 caractères ASCII).

`\n` est un saut de ligne seul (0x0A), sans saut final. Valeurs factices, obtenues avec Python et OpenSSL, sans le code du portail :

| Donnée | Valeur |
|---|---|
| clé du site | `0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef` |
| `siteId` / `deviceId` / `incidentId` | `site-exemple` / `7` / `42` |
| `ts` | `1767225600000` |
| clé d'appareil | `pad_7_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA` |
| **empreinte** | `0608c53734cc27070db45acc3f9b86bebbfe02d1d1c75ccef152f0050fdf4cd3` |
| **jeton** | `9818e2758fd2f6806cc92023ce49295f00752c5626200332288fd6f98e8c8008` |
| **signature** | `7c80dae1e51d5e7d311a5fe7f0ee92552039f6a060e2b7c84fad507363e930e6` |

### Bornes

| Borne | Valeur |
|---|---|
| Durée de vie | 24 h à partir de `ts` ; filtrée à la lecture, purgée au démarrage, toutes les heures et, pour le site concerné, lors d'un dépôt |
| En attente par appareil | 20 |
| En attente par site | 1000, soit 50 appareils entièrement saturés : un seul appareil n'en occupe que 2 % |
| Demandes **refusées** par minute et par adresse | 30, avec un compteur séparé pour chaque route |
| Demandes par minute et par appareil authentifié | 30 |
| Relèves par minute et par site authentifié | 120 (un PSIM en fait 12 au plus) |
| Mémoire de chaque limiteur | 5000 clés ; au-delà, les plus anciennes sont oubliées |

- **Rien n'est évincé.** Les plafonds par appareil et par site portent sur les lignes réellement stockées : à chaque dépôt, les confirmations périmées du site sont d'abord supprimées. Une confirmation encore valide n'est jamais retirée pour faire de la place : au plafond, c'est la nouvelle qui est refusée. Deux confirmations du même incident qui diffèrent par l'heure ou la signature coexistent : une fausse ne peut pas prendre la place de la vraie. Un renvoi strictement identique ne crée rien et répond `202`, même au plafond.
- **Un tiers ne bloque pas les autres.** Les téléphones d'un même opérateur mobile partagent souvent une adresse publique. La limite par adresse ne compte donc que les refus et s'applique **après** la vérification : une demande valide passe toujours, même si quelqu'un inonde le portail depuis la même adresse. En contrepartie, cette limite n'allège pas le travail du portail : chaque demande refusée coûte une vérification (environ 25 µs sur le poste de développement) et n'écrit jamais en base. Un flot massif se traite au niveau du proxy HTTPS ; y prévoir une limite de connexions **large**, pour la même raison d'adresses partagées.
- **Adresses IPv6** : comptées par réseau /64, car un seul abonné dispose de tout le sien.
- **Journaux** : la console reçoit une ligne par confirmation acceptée (site, appareil, incident) et au plus une ligne par minute et par route pour les refus. Ni jeton, ni signature. Une confirmation jamais relevée par le PSIM et encore stockée à la purge périodique est notée dans le journal du portail (`relay_ack_expired`, une ligne par site). Celle qu'un dépôt du même site a retirée entre-temps, une fois périmée, n'y figure pas.

### Ce que le PSIM doit faire

- **Marquer `done` toute entrée traitée, valide ou non** : signature fausse, appareil révoqué, incident inconnu ou déjà acquitté. Une entrée jamais marquée revient à chaque relève et finit par masquer les suivantes (200 par relève).
- Vérifier lui-même la signature (comparaison à durée constante), l'âge (`ts` de moins de 24 h, tolérance de 10 minutes vers le futur), que l'appareil est actif, et sa zone. Le portail ne sait pas qu'un appareil est révoqué : son jeton reste accepté au dépôt.
- Traiter une entrée déjà vue sans effet : la même confirmation peut revenir (réponse perdue) ou revenir sous un autre `id` (l'application a réessayé après la relève). Ne pas se fier à `id` seul pour reconnaître un doublon, car il peut repartir en arrière si la base du portail est restaurée.
- Découper `done` au-delà de 500 identifiants, et relever de nouveau tout de suite quand il reçoit 200 entrées.
- Adresse de relève : `new URL('relay/pull', PSIM_PORTAL_URL)`, puisque `PSIM_PORTAL_URL` se termine par `/api/ingest`. Un portail pas encore mis à jour répond `404` : ce n'est pas une panne de l'envoi des résumés.

Côté application : en cas de réessai, **renvoyer la même confirmation** (même `ts`, même `sig`) plutôt qu'en signer une nouvelle, qui prendrait une place de plus. `rotate-site-key` annule aussi les jetons du site : un téléphone ne peut plus utiliser le relais avant d'avoir rejoint le PSIM pour recevoir le nouveau.

## Comment lire les chiffres

- **Disponibilité** = temps où les équipements suivis (détecteurs et caméras réelles) étaient en service ÷ temps observé. Une alarme est un détecteur qui *fonctionne* : elle ne compte pas comme une panne.
- **Temps non surveillé** : quand le PSIM d'un site était arrêté, on ne sait pas ce qui s'est passé. Ce temps n'est compté ni disponible ni indisponible ; il est montré à part (« Surveillance interrompue »).
- **Caméras** : le PSIM teste chaque minute (`PSIM_CAMERA_CHECK_S`) la connexion réseau de chaque caméra réelle, sans identifiants ni image. « Hors ligne » après 3 échecs de suite (daté du premier), « en service » au premier succès. Cela prouve que **l'appareil répond**, pas que l'image est bonne ; derrière un enregistreur, toutes les voies partagent son adresse et tombent ensemble. Une caméra simulée, ou pas encore testée, reste « Non mesuré », sans pourcentage. Une caméra injoignable apparaît dans le journal du PSIM (« Caméra injoignable ») et dans son écran Système ; elle n'ouvre pas d'incident et ne prévient personne.
- **Contrôle d'accès** (carte de la Synthèse d'un site ; pas de carte pour un site sans porte) : nombre de portes, **états du moment** (un mot et une forme pour chaque : jamais la couleur seule), **disponibilité des portes** sur les 35 derniers jours (même méthode que ci-dessus : une porte hors ligne ou en défaut est comptée en panne, une porte jamais observée ne donne aucun pourcentage), **incidents d'accès** de la fenêtre par type (porte forcée, maintenue ouverte, série de refus de badge, sabotage, autre) et combien sont encore ouverts. Un site injoignable montre ses portes « au dernier signal ». Un site dont le PSIM est plus ancien (ou dont les portes ne sont pas déclarées dans le contrôle d'accès) mais qui a des détecteurs d'accès affiche « Non transmis » : le portail n'invente rien. L'historique long des incidents d'accès est celui des incidents du portail (catégorie « accès »), pas le bloc, qui ne porte que la fenêtre du dernier envoi.
- Moyennes sur plusieurs jours **pondérées par le temps observé** ; délais en **médiane**.
- Aucun jour manquant n'est inventé : un site récent affiche « mesures disponibles depuis le… ».
- Le portail conserve les jours qui sortent de la fenêtre de 35 jours envoyée par le site : c'est lui qui garde l'historique long.
- **Indice de sécurité GAMR** (de 1 à 60) : calculé par le PSIM du site (probabilité × vulnérabilité × répercussions, zone par zone ; l'indice du site est celui de sa zone la plus exposée), avec les mêmes seuils partout : Faible ≤ 8, Modéré ≤ 20, Élevé ≤ 36, Critique ≤ 60. Le portail ne recalcule rien : il affiche ce que le site envoie, daté. Une zone non évaluée est « à évaluer », sans note ; un site dont le PSIM est plus ancien n'envoie pas d'indice et le portail le dit (« non transmis ») ; un site injoignable garde son dernier indice connu, avec sa date. Le portail garde un point par jour au-delà des 35 jours envoyés.

## Sécurité

- Chaque envoi est signé (HMAC-SHA256 du corps, identifiant du site et horodatage) avec la clé du site. Horodatage hors de ±10 min refusé (rejeu), signature fausse, site inconnu ou désactivé : **même réponse**, rien ne révèle quels sites existent.
- Contenu reçu validé champ par champ (types, bornes, caractères de contrôle) ; seuls les champs connus sont conservés. Un résumé plus ancien que le dernier reçu est ignoré.
- Mots de passe hachés (scrypt), 12 caractères minimum, 5 échecs par minute et par adresse/compte, sessions de 12 h dont seule l'empreinte est stockée, coupées aussitôt qu'un compte est désactivé ou son mot de passe changé.
- Cookie `HttpOnly` + `SameSite=Strict` (+ `Secure` derrière HTTPS), origine vérifiée sur les écritures, politique de sécurité de contenu stricte (aucun script ni style en ligne).
- Les deux routes du relais (`/api/relay/ack`, `/api/relay/pull`) sont sans session, comme la réception des résumés : leurs protections et leurs bornes sont décrites dans « Relais des confirmations d'alarme ».
- **Sauvegarder `portal-data/`** : elle contient la base et, si `PORTAL_MASTER_KEY` n'est pas défini, `master.key`. Perdre la clé maîtresse oblige à reconfigurer **tous** les sites.

## Ce que le portail ne fait pas encore

- **Il n'alerte personne** quand un site devient injoignable : il l'affiche, c'est tout. Un site mort ne prévient pas ; c'est au portail de le faire (e-mail ou WhatsApp au prestataire).
- Pas de mode « maintenance annoncée » : une intervention planifiée compte comme un arrêt.
- Pas de rapport mensuel PDF par client.
- Pas de mesure de la qualité de l'image des caméras ni de l'état des enregistreurs (disques, jours de vidéo conservés) : seulement « l'appareil répond-il ? ».

## Tests

`npm test` couvre l'historique des états, le résumé, la signature, la réception, les accès et le périmètre. Les tests de périmètre ont été vérifiés par mutation : en cassant volontairement le filtre par organisation, cinq d'entre eux échouent.

Contrôle d'accès (F28) : `test/portal/accesssummary.test.ts` (bloc absent sans porte, chiffres sur un jeu connu, disponibilité, incidents par type, porte retirée, validation hostile, périmètre et groupes, vieux résumés sans bloc), `test/portal-access-privacy.test.ts` (aucun marqueur nominatif nulle part ; vérifié par mutation : ajouter volontairement une adresse de contrôleur au bloc du PSIM fait échouer le test sur le résumé et sur le corps envoyé, et la conserver côté portail le fait échouer sur la base du portail) et `test/e2e-portal-access.test.ts` (vrai PSIM, vrai portail, vrais messages de passage).

Niveau groupe (`test/portal/groups-*.test.ts`) : migration d'une base ancienne (schéma exact d'avant, copié dans `test/portal/fixtures/`), périmètre (un compte limité à un groupe ne lit aucune donnée d'un autre groupe par aucune route, identifiants de groupe et de site devinés compris), agrégats avec sites muets et non mesurés, commandes d'administration (fonctions et processus réel), catégories énergie et personnes. Vérifié par mutation : retirer le filtre de groupe de `visibleSites` ou de `visibleGroups`, ignorer la limite dans `principalFor`, rendre « limité sans groupe » ouvert, laisser passer un groupe hors périmètre sur `/api/groups/:id`, compter un site non mesuré comme 100 % ou un site muet parmi les incidents confirmés : à chaque fois des tests échouent.

Relais des confirmations (`test/portal/relay.test.ts`) : vecteurs de test, parcours complet, refus identiques, corps hostiles, plafonds sans éviction, expiration et purge (y compris par le vrai `main.ts`), étanchéité entre sites, rejeu, débit, et absence du jeton et de la signature dans les journaux.
