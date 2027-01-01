using System.Diagnostics.CodeAnalysis;
using System.Globalization;

namespace PsimAlerte.Core;

/// <summary>Saisie de l'adresse du PSIM et du code d'appairage (à la main ou par lien <c>psimalerte://</c>).</summary>
public static class Appairage
{
    private const int LongueurLienMax = 4096;
    private const int LongueurCode = 10;

    public static bool TryNormaliserAdresse(string saisie, [NotNullWhen(true)] out Uri? adresse, out string erreur)
    {
        adresse = null;
        var texte = (saisie ?? "").Trim();
        if (texte.Length == 0)
        {
            erreur = "Saisissez l'adresse du PSIM.";
            return false;
        }

        // Sans « :// », « localhost:8443 » serait lu comme un schéma « localhost ».
        if (!texte.Contains("://", StringComparison.Ordinal)) texte = "https://" + texte;

        if (!Uri.TryCreate(texte, UriKind.Absolute, out var lue) || lue.Host.Length == 0 || lue.Port == 0
            // « http//192.168.1.10 » (deux-points oublié) ne doit pas devenir un PSIM nommé « http ».
            || lue.Host is "http" or "https")
        {
            erreur = "Cette adresse n'est pas valide. Exemple : https://192.168.1.10:3033";
            return false;
        }

        if (lue.Scheme != Uri.UriSchemeHttps && lue.Scheme != Uri.UriSchemeHttp)
        {
            erreur = "Seules les adresses https sont acceptées.";
            return false;
        }

        if (lue.UserInfo.Length > 0)
        {
            erreur = "L'adresse ne doit pas contenir de nom d'utilisateur ni de mot de passe.";
            return false;
        }

        if (!AdresseSure(lue))
        {
            erreur = "Une adresse en http n'est pas sécurisée : la clé circulerait en clair. Utilisez une adresse en https.";
            return false;
        }

        adresse = new Uri(lue.GetLeftPart(UriPartial.Authority));
        erreur = "";
        return true;
    }

    /// <summary>Https partout ; http uniquement vers ce PC.</summary>
    internal static bool AdresseSure(Uri adresse)
    {
        if (!adresse.IsAbsoluteUri) return false;
        if (adresse.Scheme == Uri.UriSchemeHttps) return true;
        return adresse.Scheme == Uri.UriSchemeHttp && adresse.Host is "localhost" or "127.0.0.1" or "[::1]";
    }

    /// <summary>Une clé d'appareil part dans un en-tête HTTP : caractères ASCII visibles seulement.</summary>
    internal static bool CleValide([NotNullWhen(true)] string? cle) =>
        cle is { Length: > 0 and <= 200 } && cle.All(c => c is > ' ' and < '\u007f');

    /// <summary>
    /// Relais utilisable : https (ou ce PC), sans identifiants, requête ni fragment ; le site ne contient pas de saut de
    /// ligne (séparateur de la signature) et le jeton tient dans un en-tête.
    /// </summary>
    internal static bool RelaisValide(RelayInfo relais) =>
        Uri.TryCreate(relais.Url, UriKind.Absolute, out var url)
        && AdresseSure(url)
        && url.Host.Length > 0 && url.UserInfo.Length == 0 && url.Query.Length == 0 && url.Fragment.Length == 0
        && relais.SiteId is { Length: > 0 and <= 200 } && !relais.SiteId.Any(char.IsControl)
        && relais.Token is { Length: > 0 and <= 1000 } && relais.Token.All(c => c is > ' ' and < '\u007f');

    public static string NormaliserCode(string saisie) => new string((saisie ?? "")
        .Where(c => !char.IsWhiteSpace(c) && char.GetUnicodeCategory(c) is not (UnicodeCategory.DashPunctuation or UnicodeCategory.Format))
        .ToArray()).ToUpperInvariant();

    public static bool CodeValide(string code)
    {
        var normalise = NormaliserCode(code);
        return normalise.Length == LongueurCode && normalise.All(char.IsAsciiLetterOrDigit);
    }

    /// <summary>
    /// Lit <c>psimalerte://pair?url=…&amp;code=…</c>. L'adresse est rendue telle quelle : la passer ensuite à
    /// <see cref="TryNormaliserAdresse"/> (qui explique un refus).
    /// </summary>
    public static bool TryLireLienAppairage(string saisie, out string adresse, out string code)
    {
        adresse = "";
        code = "";
        var texte = (saisie ?? "").Trim();
        if (texte.Length is 0 or > LongueurLienMax) return false;
        if (!Uri.TryCreate(texte, UriKind.Absolute, out var lien)) return false;
        if (!string.Equals(lien.Scheme, "psimalerte", StringComparison.OrdinalIgnoreCase)
            || !string.Equals(lien.Host, "pair", StringComparison.OrdinalIgnoreCase)
            || lien.AbsolutePath is not ("" or "/"))
        {
            return false;
        }

        string? url = null;
        string? lu = null;
        foreach (var morceau in lien.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var egal = morceau.IndexOf('=');
            if (egal < 0) continue;
            var nom = morceau[..egal];
            var valeur = Uri.UnescapeDataString(morceau[(egal + 1)..]);
            // Un paramètre en double est un lien fabriqué : on ne choisit pas à la place de l'utilisateur.
            if (nom == "url")
            {
                if (url is not null) return false;
                url = valeur;
            }
            else if (nom == "code")
            {
                if (lu is not null) return false;
                lu = valeur;
            }
        }

        if (string.IsNullOrWhiteSpace(url) || url.Any(char.IsControl) || lu is null || !CodeValide(lu)) return false;
        adresse = url.Trim();
        code = NormaliserCode(lu);
        return true;
    }
}
