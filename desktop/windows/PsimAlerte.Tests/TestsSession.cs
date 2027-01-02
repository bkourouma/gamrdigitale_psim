using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsSession
{
    private sealed class Monde
    {
        public FauxApi Api { get; } = new();
        public MemoireStore Store { get; } = new();
        public Horloge Temps { get; } = new();
        public AlertSession Session { get; private set; }

        public Monde() => Session = Nouvelle();

        public void Redemarrer() => Session = Nouvelle();

        public Task<SessionView> Tick() => Session.TickAsync();

        private AlertSession Nouvelle() => new(Api, Store, Temps.Lire);
    }

    private static Alarm A(string id, bool ring = true, long ouverte = 1000, string gravite = "critical") =>
        new(id, gravite, "Alarme " + id, "", "", "fire", ouverte, ring ? "open" : "acknowledged", null, null, ring);

    private static bool Sonne(SessionView v, string id) => v.Alarmes.Single(e => e.Alarm.Id == id).Sonne;

    /// <summary>Un monde où l'alarme « 1 » sonne déjà.</summary>
    private static async Task<Monde> EnAlarme()
    {
        var m = new Monde();
        m.Api.Rend(A("1"));
        Verif.Vrai((await m.Tick()).DoitSonner);
        return m;
    }

    public static void Declarer(Banc b)
    {
        b.Groupe("Session");

        b.Test("vue de départ", () =>
        {
            var v = new Monde().Session.View;
            Verif.Egal(ConnectionState.Demarrage, v.Connexion);
            Verif.Faux(v.DoitSonner);
            Verif.Faux(v.NouvelleAlerte);
            Verif.Faux(v.AlerteInjoignable);
            Verif.Egal(null, v.InjoignableDepuis);
            Verif.Egal(0, v.Alarmes.Count);
        });

        b.TestAsync("règle 1 : sonne si ring, sinon non", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"), A("2", ring: false));
            var v = await m.Tick();
            Verif.Egal(ConnectionState.Connecte, v.Connexion);
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(Sonne(v, "1"));
            Verif.Faux(Sonne(v, "2"));
        });

        b.TestAsync("J'ai vu : silence immédiat, un acquittement par alarme qui sonne", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"), A("2"), A("3", ring: false));
            await m.Tick();
            var v = m.Session.JaiVu();
            Verif.Faux(v.DoitSonner);
            Verif.Faux(v.NouvelleAlerte);
            Verif.Egal(2, v.AcquittementsEnAttente);
            Verif.Suite(["1@1000", "2@1000"], m.Store.Contenu.Select(a => a.Key).Order());
            Verif.Egal(m.Temps.Ms, m.Store.Contenu[0].QueuedAtMs);
            Verif.Vrai(v.Alarmes.Where(e => e.Alarm.Ring).All(e => e.AcquittementEnAttente));
            m.Session.JaiVu();
            Verif.Egal(2, m.Store.Contenu.Count, "pas de doublon");
        });

        b.Test("J'ai vu sans rien qui sonne : rien d'écrit", () =>
        {
            var m = new Monde();
            m.Session.JaiVu();
            Verif.Egal(0, m.Store.Ecritures);
        });

        b.TestAsync("l'acquittement part avant la lecture", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.Appels.Clear();
            m.Api.Rend(A("1", ring: false));
            var v = await m.Tick();
            Verif.Suite(["ack 1", "lire"], m.Api.Appels);
            Verif.Egal(0, v.AcquittementsEnAttente);
            Verif.Egal(0, m.Store.Contenu.Count);
            Verif.Faux(v.DoitSonner);
        });

        b.TestAsync("règle 2 : Acquitte puis lecture en échec => reste tue", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.Tombe();
            var v = await m.Tick();
            Verif.Egal(0, v.AcquittementsEnAttente);
            Verif.Faux(v.DoitSonner, "l'ancienne liste ne doit pas faire resonner");
            Verif.Faux((await m.Tick()).DoitSonner);
        });

        b.TestAsync("règle 2 : après confirmation, le PSIM fait foi", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            var v = await m.Tick(); // confirmé, et la liste lue ensuite la dit toujours ouverte
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("règle 2 : relance du même incident après acquittement => resonne", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.Rend(A("1", ring: false));
            Verif.Faux((await m.Tick()).DoitSonner);
            m.Api.Rend(A("1"));
            var v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("règle 3 : PSIM injoignable, on garde la liste et on sonne", async () =>
        {
            var m = await EnAlarme();
            m.Api.Tombe();
            var v = await m.Tick();
            Verif.Egal(ConnectionState.Injoignable, v.Connexion);
            Verif.Egal("panne Injoignable", v.DetailConnexion);
            Verif.Egal(1, v.Alarmes.Count);
            Verif.Vrai(v.DoitSonner);
            Verif.Faux(v.NouvelleAlerte);
        });

        b.TestAsync("règle 3 : J'ai vu hors ligne, réessayé à chaque tour puis envoyé", async () =>
        {
            var m = await EnAlarme();
            m.Api.Tombe();
            m.Api.AcquitteEchoue(PsimErrorKind.Injoignable);
            await m.Tick();
            Verif.Faux(m.Session.JaiVu().DoitSonner);
            m.Api.Appels.Clear();
            await m.Tick();
            await m.Tick();
            Verif.Suite(["ack 1", "lire", "ack 1", "lire"], m.Api.Appels);
            Verif.Faux(m.Session.View.DoitSonner);
            m.Api.AcquitteEn(AckResult.Acquitte);
            m.Api.Rend(A("1", ring: false));
            var v = await m.Tick();
            Verif.Egal(0, v.AcquittementsEnAttente);
            Verif.Egal(ConnectionState.Connecte, v.Connexion);
        });

        b.TestAsync("règle 3 : la file survit à un redémarrage", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Redemarrer();
            Verif.Egal(1, m.Session.View.AcquittementsEnAttente);
            m.Api.AcquitteEchoue(PsimErrorKind.Serveur);
            var v = await m.Tick();
            Verif.Faux(v.DoitSonner, "toujours tue après redémarrage");
            Verif.Vrai(v.Alarmes[0].AcquittementEnAttente);
        });

        b.TestAsync("règle 4 : acquittée par un autre => silence", async () =>
        {
            var m = await EnAlarme();
            m.Api.Rend(A("1", ring: false));
            Verif.Faux((await m.Tick()).DoitSonner);
        });

        b.TestAsync("règle 4 : incident clos => silence", async () =>
        {
            var m = await EnAlarme();
            m.Api.Rend();
            var v = await m.Tick();
            Verif.Faux(v.DoitSonner);
            Verif.Egal(0, v.Alarmes.Count);
        });

        foreach (var resultat in new[] { AckResult.Introuvable, AckResult.Refuse })
        {
            b.TestAsync($"règle 5 : {resultat} => retiré, et resonne si toujours ouverte", async () =>
            {
                var m = await EnAlarme();
                m.Session.JaiVu();
                m.Api.AcquitteEn(resultat);
                var v = await m.Tick();
                Verif.Egal(0, v.AcquittementsEnAttente);
                Verif.Egal(0, m.Store.Contenu.Count);
                Verif.Vrai(v.DoitSonner);
                Verif.Vrai(v.NouvelleAlerte);
            });

            b.TestAsync($"règle 5 : {resultat} puis lecture en échec => resonne", async () =>
            {
                var m = await EnAlarme();
                m.Session.JaiVu();
                m.Api.AcquitteEn(resultat);
                m.Api.Tombe();
                Verif.Vrai((await m.Tick()).DoitSonner);
            });
        }

        foreach (var genre in new[]
        {
            PsimErrorKind.Injoignable, PsimErrorKind.Serveur, PsimErrorKind.TropDEssais, PsimErrorKind.Certificat,
            PsimErrorKind.ReponseIllisible,
        })
        {
            b.TestAsync($"règle 6 : acquittement en échec ({genre}) => gardé, alarmes lues", async () =>
            {
                var m = await EnAlarme();
                m.Session.JaiVu();
                m.Api.AcquitteEchoue(genre);
                m.Api.Appels.Clear();
                var v = await m.Tick();
                Verif.Suite(["ack 1", "lire"], m.Api.Appels);
                Verif.Egal(1, v.AcquittementsEnAttente);
                Verif.Egal(1, m.Store.Contenu.Count);
                Verif.Egal(ConnectionState.Connecte, v.Connexion);
                Verif.Faux(v.DoitSonner);
            });
        }

        b.TestAsync("401 sur un acquittement : la lecture 200 l'emporte, l'entrée reste en file", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.AcquitteEchoue(PsimErrorKind.NonAutorise);
            m.Api.Rend(A("1"), A("2"));
            var v = await m.Tick();
            Verif.Egal(ConnectionState.Connecte, v.Connexion);
            Verif.Egal(1, v.AcquittementsEnAttente);
            Verif.Vrai(Sonne(v, "2"));
        });

        b.TestAsync("401 à la lecture => NonAutorise, sans alerte « injoignable »", async () =>
        {
            var m = await EnAlarme();
            m.Api.Tombe(PsimErrorKind.NonAutorise);
            await m.Tick();
            m.Temps.Avancer(500_000);
            var v = await m.Tick();
            Verif.Egal(ConnectionState.NonAutorise, v.Connexion);
            Verif.Faux(v.AlerteInjoignable);
            Verif.Egal(null, v.InjoignableDepuis);
            Verif.Vrai(v.DoitSonner);
        });

        b.TestAsync("suspendu puis réactivé : reprise seule, l'alarme sonne", async () =>
        {
            var m = new Monde();
            m.Api.Tombe(PsimErrorKind.NonAutorise);
            Verif.Egal(ConnectionState.NonAutorise, (await m.Tick()).Connexion);
            m.Api.Rend(A("1"));
            m.Temps.Avancer(30_000);
            var v = await m.Tick();
            Verif.Egal(ConnectionState.Connecte, v.Connexion);
            Verif.Egal(null, v.DetailConnexion);
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("suspendu : aucun appel réseau avant 30 s, un à 30 s, cadence normale après la reprise", async () =>
        {
            var m = new Monde();
            m.Api.Tombe(PsimErrorKind.NonAutorise);
            await m.Tick();
            m.Api.Appels.Clear();
            for (var i = 0; i < 9; i++)
            {
                m.Temps.Avancer(3_000);
                Verif.Egal(ConnectionState.NonAutorise, (await m.Tick()).Connexion);
            }

            m.Temps.Avancer(2_999);
            await m.Tick();
            Verif.Egal(0, m.Api.Appels.Count);
            m.Temps.Avancer(1);
            await m.Tick();
            Verif.Suite(["lire"], m.Api.Appels);
            m.Temps.Avancer(3_000);
            await m.Tick();
            Verif.Egal(1, m.Api.Appels.Count, "toujours refusé : de nouveau 30 s");

            m.Api.Rend();
            m.Temps.Avancer(27_000);
            await m.Tick();
            m.Api.Appels.Clear();
            await m.Tick();
            m.Temps.Avancer(3_000);
            await m.Tick();
            Verif.Suite(["lire", "lire"], m.Api.Appels);
        });

        b.TestAsync("suspendu : horloge reculée, les essais ne sont pas bloqués", async () =>
        {
            var m = new Monde();
            m.Api.Tombe(PsimErrorKind.NonAutorise);
            await m.Tick();
            m.Temps.Avancer(-3_600_000);
            m.Api.Appels.Clear();
            await m.Tick();
            Verif.Suite(["lire"], m.Api.Appels);
        });

        b.TestAsync("« J'ai vu » pendant la suspension : une nouvelle alarme sonne à la reprise", async () =>
        {
            var m = await EnAlarme();
            m.Api.Tombe(PsimErrorKind.NonAutorise);
            Verif.Vrai((await m.Tick()).DoitSonner, "la dernière liste connue continue de sonner");
            Verif.Faux(m.Session.JaiVu().DoitSonner);
            m.Api.Appels.Clear();
            m.Temps.Avancer(3_000);
            await m.Tick();
            Verif.Egal(0, m.Api.Appels.Count);
            m.Api.Rend(A("1", ring: false), A("2"));
            m.Temps.Avancer(27_000);
            var v = await m.Tick();
            Verif.Suite(["ack 1", "lire"], m.Api.Appels);
            Verif.Egal(ConnectionState.Connecte, v.Connexion);
            Verif.Vrai(Sonne(v, "2"));
            Verif.Faux(Sonne(v, "1"));
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("suspendu : le silence compté expire entre deux essais, sans appel réseau", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.AcquitteEchoue(PsimErrorKind.NonAutorise);
            m.Api.Tombe(PsimErrorKind.NonAutorise);
            await m.Tick(); // premier refus : les deux minutes partent
            m.Temps.Avancer(100_000);
            Verif.Faux((await m.Tick()).DoitSonner); // essai, encore refusé
            m.Temps.Avancer(20_000);
            m.Api.Appels.Clear();
            var v = await m.Tick();
            Verif.Egal(0, m.Api.Appels.Count);
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal(ConnectionState.NonAutorise, v.Connexion);
        });

        b.TestAsync("erreur serveur sur un acquittement : les autres partent, le fautif passe en fin", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"), A("2"), A("3"));
            await m.Tick();
            m.Session.JaiVu();
            m.Api.Acquittement = id => id == "1"
                ? Task.FromException<AckResult>(FauxApi.Erreur(PsimErrorKind.Serveur))
                : Task.FromResult(AckResult.Acquitte);
            m.Api.Rend(A("1"), A("2", ring: false), A("3", ring: false));
            m.Api.Appels.Clear();
            var v = await m.Tick();
            Verif.Suite(["ack 1", "ack 2", "ack 3", "lire"], m.Api.Appels);
            Verif.Suite(["1"], m.Store.Contenu.Select(a => a.AlarmId));
            Verif.Faux(v.DoitSonner);
        });

        b.TestAsync("PSIM injoignable : un seul acquittement essayé par tour, à tour de rôle", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"), A("2"));
            await m.Tick();
            m.Session.JaiVu();
            m.Api.AcquitteEchoue(PsimErrorKind.Injoignable);
            m.Api.Tombe();
            m.Api.Appels.Clear();
            await m.Tick();
            await m.Tick();
            Verif.Suite(["ack 1", "lire", "ack 2", "lire"], m.Api.Appels);
            Verif.Egal(2, m.Session.View.AcquittementsEnAttente);
        });

        b.TestAsync("acquittement devenu sans objet (acquitté ailleurs) : jamais renvoyé sur une relance", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.AcquitteEchoue(PsimErrorKind.Serveur);
            m.Api.Rend(A("1", ring: false));
            Verif.Egal(0, (await m.Tick()).AcquittementsEnAttente);
            m.Api.Rend(A("1"));
            m.Api.Appels.Clear();
            var v = await m.Tick();
            Verif.Suite(["lire"], m.Api.Appels);
            Verif.Vrai(v.DoitSonner);
        });

        b.TestAsync("même identifiant, autre heure d'ouverture : autre alarme, ancien acquittement abandonné", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.AcquitteEchoue(PsimErrorKind.Serveur);
            m.Api.Rend(A("1", ouverte: 2000));
            var v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal(0, v.AcquittementsEnAttente);
        });

        b.TestAsync("ouverte mais ring faux (niveau 2) : muette, jamais acquittée, puis sonne à l'escalade", async () =>
        {
            var m = new Monde();
            var enAttente = A("2") with { Ring = false, Status = "open" };
            m.Api.Rend(A("1"), enAttente);
            var v = await m.Tick();
            Verif.Egal(2, v.Alarmes.Count);
            Verif.Faux(Sonne(v, "2"));
            m.Session.JaiVu();
            Verif.Suite(["1"], m.Store.Contenu.Select(a => a.AlarmId));
            m.Api.Rend(A("1", ring: false), enAttente);
            v = await m.Tick();
            Verif.Faux(v.DoitSonner);
            m.Api.Rend(A("1", ring: false), A("2"));
            v = await m.Tick();
            Verif.Vrai(Sonne(v, "2"));
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("essai à identifiant numérique, tel que le PSIM l'envoie", async () =>
        {
            var m = new Monde();
            m.Api.Lecture = () => Task.FromResult(
                PsimJson.ParseSnapshot("""{"serverTime":1,"alarms":[],"test":{"id":5,"sentAt":1}}"""));
            Verif.Egal("5", (await m.Tick()).EssaiEnCours?.Id);
            m.Session.JaiVu();
            Verif.Faux((await m.Tick()).DoitSonner);
        });

        b.TestAsync("règle 7 : un essai sonne une fois par identifiant, sans rien envoyer", async () =>
        {
            var m = new Monde();
            m.Api.RendAvecEssai(new TestSignal("t1", 1));
            var v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal("t1", v.EssaiEnCours?.Id);
            Verif.Faux((await m.Tick()).NouvelleAlerte);
            m.Api.Appels.Clear();
            v = m.Session.JaiVu();
            Verif.Faux(v.DoitSonner);
            Verif.Egal(null, v.EssaiEnCours);
            Verif.Faux((await m.Tick()).DoitSonner);
            Verif.Suite(["lire"], m.Api.Appels);
            Verif.Egal(0, m.Store.Ecritures);
            m.Api.RendAvecEssai(new TestSignal("t2", 2));
            Verif.Vrai((await m.Tick()).NouvelleAlerte);
        });

        b.TestAsync("essai disparu => silence", async () =>
        {
            var m = new Monde();
            m.Api.RendAvecEssai(new TestSignal("t1", 1));
            await m.Tick();
            m.Api.Rend();
            Verif.Faux((await m.Tick()).DoitSonner);
        });

        b.TestAsync("règle 8 : NouvelleAlerte seulement à l'apparition", async () =>
        {
            var m = await EnAlarme();
            Verif.Vrai(m.Session.View.NouvelleAlerte);
            Verif.Faux((await m.Tick()).NouvelleAlerte);
            m.Api.Rend(A("1"), A("2"));
            Verif.Vrai((await m.Tick()).NouvelleAlerte);
            Verif.Faux((await m.Tick()).NouvelleAlerte);
            m.Api.Rend(A("2"));
            Verif.Faux((await m.Tick()).NouvelleAlerte, "une disparition n'annonce rien");
        });

        b.TestAsync("règle 9 : alerte à 120 s du premier échec, remise à zéro au succès", async () =>
        {
            var m = await EnAlarme();
            m.Temps.Avancer(1_000_000); // le silence depuis le dernier succès ne compte pas
            m.Api.Tombe();
            var v = await m.Tick();
            Verif.Egal(TimeSpan.Zero, v.InjoignableDepuis);
            Verif.Faux(v.AlerteInjoignable);
            m.Temps.Avancer(119_999);
            Verif.Faux((await m.Tick()).AlerteInjoignable);
            m.Temps.Avancer(1);
            v = await m.Tick();
            Verif.Vrai(v.AlerteInjoignable);
            Verif.Egal(TimeSpan.FromSeconds(120), v.InjoignableDepuis);
            m.Api.Rend();
            v = await m.Tick();
            Verif.Faux(v.AlerteInjoignable);
            Verif.Egal(null, v.InjoignableDepuis);
            Verif.Egal(null, v.DetailConnexion);
            m.Api.Tombe();
            Verif.Egal(TimeSpan.Zero, (await m.Tick()).InjoignableDepuis);
        });

        foreach (var genre in new[]
        {
            PsimErrorKind.Certificat, PsimErrorKind.ReponseIllisible, PsimErrorKind.Serveur, PsimErrorKind.TropDEssais,
            PsimErrorKind.Refuse,
        })
        {
            b.TestAsync($"règle 9 : {genre} déclenche aussi l'alerte après 120 s", async () =>
            {
                var m = new Monde();
                m.Api.Tombe(genre);
                var v = await m.Tick();
                Verif.Egal(
                    genre == PsimErrorKind.Certificat ? ConnectionState.CertificatRefuse : ConnectionState.Injoignable,
                    v.Connexion);
                m.Temps.Avancer(120_000);
                Verif.Vrai((await m.Tick()).AlerteInjoignable);
            });
        }

        b.TestAsync("règle 9 : la vue courante vieillit sans nouveau tour", async () =>
        {
            var m = new Monde();
            m.Api.Tombe();
            await m.Tick();
            m.Temps.Avancer(130_000);
            Verif.Vrai(m.Session.View.AlerteInjoignable);
        });

        b.TestAsync("horloge reculée : le compte repart au lieu de devenir négatif", async () =>
        {
            var m = new Monde();
            m.Api.Tombe();
            await m.Tick();
            m.Temps.Avancer(-3_600_000);
            Verif.Egal(TimeSpan.Zero, (await m.Tick()).InjoignableDepuis);
            m.Temps.Avancer(120_000);
            Verif.Vrai((await m.Tick()).AlerteInjoignable);
        });

        b.TestAsync("règle 10 : sonnantes, puis critiques, puis récentes", async () =>
        {
            var m = new Monde();
            m.Api.Rend(
                A("vieille-critique-muette", ring: false, ouverte: 1),
                A("avertissement", ouverte: 900, gravite: "warning"),
                A("critique-ancienne", ouverte: 100),
                A("muette-avertissement", ring: false, ouverte: 999, gravite: "warning"),
                A("critique-recente", ouverte: 500));
            var v = await m.Tick();
            Verif.Suite(
                ["critique-recente", "critique-ancienne", "avertissement", "vieille-critique-muette", "muette-avertissement"],
                v.Alarmes.Select(e => e.Alarm.Id));
        });

        b.TestAsync("J'ai vu pendant la lecture : la nouvelle alarme de cette lecture sonne", async () =>
        {
            var m = await EnAlarme();
            var reponse = new TaskCompletionSource<AlarmSnapshot>();
            m.Api.Lecture = () => reponse.Task;
            var tour = m.Tick();
            Verif.Faux(m.Session.JaiVu().DoitSonner);
            reponse.SetResult(new AlarmSnapshot(0, [A("1"), A("2")], null));
            var v = await tour;
            Verif.Faux(Sonne(v, "1"));
            Verif.Vrai(Sonne(v, "2"));
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal(1, v.AcquittementsEnAttente);
        });

        b.TestAsync("J'ai vu pendant l'envoi d'un acquittement : rien de perdu", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.AcquitteEchoue(PsimErrorKind.Serveur);
            m.Api.Rend(A("1"), A("2"));
            Verif.Vrai(Sonne(await m.Tick(), "2"));
            var envoi = new TaskCompletionSource<AckResult>();
            m.Api.Acquittement = _ => envoi.Task;
            var tour = m.Tick();
            Verif.Faux(m.Session.JaiVu().DoitSonner);
            m.Api.Acquittement = _ => Task.FromResult(AckResult.Acquitte);
            m.Api.Rend(A("1", ring: false), A("2"));
            envoi.SetResult(AckResult.Acquitte);
            var v = await tour;
            Verif.Suite(["2"], m.Store.Contenu.Select(a => a.AlarmId), "le second reste à envoyer");
            Verif.Faux(v.DoitSonner);
            Verif.Egal(0, (await m.Tick()).AcquittementsEnAttente);
        });

        b.TestAsync("tour pendant un tour : vue courante, sans appel ni nouvelle annonce", async () =>
        {
            var m = await EnAlarme();
            var reponse = new TaskCompletionSource<AlarmSnapshot>();
            m.Api.Lecture = () => reponse.Task;
            m.Api.Appels.Clear();
            var tour = m.Tick();
            var second = await m.Tick();
            Verif.Vrai(second.DoitSonner);
            Verif.Faux(second.NouvelleAlerte);
            Verif.Suite(["lire"], m.Api.Appels);
            reponse.SetResult(new AlarmSnapshot(0, [], null));
            await tour;
            Verif.Faux((await m.Tick()).DoitSonner);
        });

        b.TestAsync("annulation propagée, session toujours utilisable", async () =>
        {
            var m = new Monde();
            using var annulation = new CancellationTokenSource();
            annulation.Cancel();
            await Verif.LeveAsync<OperationCanceledException>(() => m.Session.TickAsync(annulation.Token));
            m.Api.Rend(A("1"));
            Verif.Vrai((await m.Tick()).DoitSonner);
        });

        b.TestAsync("erreur imprévue (lecture et acquittement) : pas de plantage", async () =>
        {
            var m = await EnAlarme();
            m.Session.JaiVu();
            m.Api.Acquittement = _ => throw new InvalidOperationException("imprévu");
            m.Api.Lecture = () => throw new OperationCanceledException();
            var v = await m.Tick();
            Verif.Egal(ConnectionState.Injoignable, v.Connexion);
            Verif.Egal(1, v.AcquittementsEnAttente);
        });

        b.TestAsync("stockage en panne : la surveillance continue", async () =>
        {
            var api = new FauxApi();
            var session = new AlertSession(api, new StoreEnPanne());
            api.Rend(A("1"));
            await session.TickAsync();
            Verif.Faux(session.JaiVu().DoitSonner);
            api.Rend(A("1", ring: false));
            Verif.Egal(0, (await session.TickAsync()).AcquittementsEnAttente);
        });

        b.Test("file relue avec des doublons : dédoublonnée", () =>
        {
            var store = new MemoireStore();
            store.Save([new PendingAck("1", 5, 1), new PendingAck("1", 5, 2)]);
            Verif.Egal(1, new AlertSession(new FauxApi(), store).View.AcquittementsEnAttente);
        });
    }
}
