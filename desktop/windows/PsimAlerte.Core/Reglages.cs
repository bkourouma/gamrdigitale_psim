using System.Text;
using System.Text.Json;

namespace PsimAlerte.Core;

/// <summary>Chiffrement des secrets au repos, fourni par l'application (DPAPI sous Windows).</summary>
public interface ISecretProtector
{
    byte[] Proteger(byte[] clair);

    byte[] Deproteger(byte[] chiffre);
}

/// <summary>Réglages issus de l'appairage. La clé n'apparaît pas dans <see cref="ToString"/> (journaux).</summary>
public sealed record Reglages(
    Uri Adresse, string DeviceKey, string DeviceId, string Label, string SiteName, RelayInfo? Relay = null)
{
    public override string ToString() =>
        $"Reglages {{ Adresse = {Adresse}, DeviceId = {DeviceId}, Label = {Label}, SiteName = {SiteName}, Relay = {Relay} }}";
}

/// <summary>
/// <c>reglages.json</c> : la clé d'appareil et le jeton du relais y sont toujours chiffrés. Fichier absent, abîmé ou indéchiffrable (autre
/// compte Windows) => null, l'application redemande l'appairage.
/// </summary>
public sealed class ReglagesStore
{
    private const int TailleMax = 256 * 1024;

    private static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        WriteIndented = true,
    };

    private readonly string _chemin;
    private readonly ISecretProtector _protecteur;

    public ReglagesStore(string dossier, ISecretProtector protecteur)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(dossier);
        ArgumentNullException.ThrowIfNull(protecteur);
        _chemin = Path.Combine(dossier, "reglages.json");
        _protecteur = protecteur;
    }

    public Reglages? Charger()
    {
        try
        {
            var contenu = FichierAtomique.Lire(_chemin, TailleMax);
            if (contenu is null) return null;
            var lu = JsonSerializer.Deserialize<Fichier>(contenu, Options);
            if (lu?.Adresse is null || lu.Cle is null || string.IsNullOrEmpty(lu.DeviceId)) return null;
            if (!Appairage.TryNormaliserAdresse(lu.Adresse, out var adresse, out _)) return null;
            var cle = Dechiffrer(lu.Cle);
            return Appairage.CleValide(cle)
                ? new Reglages(adresse, cle, lu.DeviceId, lu.Label ?? "", lu.SiteName ?? "", ChargerRelais(lu.Relay))
                : null;
        }
        // Le protecteur peut lever n'importe quoi (CryptographicException…) : tout vaut « pas de réglages ».
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>Lève si l'écriture échoue : l'utilisateur doit savoir que l'appairage n'est pas conservé.</summary>
    public void Enregistrer(Reglages r)
    {
        ArgumentNullException.ThrowIfNull(r);
        var relais = r.Relay is { } info ? new RelaisFichier(info.Url, info.SiteId, Chiffrer(info.Token)) : null;
        var fichier = new Fichier(r.Adresse.AbsoluteUri, Chiffrer(r.DeviceKey), r.DeviceId, r.Label, r.SiteName, relais);
        FichierAtomique.Ecrire(_chemin, JsonSerializer.SerializeToUtf8Bytes(fichier, Options));
    }

    public void Effacer()
    {
        if (File.Exists(_chemin)) File.Delete(_chemin);
    }

    private string Chiffrer(string secret) => Convert.ToBase64String(_protecteur.Proteger(Encoding.UTF8.GetBytes(secret)));

    private string Dechiffrer(string chiffre) =>
        Encoding.UTF8.GetString(_protecteur.Deproteger(Convert.FromBase64String(chiffre)));

    /// <summary>Un relais abîmé est oublié sans perdre l'appairage : le PSIM le redonnera.</summary>
    private RelayInfo? ChargerRelais(RelaisFichier? lu)
    {
        if (lu?.Url is null || lu.SiteId is null || lu.Token is null) return null;
        try
        {
            var relais = new RelayInfo(lu.Url, lu.SiteId, Dechiffrer(lu.Token));
            return Appairage.RelaisValide(relais) ? relais : null;
        }
        catch (Exception)
        {
            return null;
        }
    }

    private sealed record Fichier(
        string? Adresse, string? Cle, string? DeviceId, string? Label, string? SiteName, RelaisFichier? Relay);

    private sealed record RelaisFichier(string? Url, string? SiteId, string? Token);
}
