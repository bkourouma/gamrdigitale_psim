# Check-liste des essais terrain — Résidence KOUROUMA

Rédigée le 23 octobre 2026. Elle ordonne trois essais qui n'ont **jamais été faits sur du matériel réel** : le téléphone Android
(appels), l'application des agents (rondes, SOS) et le contrôleur d'accès Dahua. Elle ne remplace pas les guides détaillés, elle
dit dans quel ordre les suivre et ce qu'il faut constater. Aucun mot de passe, secret ni clé n'est écrit ici.

Guides détaillés : [TELEPHONE-ANDROID.md](TELEPHONE-ANDROID.md), [ESSAI-AGENTS-KOUROUMA.md](ESSAI-AGENTS-KOUROUMA.md),
[ACCES.md](ACCES.md) (§ 9, § 11), [gateway/docs/acces-dahua.md](../gateway/docs/acces-dahua.md) (section 11, recette),
[MISE-EN-SERVICE.md](MISE-EN-SERVICE.md), [MATRICE-ENGAGEMENTS-DEPLOIEMENT.md](MATRICE-ENGAGEMENTS-DEPLOIEMENT.md).

> **De vraies alarmes partiront.** Avant de commencer, prévenez tous les destinataires des alertes (e-mail, Telegram, appels)
> pour la durée des essais. Après chaque séance, clôturez les incidents d'essai en « fausse alarme », commentaire « essai ».

## 0. Prérequis communs (à cocher une fois)

| # | Prérequis | Comment le vérifier | Fait |
|---|---|---|---|
| 0.1 | Le PSIM et le téléphone sont sur le **même Wi-Fi**, en réseau **privé** côté Windows (pas le Wi-Fi invité, qui isole les appareils) | Paramètres Windows → Réseau → propriétés du réseau : « Privé » | ☐ |
| 0.2 | Adresse du PC **réservée dans le routeur** : `192.168.1.17` | Après un redémarrage du PC, `ipconfig` montre toujours `192.168.1.17` | ☐ |
| 0.3 | Port **3033** ouvert en entrée, profil « Privé » seulement (règle « PSIM 3033 (réseau privé) ») | Depuis le téléphone, `https://192.168.1.17:3033` répond (après installation du certificat, 2.1) | ☐ |
| 0.4 | `.env.production` : `PSIM_HOST=0.0.0.0` et `PSIM_PUBLIC_URL=https://192.168.1.17:3033` | Ouvrir le fichier ; ne rien y recopier ailleurs | ☐ |
| 0.5 | PSIM démarré par la tâche planifiée « PSIM » | `npm run check-agents:prod -- --live` : les 7 contrôles « système » sont OK | ☐ |
| 0.6 | Dernière sauvegarde datée de moins d'un jour (`psim.db`, `tls`, `.env.production`) | Le dossier existe dans `data-prod/` ; ne jamais le déplacer pendant l'essai | ☐ |
| 0.7 | Personnes prévenues, chronomètre, check-liste imprimée | | ☐ |

Règle d'or : **un essai à la fois, dans l'ordre 1 → 2 → 3**. Le téléphone Android sert aux deux premiers (passerelle d'appel
et téléphone des agents) : ne lancer l'essai 2 qu'après le 1, pour savoir lequel des deux réglages est en cause en cas de panne.

---

## 1. Essai du téléphone Android (appels) — durée : 1 h

Téléphone dédié (Redmi Note 14 Pro, HyperOS), carte SIM avec forfait d'appel, branché en permanence. Le montage n'a **jamais**
été validé sur un vrai téléphone : seul un faux téléphone local a servi aux tests.

| Étape | Action | Résultat attendu |
|---|---|---|
| 1.1 | Installer **MacroDroid**, accorder Téléphone/appels, notifications, affichage par-dessus les autres applications | Les trois autorisations sont affichées « accordées » |
| 1.2 | Réglages HyperOS : démarrage automatique **activé**, économiseur de batterie **Aucune restriction**, pop-up en arrière-plan **autorisé**, MacroDroid **verrouillé** dans les applications récentes | Après 10 min écran éteint, MacroDroid est toujours actif |
| 1.3 | Réserver l'adresse du téléphone dans le routeur et la noter | Elle reste la même après redémarrage du téléphone |
| 1.4 | Créer la macro : déclencheur *Serveur HTTP* (port `8080`, identifiant `psim-appel`) ; action *Appeler un numéro* ; contrainte sur le paramètre `token` | La macro apparaît « active » |
| 1.5 | **D'abord avec un numéro fixe dans l'action** : depuis le navigateur d'un autre appareil, ouvrir `http://<IP-DU-TELEPHONE>:8080/psim-appel?number=…&token=…` | Le téléphone compose le numéro (valide la chaîne réseau → macro → appel) |
| 1.6 | Remettre le numéro variable (`number`) | Le téléphone appelle le numéro passé dans l'adresse, pas un autre |
| 1.7 | Même requête avec un **mauvais** `token` | **Aucun** appel (la contrainte protège le téléphone) |
| 1.8 | Dans `.env.production`, ajouter `PSIM_PHONE_GATEWAY_URL` et `PSIM_PHONE_GATEWAY_TOKEN`, **sans** aucun `PSIM_VONAGE_*` (les deux ensemble bloquent le démarrage) ; redémarrer le PSIM avec l'accord du propriétaire | Le PSIM redémarre ; « Personnes prévenues » affiche « appel téléphonique (téléphone Android) » comme configuré |
| 1.9 | Administration → Personnes prévenues → **Envoyer un message de test** | Chaque numéro sonne **une fois** ; « Derniers envois » dit « accepté » |
| 1.10 | Éteindre le Wi-Fi du téléphone puis refaire le test | Échec **lisible** (« Téléphone-passerelle injoignable »), sans bloquer les autres canaux |
| 1.11 | Couper la connexion Internet du site, refaire le test | L'appel part quand même (le canal ne dépend pas d'Internet) |
| 1.12 | Déclencher une vraie alarme d'essai (détecteur) | Appel dans les délais attendus ; mesurer le délai au chronomètre et le noter |

À noter pour le retour : « accepté par le téléphone » ne veut pas dire « décroché » ; l'appel est muet (pas de voix de synthèse) ;
l'appel complète les messages écrits, il ne les remplace jamais.

Échecs fréquents : voir le tableau « Si ça ne marche pas » de [TELEPHONE-ANDROID.md](TELEPHONE-ANDROID.md) (401/403 = secret différent,
« envoyé » mais rien ne sonne = autorisation Téléphone ou pop-up refusé).

**Retour arrière 1** : retirer `PSIM_PHONE_GATEWAY_URL` et `PSIM_PHONE_GATEWAY_TOKEN` de `.env.production` (ou, si Vonage était
utilisé avant, remettre ses trois `PSIM_VONAGE_*` à la place), redémarrer le PSIM ; désactiver la macro MacroDroid. Aucune donnée du
PSIM n'est modifiée par cet essai.

---

## 2. Essai des agents — 1 soirée de préparation + 1 semaine de nuit

Suivre pas à pas [ESSAI-AGENTS-KOUROUMA.md](ESSAI-AGENTS-KOUROUMA.md). Plan : un agent volontaire, de 20 h à 8 h, rondes à
22 h, 00 h, 02 h et 04 h (20 min chacune), **QR d'abord, NFC NTAG213 ensuite**. Cadre légal : note écrite à l'agent et déclaration
ARTCI faites **avant** la première nuit (chapitre 9 du guide).

### 2.1 Préparation (soirée)

| Étape | Action | Résultat attendu |
|---|---|---|
| 2.1.1 | Installer sur le téléphone le certificat : `https://192.168.1.17:3033/api/agent-cert`, puis l'activer dans les réglages Android | La page `https://192.168.1.17:3033` s'ouvre **sans avertissement** |
| 2.1.2 | Créer les points de contrôle, le circuit, l'agent et le téléphone (guide, chapitre 5) | Les points apparaissent sur le plan |
| 2.1.3 | Imprimer, plastifier et poser les QR (35 mm) ; le NFC plus tard | Chaque QR est lisible à 30 cm |
| 2.1.4 | Appairer le téléphone, installer l'application sur l'écran d'accueil, accorder les autorisations, régler la batterie (chapitre 7) | L'icône s'ouvre sans barre d'adresse |
| 2.1.5 | Vérifier la cohabitation avec la passerelle d'appel (guide 7.5, 8.16) : un appel sortant du PSIM pendant que l'application est ouverte | L'appel part et l'application reste connectée |
| 2.1.6 | `npm run check-agents:prod -- --live` | Les 4 contrôles qui échouaient avant création (agent, téléphone, circuit, points) passent maintenant |

### 2.2 Première nuit (vous êtes présent) — chapitre 8 du guide

Dérouler **8.1 à 8.16** dans l'ordre. Les mesures à relever :

| Mesure | Objectif | Résultat |
|---|---|---|
| Alarme reçue sur le téléphone | < 10 s | ☐ ___ s |
| SOS reçu au poste de garde | < 5 s (99 %), aucun SOS perdu sans avertissement | ☐ ___ s |
| Autonomie sur 12 h de service | sans recharge | ☐ ___ % restant |
| Formation d'un agent | < 15 min | ☐ ___ min |
| Lecture des étiquettes (QR, saisie du code ; NFC dès qu'elles arrivent) | chaque méthode fonctionne | ☐ |

### 2.3 Nuits suivantes (6 nuits)

Suivi du 8.17 : rondes faites, rondes incomplètes, SOS, coupures du réseau, batterie. Clôturer chaque matin les incidents d'essai.

**Retour arrière 2** : (a) l'agent est retiré ou désactivé dans l'écran « Rondes » (Agents), le téléphone révoqué
(« Téléphones ») ; (b) les rondes peuvent être désactivées sans rien supprimer ; (c) pour reprendre l'état d'avant l'essai du
17/10, restaurer **seulement avec l'accord du propriétaire** `PSIM_HOST=127.0.0.1` et l'ancienne `PSIM_PUBLIC_URL` dans
`.env.production`, supprimer la règle de pare-feu « PSIM 3033 (réseau privé) », et redémarrer. Les sauvegardes faites avant l'essai
(`psim.db`, `tls`, `.env.production`) sont dans `data-prod/sauvegarde-avant-essai-agents-20261017/` : **ne restaurer `psim.db`
qu'en dernier recours** (cela efface tout ce qui a été enregistré depuis). Les postes qui ont installé le nouveau certificat peuvent le
laisser.

---

## 3. Essai du contrôleur Dahua (contrôle d'accès) — 1 demi-journée, avec l'installateur

Aucun contrôleur réel n'a encore été essayé. Tout ce qui est marqué « à qualifier » dans [ACCES.md](ACCES.md) § 9 se contrôle ici.
Faire la recette de la section 11 de [gateway/docs/acces-dahua.md](../gateway/docs/acces-dahua.md). **Une porte d'essai d'abord**,
pas une issue de secours.

Prérequis propres à cet essai : compte **dédié** sur le contrôleur (pas le compte administrateur), réseau du contrôleur isolé de
l'accès général, passerelle GAMR installée (heartbeat seul d'abord, `acces-dahua` en dernier), modèle exact et firmware **notés**,
et un installateur présent pour couper le courant.

| Étape | Action | Résultat attendu |
|---|---|---|
| 3.1 | Déclarer le contrôleur (écran Accès → Déclaration) avec `gatewayId` = nom du compte MQTT de la passerelle, puis ses portes | « Vu pour la dernière fois » se met à jour ; écart d'horloge < 2 min (sinon régler l'heure du contrôleur) |
| 3.2 | Badge **accepté** devant le lecteur | Passage « Accepté » dans le journal en quelques secondes, avec titulaire et porte |
| 3.3 | Badge **refusé** (inconnu) | Passage « Refusé » ; pas d'alarme isolée |
| 3.4 | Forcer la porte (ouverture sans badge) | Alarme « porte forcée » → incident, caméra liée affichée |
| 3.5 | Porte laissée ouverte au-delà du délai | Alarme « maintenue ouverte » à l'heure prévue |
| 3.6 | Vidéo à l'heure du passage (« Voir la vidéo ») | Le bon moment ; **noter** le décalage éventuel d'heure, le sous-flux, le délai d'écriture (ACCES.md § 9) |
| 3.7 | **Ouverture à distance** (impulsion) avec raison + mot de passe | Accusé « Accusée par l'équipement » ; la porte se referme seule ; mesurer le délai (objectif < 2 s) |
| 3.8 | Couper la passerelle ou le réseau du contrôleur | Le bouton d'ouverture se désactive (« Liaison coupée ») ; porte « Hors ligne » |
| 3.9 | Faire un passage **pendant** la coupure, puis rétablir | Le passage est récupéré (« reçu après coupure »), sans doublon |
| 3.10 | Redémarrer la passerelle | Aucun passage perdu ni dupliqué |
| 3.11 | **Coupure de courant de la serrure** | La porte **se libère** (sécurité positive, sans le PSIM) — c'est le dispositif matériel qui protège, pas le logiciel |
| 3.12 | Synchronisation : créer un titulaire de test, **Synchronisation → Activer**, recopier la clé affichée **une seule fois** dans la config du module | Le badge fonctionne sur le contrôleur ; « désactiver le badge » le refuse ensuite, avec `holder_id` au journal |
| 3.13 | Issue de secours : si la porte en est une, la déclarer comme telle des deux côtés (porte et actionneur) | Aucun ordre « verrouiller » n'est jamais envoyé ; une alarme incendie **n'ouvre jamais** les portes d'elle-même |

À ne **pas** faire avant la recette signée : activer « Tout ouvrir », une serrure sur une issue de secours, ou promettre le modèle
comme « qualifié » (voir la règle de publication de la matrice des engagements). Consigner modèle, firmware, versions, date et
signature dans la fiche de recette `qualification/` « controle-acces ».

**Retour arrière 3** : désactiver le module `acces-dahua` dans la configuration de la passerelle (le contrôleur continue de décider
seul : le PSIM ne prend jamais part à l'ouverture par badge) ; révoquer le compte dédié sur le contrôleur ; ne rien changer à la
configuration des badges sur le contrôleur sans l'installateur. Les passages d'essai se purgent seuls (90 jours) ; les incidents
d'essai se clôturent en « fausse alarme ».

---

## 4. Retour d'essai

| Essai | Date | Résultat (OK / réserves / échec) | Mesures | Signature |
|---|---|---|---|---|
| 1. Téléphone Android | | | | |
| 2. Agents (7 nuits) | | | | |
| 3. Contrôleur Dahua | | | | |

Reporter ensuite l'état dans [MATRICE-ENGAGEMENTS-DEPLOIEMENT.md](MATRICE-ENGAGEMENTS-DEPLOIEMENT.md) et, pour le modèle de
contrôleur, dans `qualification/registry.json` — seulement avec une recette **signée**.
