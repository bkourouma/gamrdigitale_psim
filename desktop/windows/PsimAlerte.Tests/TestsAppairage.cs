using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsAppairage
{
    public static void Declarer(Banc b)
    {
        b.Groupe("Appairage");

        foreach (var (saisie, attendu) in new (string, string)[]
        {
            ("192.168.1.10:8443", "https://192.168.1.10:8443/"),
            ("  psim.local  ", "https://psim.local/"),
            ("https://psim.local:8443/tableau?x=1#/alarmes", "https://psim.local:8443/"),
            ("HTTPS://PSIM.Local", "https://psim.local/"),
            ("localhost:3000", "https://localhost:3000/"),
            ("http://localhost:3000/", "http://localhost:3000/"),
            ("http://127.0.0.1:8080", "http://127.0.0.1:8080/"),
            ("http://[::1]:8080/x", "http://[::1]:8080/"),
        })
        {
            b.Test("adresse acceptée : " + saisie.Trim(), () =>
            {
                Verif.Vrai(Appairage.TryNormaliserAdresse(saisie, out var adresse, out var erreur), erreur);
                Verif.Egal(attendu, adresse!.AbsoluteUri);
                Verif.Egal("", erreur);
            });
        }

        foreach (var saisie in new[]
        {
            "", "   ", "http://192.168.1.10", "http://psim.local", "http://localhost.evil.example", "http://127.0.0.2",
            "ftp://psim", "file:///c:/x", "https://", "https://awa:secret@psim.local", "http://localhost@evil.example",
            "psim local", "https://psim:0", "https://psim:99999", "http//192.168.1.10", "https:/psim",
        })
        {
            b.Test($"adresse refusée : « {saisie} »", () =>
            {
                Verif.Faux(Appairage.TryNormaliserAdresse(saisie, out var adresse, out var erreur));
                Verif.Egal(null, adresse);
                Verif.Vrai(erreur.Length > 10, "message en français attendu");
            });
        }

        b.Test("code : majuscules, sans espaces ni tirets", () =>
        {
            Verif.Egal("ABCDE12345", Appairage.NormaliserCode(" abcde-123 45 "));
            Verif.Egal("ABCDE12345", Appairage.NormaliserCode("abcde\u2013123\u00a045\u200b"));
        });

        b.Test("code valide : exactement 10 lettres ou chiffres", () =>
        {
            Verif.Vrai(Appairage.CodeValide("ABCDE12345"));
            Verif.Vrai(Appairage.CodeValide("abcde-12345"));
            foreach (var faux in new[] { "", "ABCDE1234", "ABCDE123456", "ABCDE1234!", "ÉBCDE12345", "ABCDE1234٥" })
            {
                Verif.Faux(Appairage.CodeValide(faux), faux);
            }
        });

        b.Test("lien d'appairage", () =>
        {
            const string lien = "psimalerte://pair?url=https%3A%2F%2F192.168.1.10%3A8443&code=abcde-12345";
            Verif.Vrai(Appairage.TryLireLienAppairage(lien, out var adresse, out var code));
            Verif.Egal("https://192.168.1.10:8443", adresse);
            Verif.Egal("ABCDE12345", code);
        });

        b.Test("lien d'appairage : barre oblique, casse et ordre libres", () =>
        {
            Verif.Vrai(Appairage.TryLireLienAppairage(
                " PSIMALERTE://PAIR/?code=ABCDE12345&url=https%3A%2F%2Fpsim&v=2 ", out var adresse, out _));
            Verif.Egal("https://psim", adresse);
        });

        foreach (var lien in new[]
        {
            "", "https://pair?url=a&code=ABCDE12345", "psimalerte://autre?url=a&code=ABCDE12345",
            "psimalerte://pair?code=ABCDE12345", "psimalerte://pair?url=a", "psimalerte://pair?url=&code=ABCDE12345",
            "psimalerte://pair?url=a&code=court", "psimalerte://pair?url=a&url=b&code=ABCDE12345",
            "psimalerte://pair?url=a%0Ab&code=ABCDE12345", "psimalerte://pair/x?url=a&code=ABCDE12345",
            "psimalerte://pair?url=" + new string('a', 9000) + "&code=ABCDE12345",
        })
        {
            b.Test("lien refusé : " + (lien.Length > 60 ? lien[..60] + "…" : lien), () =>
            {
                Verif.Faux(Appairage.TryLireLienAppairage(lien, out var adresse, out var code));
                Verif.Egal("", adresse);
                Verif.Egal("", code);
            });
        }
    }
}
