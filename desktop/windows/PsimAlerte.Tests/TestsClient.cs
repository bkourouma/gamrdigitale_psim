using System.Security.Authentication;
using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsClient
{
    private const string Cle = "pad_7_0123456789012345678901234567890123456789012";
    private static readonly Uri Adresse = new("https://psim.test:8443");

    private static PsimClient Client(FauxHandler h) => new(Adresse, Cle, h);

    public static void Declarer(Banc b)
    {
        b.Groupe("Client");

        b.TestAsync("lecture des alarmes : chemin et en-tête Bearer", async () =>
        {
            var h = FauxHandler.Rend(200, """{"serverTime":1,"alarms":[{"id":3}],"test":null}""");
            using var client = Client(h);
            var s = await client.GetAlarmsAsync();
            Verif.Egal("3", s.Alarms[0].Id);
            Verif.Egal(new Requete("GET", "/api/alert/alarms", "Bearer " + Cle, null), h.Requetes[0]);
        });

        b.TestAsync("appareil (me)", async () =>
        {
            var h = FauxHandler.Rend(200, """{"deviceId":"d","label":"PC","level":1,"siteName":"S","push":null}""");
            using var client = Client(h);
            Verif.Egal("PC", (await client.GetMeAsync()).Label);
            Verif.Egal("/api/alert/me", h.Requetes[0].Chemin);
        });

        b.TestAsync("appairage : code normalisé, platform windows, aucun en-tête", async () =>
        {
            var h = FauxHandler.Rend(200, """{"deviceKey":"pad_1_k","deviceId":"1","label":"PC","siteName":"S"}""");
            using var client = new PsimClient(Adresse, Cle, h);
            Verif.Egal("pad_1_k", (await client.PairAsync("abcde-12345")).DeviceKey);
            Verif.Egal(
                new Requete("POST", "/api/alert/pair", null, """{"code":"ABCDE12345","platform":"windows"}"""),
                h.Requetes[0]);
        });

        b.TestAsync("appairage : trop d'essais", async () =>
        {
            using var client = new PsimClient(Adresse, null, FauxHandler.Rend(429));
            var e = await Verif.LeveAsync<PsimException>(() => client.PairAsync("ABCDE12345"));
            Verif.Egal(PsimErrorKind.TropDEssais, e.Kind);
            Verif.Egal(429, e.StatusCode);
        });

        foreach (var (statut, genre) in new (int, PsimErrorKind)[]
        {
            (301, PsimErrorKind.ReponseIllisible), (302, PsimErrorKind.ReponseIllisible), (400, PsimErrorKind.Refuse),
            (401, PsimErrorKind.NonAutorise), (403, PsimErrorKind.Refuse), (404, PsimErrorKind.Refuse),
            (408, PsimErrorKind.Injoignable), (429, PsimErrorKind.TropDEssais), (500, PsimErrorKind.Serveur),
            (503, PsimErrorKind.Serveur),
        })
        {
            b.TestAsync($"lecture : statut {statut} => {genre}", async () =>
            {
                var h = FauxHandler.Rend(statut, "<html>");
                using var client = Client(h);
                var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
                Verif.Egal(genre, e.Kind);
                Verif.Egal(statut, e.StatusCode);
                Verif.Vrai(e.Message.Length > 10, "phrase française attendue");
                Verif.Egal(1, h.Requetes.Count, "aucune redirection suivie");
            });
        }

        b.TestAsync("message d'erreur du serveur repris, clé masquée", async () =>
        {
            using var client = Client(FauxHandler.Rend(500, $$"""{"error":"clé {{Cle}} inconnue"}"""));
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal("clé *** inconnue", e.Message);
            Verif.Faux(e.ToString().Contains(Cle), "la clé ne doit apparaître nulle part");
        });

        b.TestAsync("200 illisible => ReponseIllisible", async () =>
        {
            using var client = Client(FauxHandler.Rend(200, "<html>portail captif</html>"));
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal(PsimErrorKind.ReponseIllisible, e.Kind);
        });

        b.TestAsync("réponse trop grosse (longueur annoncée)", async () =>
        {
            using var client = Client(FauxHandler.Rend(200, new string(' ', 3 * 1024 * 1024)));
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal(PsimErrorKind.ReponseIllisible, e.Kind);
        });

        b.TestAsync("réponse trop grosse (sans longueur annoncée)", async () =>
        {
            var h = new FauxHandler((_, _) => Task.FromResult(new HttpResponseMessage
            {
                Content = new StreamContent(new FluxSimule(3 * 1024 * 1024, casse: false)),
            }));
            using var client = Client(h);
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal(PsimErrorKind.ReponseIllisible, e.Kind);
        });

        b.TestAsync("coupure pendant le corps => Injoignable", async () =>
        {
            var h = new FauxHandler((_, _) => Task.FromResult(new HttpResponseMessage
            {
                Content = new StreamContent(new FluxSimule(10, casse: true)),
            }));
            using var client = Client(h);
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal(PsimErrorKind.Injoignable, e.Kind);
        });

        b.TestAsync("échec TLS dans la chaîne des causes => Certificat", async () =>
        {
            var erreur = new HttpRequestException("SSL", new IOException("x", new AuthenticationException("refusé")));
            using var client = Client(FauxHandler.Echoue(erreur));
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal(PsimErrorKind.Certificat, e.Kind);
            Verif.Egal(null, e.StatusCode);
        });

        b.TestAsync("réseau coupé => Injoignable", async () =>
        {
            using var client = Client(FauxHandler.Echoue(new HttpRequestException("refusé")));
            Verif.Egal(PsimErrorKind.Injoignable,
                (await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync())).Kind);
            Verif.Egal(PsimErrorKind.Injoignable,
                (await Verif.LeveAsync<PsimException>(() => client.AckAsync("1", 1))).Kind);
        });

        b.TestAsync("délai dépassé => Injoignable, pas une annulation", async () =>
        {
            var h = new FauxHandler(async (_, ct) =>
            {
                await Task.Delay(Timeout.Infinite, ct);
                return FauxHandler.Reponse(200, "{}");
            });
            using var client = new PsimClient(Adresse, Cle, h) { Delai = TimeSpan.FromMilliseconds(50) };
            var e = await Verif.LeveAsync<PsimException>(() => client.GetAlarmsAsync());
            Verif.Egal(PsimErrorKind.Injoignable, e.Kind);
        });

        b.TestAsync("annulation par l'appelant => OperationCanceledException", async () =>
        {
            using var annulation = new CancellationTokenSource();
            var h = new FauxHandler(async (_, ct) =>
            {
                annulation.Cancel();
                await Task.Delay(Timeout.Infinite, ct);
                return FauxHandler.Reponse(200, "{}");
            });
            using var client = Client(h);
            await Verif.LeveAsync<OperationCanceledException>(() => client.GetAlarmsAsync(annulation.Token));
        });

        foreach (var (statut, resultat) in new (int, AckResult)[]
        {
            (200, AckResult.Acquitte), (204, AckResult.Acquitte), (409, AckResult.DejaAcquitte),
            (404, AckResult.Introuvable), (400, AckResult.Refuse), (403, AckResult.Refuse), (422, AckResult.Refuse),
        })
        {
            b.TestAsync($"acquittement : statut {statut} => {resultat}", async () =>
            {
                var h = FauxHandler.Rend(statut, """{"error":"x"}""");
                using var client = Client(h);
                Verif.Egal(resultat, await client.AckAsync("12", 1_800_000_000_000));
                Verif.Egal("POST", h.Requetes[0].Methode);
                Verif.Egal("/api/alert/alarms/12/ack", h.Requetes[0].Chemin);
                Verif.Egal("Bearer " + Cle, h.Requetes[0].Autorisation);
                Verif.Egal("""{"ts":1800000000000}""", h.Requetes[0].Corps);
            });
        }

        foreach (var (statut, genre) in new (int, PsimErrorKind)[]
        {
            (302, PsimErrorKind.ReponseIllisible), (401, PsimErrorKind.NonAutorise), (408, PsimErrorKind.Injoignable),
            (429, PsimErrorKind.TropDEssais), (500, PsimErrorKind.Serveur),
        })
        {
            b.TestAsync($"acquittement : statut {statut} => exception {genre}", async () =>
            {
                using var client = Client(FauxHandler.Rend(statut));
                Verif.Egal(genre, (await Verif.LeveAsync<PsimException>(() => client.AckAsync("12", 1))).Kind);
            });
        }

        b.TestAsync("identifiant d'alarme échappé dans l'adresse", async () =>
        {
            var h = FauxHandler.Rend(200);
            using var client = Client(h);
            await client.AckAsync("../a/b ?#", 1);
            Verif.Egal("/api/alert/alarms/..%2Fa%2Fb%20%3F%23/ack", h.Requetes[0].Chemin);
        });

        b.TestAsync("identifiant « . » ou « .. » jamais envoyé", async () =>
        {
            var h = FauxHandler.Rend(200);
            using var client = Client(h);
            foreach (var id in new[] { "", ".", ".." }) Verif.Egal(AckResult.Introuvable, await client.AckAsync(id, 1));
            Verif.Egal(0, h.Requetes.Count);
        });

        b.Test("http refusé hors de ce PC", () =>
        {
            Verif.Leve<ArgumentException>(() => new PsimClient(new Uri("http://192.168.1.10"), Cle));
            new PsimClient(new Uri("http://127.0.0.1:1"), Cle).Dispose();
        });

        b.Test("clé mal formée refusée sans être répétée", () =>
        {
            var e = Verif.Leve<ArgumentException>(() => new PsimClient(Adresse, "secret\r\nX: 1"));
            Verif.Faux(e.Message.Contains("secret"));
        });

        b.Test("connexion réelle : pas de redirection, certificat laissé à Windows", () =>
        {
            using var handler = PsimClient.CreerHandler();
            Verif.Faux(handler.AllowAutoRedirect);
            Verif.Egal(null, handler.SslOptions.RemoteCertificateValidationCallback);
        });
    }
}
