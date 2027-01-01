using System.Text;
using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsFichiers
{
    private const string Cle = "pad_7_SECRET0123456789012345678901234567890123456";

    private static readonly Reglages Exemple = new(new Uri("https://psim.test:8443"), Cle, "7", "PC garde", "Résidence");

    public static void Declarer(Banc b, string racine)
    {
        string Dossier() => Path.Combine(racine, Guid.NewGuid().ToString("N"));

        b.Groupe("File persistée");

        b.Test("aller-retour, dossier créé, aucun fichier temporaire laissé", () =>
        {
            var dossier = Dossier();
            var chemin = Path.Combine(dossier, "acquittements.json");
            PendingAck[] acks = [new("1", 10, 20), new("é/2", 11, 21)];
            new FileAckStore(chemin).Save(acks);
            new FileAckStore(chemin).Save(acks);
            Verif.Suite(acks, new FileAckStore(chemin).Load());
            Verif.Egal(1, Directory.GetFiles(dossier).Length);
        });

        b.Test("absent : liste vide", () => Verif.Egal(0, new FileAckStore(Path.Combine(Dossier(), "x.json")).Load().Count));

        foreach (var (nom, contenu, restants) in new (string, string, int)[]
        {
            ("vide", "", 0),
            ("tronqué", "[{\"AlarmId\":\"1\"", 0),
            ("null", "null", 0),
            ("objet", "{}", 0),
            ("types faux", "[{\"AlarmId\":5}]", 0),
            ("éléments nuls ou sans id", "[null,{},{\"AlarmId\":\"\"},{\"AlarmId\":\"ok\",\"OpenedAt\":1}]", 1),
            ("énorme", "[" + new string(' ', 2_000_000) + "]", 0),
        })
        {
            b.Test("fichier " + nom, () =>
            {
                var chemin = Path.Combine(racine, Guid.NewGuid().ToString("N") + ".json");
                File.WriteAllText(chemin, contenu);
                Verif.Egal(restants, new FileAckStore(chemin).Load().Count);
            });
        }

        b.Test("écriture impossible : pas d'exception", () =>
        {
            var fichier = Path.Combine(racine, Guid.NewGuid().ToString("N"));
            File.WriteAllText(fichier, "je ne suis pas un dossier");
            var store = new FileAckStore(Path.Combine(fichier, "a.json"));
            store.Save([new PendingAck("1", 1, 1)]);
            Verif.Egal(0, store.Load().Count);
            new FileAckStore(racine).Save([]); // le chemin est un dossier
        });

        b.TestAsync("la file sur disque survit à un redémarrage de la session", async () =>
        {
            var chemin = Path.Combine(Dossier(), "acquittements.json");
            var api = new FauxApi();
            api.Rend(new Alarm("9", "critical", "", "", "", "", 5, "open", null, null, true));
            var avant = new AlertSession(api, new FileAckStore(chemin));
            await avant.TickAsync();
            avant.JaiVu();

            api.Appels.Clear();
            var apres = new AlertSession(api, new FileAckStore(chemin));
            await apres.TickAsync();
            Verif.Suite(["ack 9", "lire"], api.Appels);
            Verif.Egal(0, new FileAckStore(chemin).Load().Count);
        });

        b.Groupe("Réglages");

        b.Test("aller-retour, clé jamais en clair", () =>
        {
            var dossier = Dossier();
            var store = new ReglagesStore(dossier, new FauxProtecteur());
            store.Enregistrer(Exemple);
            Verif.Egal(Exemple, store.Charger());

            var texte = File.ReadAllText(Path.Combine(dossier, "reglages.json"));
            Verif.Faux(texte.Contains("SECRET"), "clé en clair");
            Verif.Faux(texte.Contains(Convert.ToBase64String(Encoding.UTF8.GetBytes(Cle))), "clé seulement encodée");
            Verif.Egal(1, Directory.GetFiles(dossier).Length);
        });

        b.Test("la clé ne passe pas dans les journaux", () => Verif.Faux(Exemple.ToString().Contains("SECRET")));

        b.Test("absent : null ; effacer deux fois sans erreur", () =>
        {
            var store = new ReglagesStore(Dossier(), new FauxProtecteur());
            Verif.Egal(null, store.Charger());
            store.Effacer();
            store.Enregistrer(Exemple);
            store.Effacer();
            store.Effacer();
            Verif.Egal(null, store.Charger());
        });

        b.Test("indéchiffrable : null", () =>
        {
            var protecteur = new FauxProtecteur();
            var store = new ReglagesStore(Dossier(), protecteur);
            store.Enregistrer(Exemple);
            protecteur.Refuse = true;
            Verif.Egal(null, store.Charger());
        });

        foreach (var (nom, contenu) in new (string, string)[]
        {
            ("vide", ""),
            ("pas du JSON", "bonjour"),
            ("null", "null"),
            ("champs absents", "{}"),
            ("base64 faux", """{"adresse":"https://a","cle":"!!!","deviceId":"1"}"""),
            ("clé vide", """{"adresse":"https://a","cle":"","deviceId":"1"}"""),
            ("adresse en http", """{"adresse":"http://192.168.1.2","cle":"KjsuBQ==","deviceId":"1"}"""),
        })
        {
            b.Test("fichier " + nom + " : null", () =>
            {
                var dossier = Dossier();
                Directory.CreateDirectory(dossier);
                File.WriteAllText(Path.Combine(dossier, "reglages.json"), contenu);
                Verif.Egal(null, new ReglagesStore(dossier, new FauxProtecteur()).Charger());
            });
        }
    }
}
