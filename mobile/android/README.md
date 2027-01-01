# Alerte PSIM (Android)

Le téléphone sonne comme pour un appel quand une alarme arrive : écran d'alarme au-dessus de l'écran verrouillé,
sirène sur le volume **Alarme** (même en silencieux) et vibration, jusqu'à **J'ai vu**.

Android 8 ou plus. Kotlin, sans bibliothèque en dehors de Firebase Messaging.

## Obtenir l'APK

Aucun JDK ni SDK n'est nécessaire sur le poste : GitHub Actions compile
(`.github/workflows/android.yml`, tests unitaires puis `assembleDebug`). L'APK est l'artefact **psim-alerte-apk**
de l'exécution. En local, avec Gradle 8.10.2, JDK 17 et le SDK 35 : `gradle testDebugUnitTest assembleDebug`.

L'APK est signé avec une clé de débogage **différente à chaque compilation** : pour mettre à jour, désinstaller
l'ancienne version, installer la nouvelle, puis associer à nouveau le téléphone. Avant une diffusion aux équipes,
prévoir une clé de signature fixe, gardée hors du dépôt (il est public).

## Mettre un téléphone en service

1. Installer l'APK (autoriser l'installation depuis le navigateur ou le gestionnaire de fichiers).
2. Installer le certificat du site : dans l'application, **Aide : certificat du site**. Le certificat vient de
   `https://<psim>/api/agent-cert`.
3. Sur le PSIM, créer l'appareil (canal « Application d'alerte »), puis scanner le QR ou saisir l'adresse et le code
   (valable 15 minutes, une seule fois). L'adresse doit être en `https`.
4. Accorder ce que l'écran demande : notifications, alerte plein écran, économie de batterie, Ne pas déranger.
   Sur Xiaomi, Redmi, Tecno, Infinix : activer aussi le **Démarrage automatique**.
5. **Tester la sonnerie**, puis faire un essai depuis le PSIM, écran verrouillé.

## Réception hors du site

Firebase est configuré **à l'exécution** par le PSIM (aucun `google-services.json`). L'application Android à
déclarer dans la console Firebase porte le nom de paquet `ci.gamr.psimalerte`.

Hors de portée du PSIM, « J'ai vu » passe par le relais du portail si le PSIM en annonce un.

## À savoir

- Après un redémarrage du téléphone, la surveillance ne reprend qu'après le premier déverrouillage.
- « Ne pas déranger » réglé sur « silence total » coupe aussi la sirène.
- « Forcer l'arrêt » de l'application arrête toute surveillance jusqu'à sa réouverture.
- Si Android arrête la surveillance, un chien de garde la relance après quelques minutes ; s'il en est empêché, la
  notification « Surveillance arrêtée » permet de la relancer d'un toucher.
- Appareil suspendu au PSIM : le téléphone continue d'interroger toutes les 30 s et reprend seul à la réactivation.
- La surveillance continue consomme de la batterie : garder le téléphone chargé.

## Code

| Dossier | Contenu |
|---|---|
| `core/` | Décisions « sonner ou se taire », file d'acquittement, analyse des réponses (Kotlin pur, testé) |
| `data/` | `AlertCenter` (façade), réseau, stockage, clé chiffrée par le coffre Android |
| `ring/`, `push/` | Service de surveillance, sirène, notifications, écran d'alarme, FCM |
| `ui/` | État, association, aide au certificat |
