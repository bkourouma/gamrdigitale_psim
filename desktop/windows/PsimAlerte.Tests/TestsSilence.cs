using PsimAlerte.Core;

namespace PsimAlerte.Tests;

/// <summary>Heure du clic envoyée au PSIM, 409, et limite du silence quand le PSIM rejette un acquittement.</summary>
internal static class TestsSilence
{
    private const long Depart = 1_800_000_000_000;
    private const long DeuxMinutes = 120_000;

    private sealed class Relayeur : IRelais
    {
        public List<long> Horodatages { get; } = [];

        public Func<Task<bool>> Reponse { get; set; } = () => Task.FromResult(true);

        public Task<bool> EnvoyerAsync(
            RelayInfo relais, string deviceId, string incidentId, long ts, string sig, CancellationToken ct = default)
        {
            Horodatages.Add(ts);
            return Reponse();
        }
    }

    private sealed class Monde
    {
        private static readonly RelayInfo Relais = new("https://portail.test", "s", "t");

        public FauxApi Api { get; } = new();
        public Relayeur Relayeur { get; } = new();
        public MemoireStore Store { get; } = new();
        public Horloge Temps { get; } = new() { Ms = Depart };
        public AlertSession Session { get; private set; }

        public Monde()
        {
            Api.Moi = () => Task.FromResult(new DeviceInfo("7", "PC", 1, "S", Relais));
            Session = Nouvelle();
        }

        public void Redemarrer() => Session = Nouvelle();

        public Task<SessionView> Tick() => Session.TickAsync();

        /// <summary>Alarme « 1 » lue, puis « J'ai vu ».</summary>
        public async Task Vu()
        {
            Api.Rend(A("1"));
            await Tick();
            Session.JaiVu();
            Api.Appels.Clear();
        }

        public void Rejette(PsimErrorKind genre, int? statut = null) => Api.Acquittement =
            _ => Task.FromException<AckResult>(new PsimException(genre, "x", statut));

        private AlertSession Nouvelle() =>
            new(Api, Store, Temps.Lire, Relayeur, new RelaisConfig("pad_7_cle", "7", Relais));
    }

    private static Alarm A(string id, bool ring = true) =>
        new(id, "critical", "", "", "", "fire", 1000, ring ? "open" : "acknowledged", null, null, ring);

    public static void Declarer(Banc b, string racine)
    {
        b.Groupe("Heure du clic");

        b.TestAsync("envoyée au PSIM, corrigée du décalage, figée au clic (sans relais)", async () =>
        {
            var api = new FauxApi();
            var temps = new Horloge { Ms = Depart };
            var session = new AlertSession(api, new MemoireStore(), temps.Lire);
            var serveur = Depart + 45_000;
            api.Lecture = () => Task.FromResult(new AlarmSnapshot(serveur, [A("1")], null));
            await session.TickAsync();
            temps.Avancer(2_000);
            session.JaiVu();
            temps.Avancer(600_000);
            await session.TickAsync();
            Verif.Suite([serveur + 2_000], api.Horodatages);
        });

        b.TestAsync("ancienne entrée sans heure : heure de mise en file, pour le PSIM comme pour le relais", async () =>
        {
            var m = new Monde();
            m.Store.Save([new PendingAck("1", 1000, Depart - 5_000)]);
            m.Redemarrer();
            m.Api.Tombe();
            m.Api.AcquitteEchoue(PsimErrorKind.Injoignable);
            await m.Tick();
            // Le relais n'est connu que par la configuration : /me n'a pas encore été lu.
            Verif.Suite([Depart - 5_000], m.Api.Horodatages);
            Verif.Suite([Depart - 5_000], m.Relayeur.Horodatages);
        });

        b.Groupe("409");

        b.TestAsync("toujours ouverte à la lecture suivante : resonne, entrée terminée", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Api.AcquitteEn(AckResult.DejaAcquitte);
            var v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal(0, v.AcquittementsEnAttente);
            Verif.Egal(0, m.Store.Contenu.Count);
            Verif.Egal(null, v.DerniereConfirmation);
        });

        b.TestAsync("lecture en échec : resonne sur la dernière liste connue", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Api.AcquitteEn(AckResult.DejaAcquitte);
            m.Api.Tombe();
            var v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("acquittée par quelqu'un d'autre : aucun bip, même avec un « J'ai vu » pendant la lecture", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Api.AcquitteEn(AckResult.DejaAcquitte);
            var reponse = new TaskCompletionSource<AlarmSnapshot>();
            m.Api.Lecture = () => reponse.Task;
            var tour = m.Tick();
            var pendant = m.Session.JaiVu();
            Verif.Faux(pendant.DoitSonner);
            Verif.Faux(pendant.NouvelleAlerte);
            reponse.SetResult(new AlarmSnapshot(0, [A("1", ring: false)], null));
            var v = await tour;
            Verif.Faux(v.DoitSonner);
            Verif.Faux(v.NouvelleAlerte);
            Verif.Egal(CheminConfirmation.Psim, v.DerniereConfirmation);
        });

        b.TestAsync("après le 409, un nouveau clic envoie sa propre heure", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Api.AcquitteEn(AckResult.DejaAcquitte);
            await m.Tick();
            m.Temps.Avancer(7_000);
            m.Session.JaiVu();
            m.Api.AcquitteEn(AckResult.Acquitte);
            m.Api.Rend(A("1", ring: false));
            await m.Tick();
            Verif.Suite([Depart, Depart + 7_000], m.Api.Horodatages);
        });

        b.TestAsync("409 d'une heure périmée : le clic fait pendant l'envoi est conservé", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Serveur, 500);
            await m.Tick();
            m.Temps.Avancer(DeuxMinutes);
            Verif.Vrai((await m.Tick()).DoitSonner);
            var envoi = new TaskCompletionSource<AckResult>();
            m.Api.Acquittement = _ => envoi.Task;
            var tour = m.Tick();
            Verif.Faux(m.Session.JaiVu().DoitSonner);
            envoi.SetResult(AckResult.DejaAcquitte);
            var v = await tour;
            Verif.Egal(1, v.AcquittementsEnAttente);
            Verif.Faux(v.DoitSonner);
            m.Api.AcquitteEn(AckResult.Acquitte);
            await m.Tick();
            Verif.Egal(Depart + DeuxMinutes, m.Api.Horodatages[^1]);
        });

        b.Groupe("Silence limité");

        foreach (var (genre, statut) in new (PsimErrorKind, int)[]
        {
            (PsimErrorKind.Serveur, 500), (PsimErrorKind.TropDEssais, 429), (PsimErrorKind.NonAutorise, 401),
            (PsimErrorKind.Injoignable, 408), (PsimErrorKind.ReponseIllisible, 302),
        })
        {
            b.TestAsync($"réponse {statut} : resonne 2 minutes après la première, reste en file", async () =>
            {
                var m = new Monde();
                await m.Vu();
                m.Rejette(genre, statut);
                Verif.Faux((await m.Tick()).DoitSonner);
                m.Temps.Avancer(60_000);
                Verif.Faux((await m.Tick()).DoitSonner);
                m.Temps.Avancer(59_999);
                Verif.Faux((await m.Tick()).DoitSonner);
                m.Temps.Avancer(1);
                var v = await m.Tick();
                Verif.Vrai(v.DoitSonner);
                Verif.Vrai(v.NouvelleAlerte);
                Verif.Egal(1, v.AcquittementsEnAttente);
                Verif.Vrai(v.Alarmes[0].AcquittementEnAttente);
                v = await m.Tick();
                Verif.Vrai(v.DoitSonner);
                Verif.Faux(v.NouvelleAlerte);
                Verif.Egal(5, m.Api.Appels.Count(a => a == "ack 1"), "toujours réessayé");
            });
        }

        foreach (var genre in new[] { PsimErrorKind.Injoignable, PsimErrorKind.Certificat })
        {
            b.TestAsync($"{genre} sans réponse : reste muette", async () =>
            {
                var m = new Monde();
                await m.Vu();
                m.Rejette(genre);
                m.Api.Tombe(genre);
                await m.Tick();
                m.Temps.Avancer(3_600_000);
                Verif.Faux((await m.Tick()).DoitSonner);
                Verif.Egal(0, m.Store.Contenu[0].PremiereErreurMs);
            });
        }

        foreach (var genre in new[]
        {
            PsimErrorKind.Injoignable, PsimErrorKind.Certificat, PsimErrorKind.ReponseIllisible,
        })
        {
            b.TestAsync($"envoi en échec ({genre}) mais lecture réussie : resonne après 2 minutes", async () =>
            {
                var m = new Monde();
                await m.Vu();
                m.Rejette(genre);
                Verif.Faux((await m.Tick()).DoitSonner);
                Verif.Egal(Depart, m.Store.Contenu[0].PremiereErreurMs);
                m.Temps.Avancer(DeuxMinutes - 1);
                Verif.Faux((await m.Tick()).DoitSonner);
                m.Temps.Avancer(1);
                var v = await m.Tick();
                Verif.Vrai(v.DoitSonner);
                Verif.Vrai(v.NouvelleAlerte);
                Verif.Egal(1, v.AcquittementsEnAttente);
            });
        }

        b.TestAsync("plusieurs entrées, tour arrêté à la première : les non essayées resonnent aussi", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"), A("2"), A("3"));
            await m.Tick();
            m.Session.JaiVu();
            m.Rejette(PsimErrorKind.Injoignable);
            m.Api.Appels.Clear();
            await m.Tick();
            Verif.Egal(1, m.Api.Appels.Count(a => a.StartsWith("ack ")));
            Verif.Vrai(m.Store.Contenu.All(a => a.PremiereErreurMs == Depart));
            m.Temps.Avancer(DeuxMinutes);
            var v = await m.Tick();
            Verif.Egal(3, v.Alarmes.Count(e => e.Sonne));
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("envoi et lecture en échec, plusieurs entrées : muettes au-delà de 2 minutes", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"), A("2"));
            await m.Tick();
            m.Session.JaiVu();
            m.Rejette(PsimErrorKind.Injoignable);
            m.Api.Tombe();
            await m.Tick();
            m.Temps.Avancer(3_600_000);
            Verif.Faux((await m.Tick()).DoitSonner);
            Verif.Vrai(m.Store.Contenu.All(a => a.PremiereErreurMs == 0));
        });

        b.TestAsync("lecture réussie puis PSIM perdu : le compte continue", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Injoignable);
            await m.Tick();
            m.Api.Tombe();
            m.Temps.Avancer(DeuxMinutes);
            var v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("réponse du POST perdue mais lecture « acknowledged » : aucun bip", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Injoignable);
            m.Api.Rend(A("1", ring: false));
            var v = await m.Tick();
            Verif.Faux(v.DoitSonner);
            Verif.Faux(v.NouvelleAlerte);
            Verif.Egal(0, v.AcquittementsEnAttente);
            m.Temps.Avancer(DeuxMinutes);
            Verif.Faux((await m.Tick()).DoitSonner);
        });

        b.TestAsync("relais 202 mais PSIM lisible et alarme toujours ouverte : resonne après 2 minutes", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Injoignable);
            var v = await m.Tick();
            Verif.Vrai(v.Alarmes[0].EnvoyeParInternet);
            Verif.Faux(v.DoitSonner);
            m.Temps.Avancer(DeuxMinutes);
            v = await m.Tick();
            Verif.Vrai(v.DoitSonner);
            Verif.Vrai(v.NouvelleAlerte);
        });

        b.TestAsync("« J'ai vu » cliqué pendant la lecture : pas compté avant d'avoir été essayé", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("1"));
            await m.Tick();
            var reponse = new TaskCompletionSource<AlarmSnapshot>();
            m.Api.Lecture = () => reponse.Task;
            var tour = m.Tick();
            m.Session.JaiVu();
            reponse.SetResult(new AlarmSnapshot(0, [A("1")], null));
            await tour;
            Verif.Egal(0, m.Store.Contenu[0].PremiereErreurMs);
        });

        b.TestAsync("le compte lancé continue quand le PSIM devient injoignable, relais compris", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Serveur, 503);
            m.Relayeur.Reponse = () => Task.FromResult(false);
            await m.Tick();
            m.Relayeur.Reponse = () => Task.FromResult(true);
            m.Rejette(PsimErrorKind.Injoignable);
            m.Api.Tombe();
            m.Temps.Avancer(60_000);
            var v = await m.Tick();
            Verif.Vrai(v.Alarmes[0].EnvoyeParInternet);
            Verif.Faux(v.DoitSonner);
            Verif.Egal(CheminConfirmation.Internet, v.DerniereConfirmation);
            m.Temps.Avancer(60_000);
            v = await m.Tick();
            Verif.Vrai(v.DoitSonner, "relayée mais pas prise par le PSIM");
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal(null, v.DerniereConfirmation);
        });

        b.TestAsync("nouveau clic : muette, nouvelle heure au PSIM et au relais, 2 minutes à la prochaine erreur", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Serveur, 500);
            await m.Tick();
            m.Temps.Avancer(DeuxMinutes);
            Verif.Vrai((await m.Tick()).DoitSonner);

            var v = m.Session.JaiVu();
            Verif.Faux(v.DoitSonner);
            Verif.Faux(v.Alarmes[0].EnvoyeParInternet);
            Verif.Egal(0, m.Store.Contenu.Single().PremiereErreurMs);
            var clic = Depart + DeuxMinutes;

            // Silencieux tant que le PSIM est hors d'atteinte, quelle que soit la durée.
            m.Rejette(PsimErrorKind.Injoignable);
            m.Api.Tombe();
            m.Temps.Avancer(DeuxMinutes);
            Verif.Faux((await m.Tick()).DoitSonner);
            Verif.Egal(clic, m.Api.Horodatages[^1]);
            Verif.Egal(clic, m.Relayeur.Horodatages[^1]);

            m.Rejette(PsimErrorKind.Serveur, 500);
            Verif.Faux((await m.Tick()).DoitSonner);
            m.Temps.Avancer(DeuxMinutes - 1);
            Verif.Faux((await m.Tick()).DoitSonner);
            m.Temps.Avancer(1);
            Verif.Vrai((await m.Tick()).NouvelleAlerte);
        });

        b.TestAsync("clic pendant l'envoi au relais : le nouveau reste à relayer", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Serveur, 500);
            m.Relayeur.Reponse = () => Task.FromResult(false);
            await m.Tick();
            m.Temps.Avancer(DeuxMinutes);
            Verif.Vrai((await m.Tick()).DoitSonner);
            m.Temps.Avancer(15_000);
            var envoi = new TaskCompletionSource<bool>();
            m.Relayeur.Reponse = () => envoi.Task;
            var tour = m.Tick(); // attend le relais, avec l'heure du premier clic
            var clic = m.Temps.Ms;
            Verif.Faux(m.Session.JaiVu().DoitSonner);
            envoi.SetResult(true);
            var v = await tour;
            Verif.Faux(v.Alarmes[0].EnvoyeParInternet, "le relais n'a que l'ancienne heure");
            m.Relayeur.Reponse = () => Task.FromResult(true);
            Verif.Vrai((await m.Tick()).Alarmes[0].EnvoyeParInternet);
            Verif.Egal(clic, m.Relayeur.Horodatages[^1]);
        });

        b.TestAsync("alarme acquittée entre-temps : ne resonne pas à l'échéance", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Serveur, 500);
            await m.Tick();
            m.Api.Rend(A("1", ring: false));
            m.Temps.Avancer(DeuxMinutes);
            var v = await m.Tick();
            Verif.Faux(v.DoitSonner);
            Verif.Egal(0, v.AcquittementsEnAttente);
        });

        b.TestAsync("le début du compte survit à un redémarrage", async () =>
        {
            var chemin = Path.Combine(racine, Guid.NewGuid().ToString("N"), "acquittements.json");
            var api = new FauxApi();
            var temps = new Horloge { Ms = Depart };
            var avant = new AlertSession(api, new FileAckStore(chemin), temps.Lire);
            api.Rend(A("1"));
            await avant.TickAsync();
            avant.JaiVu();
            api.AcquitteEchoue(PsimErrorKind.Serveur);
            await avant.TickAsync();
            Verif.Egal(Depart, new FileAckStore(chemin).Load()[0].PremiereErreurMs);

            temps.Avancer(DeuxMinutes);
            var apres = new AlertSession(api, new FileAckStore(chemin), temps.Lire);
            Verif.Vrai((await apres.TickAsync()).DoitSonner);
        });

        b.TestAsync("horloge reculée : ni bip immédiat, ni silence sans fin", async () =>
        {
            var m = new Monde();
            await m.Vu();
            m.Rejette(PsimErrorKind.Serveur, 500);
            await m.Tick();
            m.Temps.Avancer(-3_600_000);
            Verif.Faux((await m.Tick()).DoitSonner);
            m.Temps.Avancer(DeuxMinutes);
            Verif.Vrai((await m.Tick()).DoitSonner);
        });
    }
}
