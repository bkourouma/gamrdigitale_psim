using System.Globalization;
using System.Text.Json;

namespace PsimAlerte.Core;

/// <summary>
/// Lecture des réponses du PSIM. Les types exacts ne sont pas garantis (nombre ou chaîne, null) et les champs inconnus
/// sont ignorés. En revanche une alarme qu'on ne sait pas identifier rend toute la réponse illisible
/// (<see cref="FormatException"/>) : mieux vaut signaler un PSIM illisible qu'avaler une alarme en silence.
/// </summary>
public static class PsimJson
{
    private const int LongueurErreurMax = 300;

    public static AlarmSnapshot ParseSnapshot(string json) => Lire(json, racine =>
    {
        if (!racine.TryGetProperty("alarms", out var liste) || liste.ValueKind != JsonValueKind.Array)
        {
            throw new FormatException("Réponse illisible du PSIM : la liste des alarmes est absente.");
        }

        var alarmes = new List<Alarm>();
        foreach (var element in liste.EnumerateArray())
        {
            alarmes.Add(LireAlarme(element));
        }

        return new AlarmSnapshot(Entier(racine, "serverTime") ?? 0, alarmes, LireEssai(racine));
    });

    public static PairResult ParsePair(string json) => Lire(json, racine =>
    {
        if (!racine.TryGetProperty("deviceKey", out var cle) || cle.ValueKind != JsonValueKind.String
            || !Appairage.CleValide(cle.GetString()))
        {
            throw new FormatException("Réponse illisible du PSIM : la clé d'appareil est absente ou mal formée.");
        }

        return new PairResult(cle.GetString()!, Identifiant(racine, "deviceId"), Texte(racine, "label"), Texte(racine, "siteName"));
    });

    public static DeviceInfo ParseMe(string json) => Lire(json, racine => new DeviceInfo(
        Identifiant(racine, "deviceId"),
        Texte(racine, "label"),
        (int)Math.Clamp(Entier(racine, "level") ?? 0, int.MinValue, int.MaxValue),
        Texte(racine, "siteName"),
        LireRelais(racine)));

    /// <summary>Le champ <c>error</c> d'une réponse d'erreur, nettoyé et borné, ou null. Ne lève jamais.</summary>
    public static string? ParseError(string json)
    {
        try
        {
            return Lire(json, racine =>
            {
                if (!racine.TryGetProperty("error", out var erreur) || erreur.ValueKind != JsonValueKind.String) return null;
                var texte = new string(erreur.GetString()!.Select(c => char.IsControl(c) ? ' ' : c).ToArray()).Trim();
                if (texte.Length > LongueurErreurMax) texte = texte[..LongueurErreurMax] + "…";
                return texte.Length == 0 ? null : texte;
            });
        }
        catch (FormatException)
        {
            return null;
        }
    }

    private static T Lire<T>(string json, Func<JsonElement, T> lire)
    {
        if (json is null) throw new FormatException("Réponse vide du PSIM.");
        try
        {
            using var document = JsonDocument.Parse(json.TrimStart('\uFEFF'));
            if (document.RootElement.ValueKind != JsonValueKind.Object)
            {
                throw new FormatException("Réponse illisible du PSIM.");
            }

            return lire(document.RootElement);
        }
        // InvalidOperationException : séquence « \uD800 » orpheline dans un champ indispensable.
        catch (Exception e) when (e is JsonException or InvalidOperationException or ArgumentException)
        {
            throw new FormatException("Réponse illisible du PSIM.", e);
        }
    }

    /// <summary>Un relais incomplet ou non sûr vaut « pas de relais » : le reste de la réponse reste utilisable.</summary>
    private static RelayInfo? LireRelais(JsonElement racine)
    {
        if (!racine.TryGetProperty("relay", out var relais) || relais.ValueKind != JsonValueKind.Object) return null;
        var lu = new RelayInfo(Texte(relais, "url").Trim(), Texte(relais, "siteId"), Texte(relais, "token"));
        return Appairage.RelaisValide(lu) ? lu : null;
    }

    private static Alarm LireAlarme(JsonElement alarme)
    {
        if (alarme.ValueKind != JsonValueKind.Object)
        {
            throw new FormatException("Réponse illisible du PSIM : une alarme n'est pas un objet.");
        }

        var id = Identifiant(alarme, "id");
        var statut = Texte(alarme, "status");
        bool? sonne = alarme.TryGetProperty("ring", out var ring) && ring.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? ring.GetBoolean()
            : null;
        if (statut.Length == 0) statut = sonne == false ? "acknowledged" : "open";

        // En cas de doute, on penche du côté bruyant : « ring » absent et statut inconnu => l'alarme sonne.
        return new Alarm(
            id,
            string.Equals(Texte(alarme, "severity"), "warning", StringComparison.OrdinalIgnoreCase) ? "warning" : "critical",
            Texte(alarme, "title"),
            Texte(alarme, "zone"),
            Texte(alarme, "floor"),
            Texte(alarme, "category"),
            Entier(alarme, "openedAt") ?? 0,
            statut,
            Entier(alarme, "ackedAt"),
            alarme.TryGetProperty("ackedBy", out var par) && par.ValueKind != JsonValueKind.Null ? Texte(alarme, "ackedBy") : null,
            sonne ?? statut != "acknowledged");
    }

    /// <summary>Un essai mal formé est ignoré : il ne doit jamais faire rejeter les vraies alarmes.</summary>
    private static TestSignal? LireEssai(JsonElement racine)
    {
        if (!racine.TryGetProperty("test", out var essai) || essai.ValueKind != JsonValueKind.Object) return null;
        var id = Texte(essai, "id");
        return id.Length == 0 ? null : new TestSignal(id, Entier(essai, "sentAt") ?? 0);
    }

    private static string Identifiant(JsonElement objet, string nom)
    {
        if (objet.TryGetProperty(nom, out var valeur))
        {
            // GetString lève sur une chaîne mal formée : c'est voulu, un identifiant approximatif ne sert à rien.
            if (valeur.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(valeur.GetString())) return valeur.GetString()!;
            if (valeur.ValueKind == JsonValueKind.Number) return valeur.GetRawText();
        }

        throw new FormatException($"Réponse illisible du PSIM : identifiant « {nom} » absent.");
    }

    /// <summary>Champ affiché : chaîne ou nombre, sinon chaîne vide.</summary>
    private static string Texte(JsonElement objet, string nom)
    {
        if (!objet.TryGetProperty(nom, out var valeur)) return "";
        if (valeur.ValueKind == JsonValueKind.Number) return valeur.GetRawText();
        if (valeur.ValueKind != JsonValueKind.String) return "";
        try
        {
            return valeur.GetString()!;
        }
        catch (InvalidOperationException)
        {
            // Nom coupé au milieu d'un caractère : un libellé abîmé ne doit pas rendre les alarmes illisibles.
            return "\uFFFD";
        }
    }

    private static long? Entier(JsonElement objet, string nom)
    {
        if (!objet.TryGetProperty(nom, out var valeur)) return null;
        if (valeur.ValueKind == JsonValueKind.Number)
        {
            if (valeur.TryGetInt64(out var entier)) return entier;
            return valeur.TryGetDouble(out var reel) && reel is > -9e18 and < 9e18 ? (long)reel : null;
        }

        return valeur.ValueKind == JsonValueKind.String
            && long.TryParse(Texte(objet, nom), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var lu)
            ? lu
            : null;
    }
}
