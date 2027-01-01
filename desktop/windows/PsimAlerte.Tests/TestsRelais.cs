using System.Text;
using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsRelais
{
    // Vecteurs officiels du contrat (communs au PSIM, au portail et aux applications).
    private const string Cle = "pad_7_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    private const string Empreinte = "0608c53734cc27070db45acc3f9b86bebbfe02d1d1c75ccef152f0050fdf4cd3";
    private const string Signature = "7c80dae1e51d5e7d311a5fe7f0ee92552039f6a060e2b7c84fad507363e930e6";
    private const long Ts = 1_767_225_600_000;

    private static readonly RelayInfo Relais = new("https://portail.test/suivi", "site-exemple", "jeton-SECRET");

    private sealed record Envoi(RelayInfo Relais, string DeviceId, string IncidentId, long Ts, string Sig);

    private sealed class FauxRelais : IRelais
    {
        public List<Envoi> Envois { get; } = [];

        public Func<Envoi, Task<bool>> Reponse { get; set; } = _ => Task.FromResult(true);

        public bool LimiteAtteinte { get; set; }

        public Task<bool> EnvoyerAsync(
            RelayInfo relais, string deviceId, string incidentId, long ts, string sig, CancellationToken ct = default)
        {
            ct.ThrowIfCancellationRequested();
            var envoi = new Envoi(relais, deviceId, incidentId, ts, sig);
            Envois.Add(envoi);
            return Reponse(envoi);
        }
    }

    private sealed class Monde
    {
        public FauxApi Api { get; } = new();
        public FauxRelais Relayeur { get; } = new();
        public MemoireStore Store { get; } = new();
        public Horloge Temps { get; } = new() { Ms = Ts };
        public List<RelayInfo?> Changements { get; } = [];
        public AlertSession Session { get; private set; }

        public Monde(RelayInfo? relais = null, bool sansRelais = false)
        {
            var info = sansRelais ? null : relais ?? Relais;
            Api.Moi = () => Task.FromResult(new DeviceInfo("7", "PC", 1, "Site", info));
            Session = Nouvelle(info);
        }

        public void Redemarrer() => Session = Nouvelle(Relais);

        public Task<SessionView> Tick() => Session.TickAsync();

        /// <summary>Alarmes lues au site, « J'ai vu », puis le PSIM devient injoignable.</summary>
        public async Task VuHorsSite(params string[] ids)
        {
            Api.Rend(ids.Select(A).ToArray());
            await Tick();
            Session.JaiVu();
            HorsSite();
            Api.Appels.Clear();
        }

        public void HorsSite(PsimErrorKind genre = PsimErrorKind.Injoignable)
        {
            Api.Tombe(genre);
            Api.AcquitteEchoue(genre);
        }

        private AlertSession Nouvelle(RelayInfo? info)
        {
            var session = new AlertSession(Api, Store, Temps.Lire, Relayeur, new RelaisConfig(Cle, "7", info));
            session.RelaisModifie += Changements.Add;
            return session;
        }
    }

    private static Alarm A(string id) => new(id, "critical", "", "", "", "fire", 1000, "open", null, null, true);

    private static string[] Relayes(Monde m) => m.Relayeur.Envois.Select(e => e.IncidentId).ToArray();

    public static void Declarer(Banc b, string racine)
    {
        Signatures(b);
        Client(b);
        Lecture(b);
        Reglage(b, racine);
        Envois(b, racine);
        Appareil(b);
    }

    private static void Signatures(Banc b)
    {
        b.Groupe("Signature du relais");

        b.Test("vecteur officiel", () =>
        {
            var empreinte = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.ASCII.GetBytes(Cle)));
            Verif.Egal(Empreinte, empreinte.ToLowerInvariant());
            Verif.Egal(Signature, RelaisSignature.Signer(Cle, "site-exemple", "7", "42", Ts));
        });

        b.Test("zéros de tête retirés avant de signer", () =>
            Verif.Egal(Signature, RelaisSignature.Signer(Cle, "site-exemple", "007", "0042", Ts)));

        b.Test("chaque champ compte", () =>
        {
            foreach (var autre in new[]
            {
                RelaisSignature.Signer(Cle + "x", "site-exemple", "7", "42", Ts),
                RelaisSignature.Signer(Cle, "autre", "7", "42", Ts),
                RelaisSignature.Signer(Cle, "site-exemple", "8", "42", Ts),
                RelaisSignature.Signer(Cle, "site-exemple", "7", "43", Ts),
                RelaisSignature.Signer(Cle, "site-exemple", "7", "42", Ts + 1),
            })
            {
                Verif.Faux(autre == Signature);
            }
        });

        b.Test("jeton et clé absents des journaux", () =>
        {
            var textes = new[]
            {
                Relais.ToString(),
                new RelaisConfig(Cle, "7", Relais).ToString(),
                new DeviceInfo("7", "PC", 1, "S", Relais).ToString(),
                new Reglages(new Uri("https://psim"), Cle, "7", "PC", "S", Relais).ToString(),
            };
            foreach (var texte in textes)
            {
                Verif.Faux(texte.Contains("SECRET") || texte.Contains("AAAA"), texte);
            }
        });
    }

    private static void Client(Banc b)
    {
        b.Groupe("Client du relais");

        static Task<bool> Envoyer(IRelais client, RelayInfo? info = null, string appareil = "7", string incident = "42") =>
            client.EnvoyerAsync(info ?? Relais, appareil, incident, Ts, Signature);

        b.TestAsync("requête : préfixe conservé, X-Relay-Token, sans Authorization, nombres JSON", async () =>
        {
            string? jeton = null;
            var h = new FauxHandler((requete, _) =>
            {
                jeton = requete.Headers.GetValues("X-Relay-Token").Single();
                return Task.FromResult(FauxHandler.Reponse(202, """{"status":"queued"}"""));
            });
            using var client = new RelaisClient(h);
            Verif.Vrai(await Envoyer(client));
            Verif.Egal("jeton-SECRET", jeton);
            Verif.Egal(
                new Requete("POST", "/suivi/api/relay/ack", null,
                    $$"""{"siteId":"site-exemple","deviceId":7,"incidentId":42,"ts":{{Ts}},"sig":"{{Signature}}"}"""),
                h.Requetes[0]);
        });

        b.TestAsync("identifiants non canoniques envoyés en chaînes, barre finale sans doublon", async () =>
        {
            var h = FauxHandler.Rend(202);
            using var client = new RelaisClient(h);
            await Envoyer(client, Relais with { Url = "https://portail.test/" }, "007", "a-1");
            await Envoyer(client, appareil: "9007199254740993", incident: "1.0");
            Verif.Egal("/api/relay/ack", h.Requetes[0].Chemin);
            Verif.Vrai(h.Requetes[0].Corps!.Contains("\"deviceId\":\"007\",\"incidentId\":\"a-1\""), h.Requetes[0].Corps!);
            Verif.Vrai(h.Requetes[1].Corps!.Contains("\"deviceId\":\"9007199254740993\",\"incidentId\":\"1.0\""));
        });

        foreach (var statut in new[] { 200, 204, 302, 400, 401, 403, 404, 500 })
        {
            b.TestAsync($"statut {statut} => non pris", async () =>
            {
                var h = FauxHandler.Rend(statut);
                using var client = new RelaisClient(h);
                Verif.Faux(await Envoyer(client));
                Verif.Faux(client.LimiteAtteinte);
                Verif.Egal(1, h.Requetes.Count);
            });
        }

        b.TestAsync("429 signalé, puis oublié au succès suivant", async () =>
        {
            var statut = 429;
            using var client = new RelaisClient(new FauxHandler((_, _) => Task.FromResult(FauxHandler.Reponse(statut, "{}"))));
            Verif.Faux(await Envoyer(client));
            Verif.Vrai(client.LimiteAtteinte);
            statut = 202;
            Verif.Vrai(await Envoyer(client));
            Verif.Faux(client.LimiteAtteinte);
        });

        b.TestAsync("erreur réseau ou TLS : faux, sans exception", async () =>
        {
            foreach (var erreur in new Exception[]
            {
                new HttpRequestException("refusé"),
                new HttpRequestException("SSL", new System.Security.Authentication.AuthenticationException()),
                new IOException("coupé"),
            })
            {
                using var client = new RelaisClient(FauxHandler.Echoue(erreur));
                Verif.Faux(await Envoyer(client));
            }
        });

        b.TestAsync("délai dépassé : faux ; annulation de l'appelant : propagée", async () =>
        {
            var h = new FauxHandler(async (_, ct) =>
            {
                await Task.Delay(Timeout.Infinite, ct);
                return FauxHandler.Reponse(202, "{}");
            });
            using var lent = new RelaisClient(h) { Delai = TimeSpan.FromMilliseconds(50) };
            Verif.Faux(await Envoyer(lent));

            using var annulation = new CancellationTokenSource(TimeSpan.FromMilliseconds(30));
            using var client = new RelaisClient(h);
            await Verif.LeveAsync<OperationCanceledException>(
                () => client.EnvoyerAsync(Relais, "7", "42", Ts, Signature, annulation.Token));
        });

        b.TestAsync("adresse non sûre ou jeton inutilisable : rien n'est envoyé", async () =>
        {
            var h = FauxHandler.Rend(202);
            using var client = new RelaisClient(h);
            foreach (var info in new[]
            {
                Relais with { Url = "http://portail.test" },
                Relais with { Url = "n'importe quoi" },
                Relais with { Url = "https://u:p@portail.test" },
                Relais with { Token = "a\r\nb" },
            })
            {
                Verif.Faux(await Envoyer(client, info), info.Url);
            }

            Verif.Egal(0, h.Requetes.Count);
            Verif.Vrai(await Envoyer(client, Relais with { Url = "http://127.0.0.1:9000" }));
        });
    }

    private static void Lecture(Banc b)
    {
        b.Groupe("Lecture de /me");

        static RelayInfo? Lire(string relais) =>
            PsimJson.ParseMe($$"""{"deviceId":"7","label":"PC","level":1,"siteName":"S","relay":{{relais}}}""").Relay;

        b.Test("relais complet", () => Verif.Egal(
            Relais,
            Lire("""{"url":" https://portail.test/suivi ","siteId":"site-exemple","token":"jeton-SECRET","x":1}""")));

        b.Test("site numérique, http sur ce PC", () => Verif.Egal(
            new RelayInfo("http://localhost:9000", "3", "t"),
            Lire("""{"url":"http://localhost:9000","siteId":3,"token":"t"}""")));

        b.Test("relay absent : null", () => Verif.Egal(null, PsimJson.ParseMe("""{"deviceId":"7"}""").Relay));

        foreach (var (nom, json) in new (string, string)[]
        {
            ("null", "null"),
            ("pas un objet", "\"https://x\""),
            ("vide", "{}"),
            ("sans url", """{"siteId":"s","token":"t"}"""),
            ("sans site", """{"url":"https://p","token":"t"}"""),
            ("sans jeton", """{"url":"https://p","siteId":"s"}"""),
            ("http distant", """{"url":"http://p.test","siteId":"s","token":"t"}"""),
            ("ftp", """{"url":"ftp://p","siteId":"s","token":"t"}"""),
            ("avec requête", """{"url":"https://p?a=1","siteId":"s","token":"t"}"""),
            ("site sur deux lignes", """{"url":"https://p","siteId":"s\nx","token":"t"}"""),
            ("jeton avec espace", """{"url":"https://p","siteId":"s","token":"a b"}"""),
        })
        {
            b.Test("relais ignoré : " + nom, () => Verif.Egal(null, Lire(json)));
        }
    }

    private static void Reglage(Banc b, string racine)
    {
        b.Groupe("Réglages avec relais");

        string Dossier() => Path.Combine(racine, Guid.NewGuid().ToString("N"));
        var exemple = new Reglages(new Uri("https://psim.test"), Cle, "7", "PC", "S", Relais);

        b.Test("aller-retour, jeton jamais en clair", () =>
        {
            var dossier = Dossier();
            var store = new ReglagesStore(dossier, new FauxProtecteur());
            store.Enregistrer(exemple);
            Verif.Egal(exemple, store.Charger());
            var texte = File.ReadAllText(Path.Combine(dossier, "reglages.json"));
            Verif.Faux(texte.Contains("SECRET"), "jeton en clair");
            Verif.Faux(texte.Contains(Convert.ToBase64String(Encoding.UTF8.GetBytes(Relais.Token))), "jeton seulement encodé");
            store.Enregistrer(exemple with { Relay = null });
            Verif.Egal(null, store.Charger()!.Relay);
        });

        foreach (var (nom, relais) in new (string, string)[]
        {
            ("ancien fichier sans relais", ""),
            ("relais null", ",\"relay\":null"),
            ("jeton abîmé", ",\"relay\":{\"url\":\"https://p\",\"siteId\":\"s\",\"token\":\"!!\"}"),
            ("relais en http", ",\"relay\":{\"url\":\"http://p.test\",\"siteId\":\"s\",\"token\":\"Lg==\"}"),
        })
        {
            b.Test(nom + " : l'appairage reste chargé", () =>
            {
                var dossier = Dossier();
                Directory.CreateDirectory(dossier);
                var cle = Convert.ToBase64String(new FauxProtecteur().Proteger(Encoding.UTF8.GetBytes(Cle)));
                File.WriteAllText(
                    Path.Combine(dossier, "reglages.json"),
                    $$"""{"adresse":"https://psim.test/","cle":"{{cle}}","deviceId":"7","label":"PC","siteName":"S"{{relais}}}""");
                var lu = new ReglagesStore(dossier, new FauxProtecteur()).Charger();
                Verif.Egal(Cle, lu?.DeviceKey);
                Verif.Egal(null, lu?.Relay);
            });
        }
    }

    private static void Envois(Banc b, string racine)
    {
        b.Groupe("Relais (session)");

        b.TestAsync("PSIM joignable : le relais n'est pas utilisé", async () =>
        {
            var m = new Monde();
            m.Api.Rend(A("42"));
            await m.Tick();
            m.Session.JaiVu();
            m.Api.Rend();
            var v = await m.Tick();
            Verif.Egal(0, m.Relayeur.Envois.Count);
            Verif.Egal(CheminConfirmation.Psim, v.DerniereConfirmation);
        });

        b.TestAsync("hors site : un tour suffit, un essai PSIM puis le relais pour chaque alarme", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42", "43");
            var v = await m.Tick();
            Verif.Suite(["ack 42", "lire"], m.Api.Appels);
            Verif.Suite(["43", "42"], Relayes(m));
            var envoi = m.Relayeur.Envois.Single(e => e.IncidentId == "42");
            Verif.Egal(new Envoi(Relais, "7", "42", Ts, Signature), envoi);
            Verif.Egal(2, v.AcquittementsEnAttente);
            Verif.Vrai(v.Alarmes.All(e => e.EnvoyeParInternet && e.AcquittementEnAttente && !e.Sonne));
            Verif.Faux(v.DoitSonner);
            Verif.Egal(CheminConfirmation.Internet, v.DerniereConfirmation);
            Verif.Vrai(m.Store.Contenu.All(a => a.EnvoyeParInternet));
        });

        b.TestAsync("relayé : plus renvoyé au relais, PSIM toujours essayé, 409 termine", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42", "43");
            await m.Tick();
            m.Temps.Avancer(120_000);
            m.Api.Appels.Clear();
            await m.Tick();
            Verif.Egal(2, m.Relayeur.Envois.Count);
            Verif.Egal(1, m.Api.Appels.Count(a => a.StartsWith("ack ")));
            m.Api.AcquitteEn(AckResult.DejaAcquitte);
            m.Api.Rend();
            var v = await m.Tick();
            Verif.Egal(0, v.AcquittementsEnAttente);
            Verif.Egal(0, m.Store.Contenu.Count);
            Verif.Egal(CheminConfirmation.Psim, v.DerniereConfirmation);
        });

        foreach (var genre in new[] { PsimErrorKind.Certificat, PsimErrorKind.Serveur, PsimErrorKind.ReponseIllisible })
        {
            b.TestAsync($"{genre} => relais", async () =>
            {
                var m = new Monde();
                await m.VuHorsSite("42");
                m.HorsSite(genre);
                await m.Tick();
                Verif.Suite(["42"], Relayes(m));
            });
        }

        foreach (var genre in new[] { PsimErrorKind.NonAutorise, PsimErrorKind.TropDEssais })
        {
            b.TestAsync($"{genre} => pas de relais", async () =>
            {
                var m = new Monde();
                await m.VuHorsSite("42");
                m.HorsSite(genre);
                Verif.Egal(1, (await m.Tick()).AcquittementsEnAttente);
                Verif.Egal(0, m.Relayeur.Envois.Count);
            });
        }

        foreach (var resultat in new[] { AckResult.Refuse, AckResult.Introuvable })
        {
            b.TestAsync($"{resultat} => pas de relais", async () =>
            {
                var m = new Monde();
                await m.VuHorsSite("42");
                m.Api.AcquitteEn(resultat);
                await m.Tick();
                Verif.Egal(0, m.Relayeur.Envois.Count);
            });
        }

        b.TestAsync("alarme close (404) : terminé, ni PSIM ni relais ensuite", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42");
            await m.Tick(); // prise par le relais, toujours en file
            m.Api.AcquitteEn(AckResult.Introuvable);
            Verif.Egal(0, (await m.Tick()).AcquittementsEnAttente);
            m.Api.Appels.Clear();
            m.HorsSite();
            m.Temps.Avancer(600_000);
            await m.Tick();
            Verif.Suite(["lire"], m.Api.Appels);
            Verif.Egal(1, m.Relayeur.Envois.Count);
        });

        b.TestAsync("erreur serveur sur une seule alarme : elle seule passe par le relais", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42", "43");
            m.Api.Acquittement = id => id == "42"
                ? Task.FromException<AckResult>(FauxApi.Erreur(PsimErrorKind.Serveur))
                : Task.FromResult(AckResult.Acquitte);
            await m.Tick();
            Verif.Suite(["42"], Relayes(m));
        });

        b.TestAsync("un essai n'est jamais relayé", async () =>
        {
            var m = new Monde();
            m.Api.RendAvecEssai(new TestSignal("t", 1));
            await m.Tick();
            m.Session.JaiVu();
            m.HorsSite();
            await m.Tick();
            Verif.Egal(0, m.Relayeur.Envois.Count);
            Verif.Egal(0, m.Api.Appels.Count(a => a.StartsWith("ack ")));
        });

        b.TestAsync("sans relais annoncé, sans IRelais ou sans configuration : rien, sans erreur", async () =>
        {
            var m = new Monde(sansRelais: true);
            await m.VuHorsSite("42");
            await m.Tick();
            Verif.Egal(0, m.Relayeur.Envois.Count);

            var relayeur = new FauxRelais();
            foreach (var session in new[]
            {
                new AlertSession(m.Api, new MemoireStore(), relais: relayeur),
                new AlertSession(m.Api, new MemoireStore(), config: new RelaisConfig(Cle, "7", Relais)),
            })
            {
                m.Api.Rend(A("1"));
                await session.TickAsync();
                session.JaiVu();
                m.HorsSite();
                Verif.Egal(1, (await session.TickAsync()).AcquittementsEnAttente);
            }

            Verif.Egal(0, relayeur.Envois.Count);
        });

        b.TestAsync("échec du relais : nouvel essai après 15 s, pas avant", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42", "43");
            m.Relayeur.Reponse = _ => Task.FromResult(false);
            var v = await m.Tick();
            Verif.Egal(2, m.Relayeur.Envois.Count, "chaque alarme tentée dans le même tour");
            Verif.Egal(null, v.DerniereConfirmation);
            Verif.Faux(v.Alarmes.Any(e => e.EnvoyeParInternet));
            m.Temps.Avancer(14_999);
            await m.Tick();
            Verif.Egal(2, m.Relayeur.Envois.Count);
            m.Temps.Avancer(1);
            m.Relayeur.Reponse = _ => Task.FromResult(true);
            v = await m.Tick();
            Verif.Egal(4, m.Relayeur.Envois.Count);
            Verif.Egal(CheminConfirmation.Internet, v.DerniereConfirmation);
        });

        b.TestAsync("429 : tout le relais attend 60 s", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42", "43");
            m.Relayeur.Reponse = _ => Task.FromResult(false);
            m.Relayeur.LimiteAtteinte = true;
            await m.Tick();
            Verif.Egal(1, m.Relayeur.Envois.Count, "on n'insiste pas");
            m.Temps.Avancer(59_999);
            await m.Tick();
            Verif.Egal(1, m.Relayeur.Envois.Count);
            m.Temps.Avancer(1);
            m.Relayeur.Reponse = _ => Task.FromResult(true);
            m.Relayeur.LimiteAtteinte = false;
            await m.Tick();
            Verif.Egal(3, m.Relayeur.Envois.Count);
        });

        b.TestAsync("horloge reculée : la pause ne dure pas une heure", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42");
            m.Relayeur.Reponse = _ => Task.FromResult(false);
            await m.Tick();
            m.Temps.Avancer(-3_600_000);
            await m.Tick();
            Verif.Egal(2, m.Relayeur.Envois.Count);
        });

        b.TestAsync("relais lent : le reste part au tour suivant", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42", "43", "44");
            m.Relayeur.Reponse = _ =>
            {
                m.Temps.Avancer(3_000);
                return Task.FromResult(true);
            };
            await m.Tick();
            Verif.Egal(2, m.Relayeur.Envois.Count);
            await m.Tick();
            Verif.Egal(3, m.Relayeur.Envois.Count);
            Verif.Egal(3, m.Relayeur.Envois.Select(e => e.IncidentId).Distinct().Count());
        });

        b.TestAsync("relais qui lève : traité comme un échec", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42");
            m.Relayeur.Reponse = _ => throw new InvalidOperationException("imprévu");
            var v = await m.Tick();
            Verif.Egal(1, v.AcquittementsEnAttente);
            Verif.Egal(ConnectionState.Injoignable, v.Connexion);
        });

        b.TestAsync("annulation pendant le relais : propagée, session utilisable", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42");
            using var annulation = new CancellationTokenSource();
            m.Relayeur.Reponse = _ =>
            {
                annulation.Cancel();
                return Task.FromException<bool>(new OperationCanceledException(annulation.Token));
            };
            await Verif.LeveAsync<OperationCanceledException>(() => m.Session.TickAsync(annulation.Token));
            m.Relayeur.Reponse = _ => Task.FromResult(true);
            Verif.Egal(CheminConfirmation.Internet, (await m.Tick()).DerniereConfirmation);
        });

        b.TestAsync("heure signée : clic à l'heure du PSIM, figée après redémarrage", async () =>
        {
            var m = new Monde();
            var serveur = m.Temps.Ms + 7_200_000; // PC en retard de deux heures
            m.Api.Lecture = () => Task.FromResult(new AlarmSnapshot(serveur, [A("42")], null));
            await m.Tick();
            m.Temps.Avancer(10_000);
            m.Session.JaiVu();
            var attendu = serveur + 10_000;
            Verif.Egal(attendu, m.Store.Contenu[0].RelaisTs);

            m.Redemarrer();
            m.HorsSite();
            m.Temps.Avancer(3_600_000);
            await m.Tick();
            Verif.Egal(attendu, m.Relayeur.Envois[0].Ts);
            Verif.Egal(RelaisSignature.Signer(Cle, "site-exemple", "7", "42", attendu), m.Relayeur.Envois[0].Sig);
        });

        b.TestAsync("ancienne file sans heure signée : déduite de l'heure du clic", async () =>
        {
            var m = new Monde();
            m.Store.Save([new PendingAck("42", 1000, Ts - 5_000)]);
            m.Redemarrer();
            m.HorsSite();
            await m.Tick();
            Verif.Egal(Ts - 5_000, m.Relayeur.Envois[0].Ts);
        });

        b.TestAsync("clic de plus de 24 h : plus proposé au relais", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42");
            m.Temps.Avancer(24 * 3_600_000 + 1);
            Verif.Egal(1, (await m.Tick()).AcquittementsEnAttente);
            Verif.Egal(0, m.Relayeur.Envois.Count);
        });

        b.TestAsync("l'état relayé survit à un redémarrage", async () =>
        {
            var chemin = Path.Combine(racine, Guid.NewGuid().ToString("N"), "acquittements.json");
            var api = new FauxApi();
            var relayeur = new FauxRelais();
            var config = new RelaisConfig(Cle, "7", Relais);
            var avant = new AlertSession(api, new FileAckStore(chemin), relais: relayeur, config: config);
            api.Rend(A("42"));
            await avant.TickAsync();
            avant.JaiVu();
            api.Tombe();
            api.AcquitteEchoue(PsimErrorKind.Injoignable);
            await avant.TickAsync();

            var apres = new AlertSession(api, new FileAckStore(chemin), relais: relayeur, config: config);
            await apres.TickAsync();
            Verif.Egal(1, relayeur.Envois.Count);
            Verif.Egal(1, apres.View.AcquittementsEnAttente);
            Verif.Vrai(new FileAckStore(chemin).Load()[0].EnvoyeParInternet);
        });

        b.TestAsync("confirmation effacée quand une nouvelle alerte se met à sonner", async () =>
        {
            var m = new Monde();
            await m.VuHorsSite("42");
            await m.Tick();
            Verif.Egal(CheminConfirmation.Internet, (await m.Tick()).DerniereConfirmation);
            m.Api.Rend(A("42"), A("43"));
            var v = await m.Tick();
            Verif.Vrai(v.NouvelleAlerte);
            Verif.Egal(null, v.DerniereConfirmation);
        });
    }

    private static void Appareil(Banc b)
    {
        b.Groupe("Relais annoncé par /me");

        var autre = Relais with { Token = "nouveau" };
        static Task<DeviceInfo> Moi(RelayInfo? relais) => Task.FromResult(new DeviceInfo("7", "PC", 1, "S", relais));

        b.TestAsync("lu au premier tour réussi puis toutes les 10 minutes", async () =>
        {
            var m = new Monde();
            m.Api.Tombe();
            await m.Tick();
            Verif.Egal(0, m.Api.LecturesMe, "pas avant un tour réussi");
            m.Api.Rend();
            await m.Tick();
            Verif.Egal(1, m.Api.LecturesMe);
            m.Temps.Avancer(599_999);
            await m.Tick();
            Verif.Egal(1, m.Api.LecturesMe);
            m.Temps.Avancer(1);
            await m.Tick();
            Verif.Egal(2, m.Api.LecturesMe);
            Verif.Egal(0, m.Changements.Count, "valeur inchangée");
        });

        b.TestAsync("changement puis retrait signalés, et appliqués aux envois", async () =>
        {
            var m = new Monde();
            m.Api.Moi = () => Moi(autre);
            await m.VuHorsSite("42");
            Verif.Suite([autre], m.Changements.Select(r => r!));
            m.Relayeur.Reponse = _ => Task.FromResult(false);
            await m.Tick();
            Verif.Egal(autre, m.Relayeur.Envois[0].Relais);

            m.Api.Rend(A("42"));
            m.Api.Moi = () => Moi(null);
            m.Temps.Avancer(600_000);
            await m.Tick();
            Verif.Egal(2, m.Changements.Count);
            Verif.Egal(null, m.Changements[1]);
            var envois = m.Relayeur.Envois.Count;
            m.HorsSite();
            m.Temps.Avancer(60_000);
            await m.Tick();
            Verif.Egal(envois, m.Relayeur.Envois.Count, "relais retiré");
        });

        b.TestAsync("relais appris du PSIM quand les réglages n'en avaient pas", async () =>
        {
            var m = new Monde(sansRelais: true);
            m.Api.Moi = () => Moi(Relais);
            await m.VuHorsSite("42");
            await m.Tick();
            Verif.Suite(["42"], Relayes(m));
        });

        b.TestAsync("échec de /me : valeur gardée, état intact, nouvel essai après 1 minute", async () =>
        {
            var m = new Monde();
            m.Api.Moi = () => Task.FromException<DeviceInfo>(FauxApi.Erreur(PsimErrorKind.NonAutorise));
            m.Api.Rend(A("42"));
            var v = await m.Tick();
            Verif.Egal(ConnectionState.Connecte, v.Connexion);
            Verif.Vrai(v.DoitSonner);
            Verif.Egal(ConnectionState.Connecte, m.Session.View.Connexion);
            Verif.Egal(0, m.Changements.Count);
            await m.Tick();
            Verif.Egal(1, m.Api.LecturesMe);
            m.Temps.Avancer(60_000);
            await m.Tick();
            Verif.Egal(2, m.Api.LecturesMe);
            m.Session.JaiVu();
            m.HorsSite();
            await m.Tick();
            Verif.Suite(["42"], Relayes(m));
        });

        b.TestAsync("/me lent : les alarmes sonnent sans l'attendre, un seul appel à la fois", async () =>
        {
            var m = new Monde();
            var reponse = new TaskCompletionSource<DeviceInfo>();
            m.Api.Moi = () => reponse.Task;
            m.Api.Rend(A("42"));
            Verif.Vrai((await m.Tick()).DoitSonner);
            m.Temps.Avancer(700_000);
            await m.Tick();
            Verif.Egal(1, m.Api.LecturesMe);
            reponse.SetResult(new DeviceInfo("7", "PC", 1, "S", autre));
            Verif.Suite([autre], m.Changements.Select(r => r!));
        });

        b.TestAsync("un abonné qui lève n'arrête pas la surveillance", async () =>
        {
            var m = new Monde();
            m.Session.RelaisModifie += _ => throw new IOException("disque");
            m.Api.Moi = () => Moi(autre);
            m.Api.Rend(A("42"));
            Verif.Vrai((await m.Tick()).DoitSonner);
            Verif.Vrai((await m.Tick()).DoitSonner);
        });
    }
}
