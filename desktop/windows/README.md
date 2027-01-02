# PsimAlerte

PsimAlerte est une petite application pour les postes de garde Windows. Elle
reste près de l'horloge et interroge le PSIM toutes les 3 secondes. Quand une
alerte arrive, une fenêtre rouge s'affiche et la sirène retentit, jusqu'à ce
que quelqu'un clique sur « J'ai vu ».

## Installer

1. Copiez le fichier `PsimAlerte.exe` sur le poste de garde.
2. Double-cliquez sur `PsimAlerte.exe` pour le lancer.

Windows peut afficher un avertissement du type « Windows a protégé votre
ordinateur ». C'est normal : le programme n'est pas signé par un éditeur connu.
Si le fichier vient bien de votre installateur, cliquez sur « Informations
complémentaires », puis sur « Exécuter quand même ». Ne faites cela que pour un
fichier reçu de votre installateur.

## Associer le poste au PSIM

1. L'administrateur crée l'appareil dans le PSIM. Le PSIM donne alors un code à
   usage unique, valable 15 minutes.
2. Dans PsimAlerte, saisissez l'adresse du PSIM, par exemple
   `https://192.168.1.10:3033`, puis le code. Vous pouvez aussi coller le lien
   fourni par l'administrateur.

Le code ne sert qu'une fois. S'il a expiré, demandez-en un nouveau.

## Certificat de sécurité

Si l'application le demande, procédez ainsi :

1. Cliquez sur « Télécharger le certificat ».
2. Ouvrez le fichier `psim-certificat.crt`.
3. Cliquez sur « Installer le certificat ».
4. Choisissez « Utilisateur actuel », puis le magasin « Autorités de
   certification racines de confiance ».

Faites cette opération depuis le réseau du site. L'application ne désactive
jamais la vérification de sécurité.

## Tester la sonnerie

Cliquez sur « Tester la sonnerie » :

- après l'installation ;
- à chaque prise de poste.

Réglez le volume au maximum, ne coupez pas le son du PC et évitez la mise en
veille du PC. **Un PC en veille ne sonne pas.**

## Démarrer avec Windows

La case « Démarrer avec Windows » est décochée par défaut. Cochez-la au poste
de garde, pour que l'application se lance dès l'ouverture de session.

## Le bouton « J'ai vu »

« J'ai vu » coupe la sirène et prévient le PSIM. L'application dit ensuite par
où la confirmation est partie :

- **« Confirmation envoyée au PSIM »** : le PSIM l'a reçue directement.
- **« Confirmation envoyée par Internet »** : le PSIM était injoignable, la
  confirmation a été déposée sur le portail de suivi. Le PSIM vient la chercher
  dès qu'il a Internet.
- **« Vu, envoi en attente »** : ni le PSIM ni Internet ne répondent. La
  confirmation partira plus tard et l'escalade continue entre-temps.

**La sirène peut reprendre** après « J'ai vu » : si l'alarme s'est relancée ou
aggravée entre-temps, ou si le PSIM répond par une erreur et que l'alarme est
toujours ouverte au bout de 2 minutes. Regardez de nouveau, puis cliquez sur
« J'ai vu ».

La confirmation par Internet n'est possible que si le site est raccordé au
portail de suivi. L'application apprend ce réglage lorsqu'elle est connectée au
PSIM : il faut donc qu'elle ait été connectée au moins une fois après la mise en
place du portail.

## Si le PSIM ne répond plus

Si PsimAlerte n'arrive pas à joindre le PSIM depuis plus de 2 minutes, un
avertissement jaune s'affiche. Vérifiez alors :

- que le poste est bien connecté au réseau du site ;
- que le PSIM est allumé ;
- prévenez l'administrateur.

## Données sur le poste

Les données de l'application sont dans :

`%LOCALAPPDATA%\GAMR-DIGITALE\PsimAlerte`

La clé de l'appareil est chiffrée par Windows (DPAPI) pour le compte utilisateur
qui l'a créée. Elle ne peut pas être lue par un autre compte.

**Ordinateur perdu ou volé :** l'administrateur révoque l'appareil dans le PSIM.

**« Poste suspendu ou retiré » :** le PSIM refuse l'ordinateur et les alarmes
n'arrivent plus. L'application réessaie toutes les 30 secondes. Si le poste était
seulement suspendu, la surveillance reprend toute seule après sa réactivation.
S'il a été retiré, il faut l'associer à nouveau.

---

## Partie technique

- Langage et outils : SDK .NET 8.
- Compiler, depuis le dossier `desktop\windows` :
  `dotnet build PsimAlerte.sln`
- Tester :
  `dotnet run --project PsimAlerte.Tests`
- Publier (crée `publication\PsimAlerte.exe`) :
  `powershell -ExecutionPolicy Bypass -File Publier.ps1`

La première publication télécharge les composants d'exécution Microsoft depuis
nuget.org : une connexion Internet est nécessaire. Aucun paquet tiers n'est
utilisé.
