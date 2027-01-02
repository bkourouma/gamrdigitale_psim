using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace PsimAlerte.Core;

/// <summary>
/// Relais Internet pour acquitter hors du site, tel que le PSIM l'annonce. Le jeton est un secret : il n'apparaît pas dans
/// <see cref="ToString"/>.
/// </summary>
public sealed record RelayInfo(string Url, string SiteId, string Token)
{
    public override string ToString() => $"RelayInfo {{ Url = {Url}, SiteId = {SiteId} }}";
}

/// <summary>Ce qu'il faut à la session pour signer un acquittement. La clé n'apparaît pas dans <see cref="ToString"/>.</summary>
public sealed record RelaisConfig(string DeviceKey, string DeviceId, RelayInfo? Relay)
{
    public override string ToString() => $"RelaisConfig {{ DeviceId = {DeviceId}, Relay = {Relay} }}";
}

/// <summary>
/// Signature d'un acquittement relayé. Le PSIM ne connaît que l'empreinte de la clé d'appareil : c'est elle, écrite en
/// hexadécimal minuscule, qui sert de clé HMAC. La clé d'appareil ne quitte donc jamais le PC.
/// </summary>
public static class RelaisSignature
{
    public static string Signer(string deviceKey, string siteId, string deviceId, string incidentId, long ts)
    {
        ArgumentNullException.ThrowIfNull(deviceKey);
        var cle = Encoding.ASCII.GetBytes(Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(deviceKey))).ToLowerInvariant());
        var message = string.Create(
            CultureInfo.InvariantCulture,
            $"ack\n{siteId}\n{SansZeroDeTete(deviceId)}\n{SansZeroDeTete(incidentId)}\n{ts}");
        return Convert.ToHexString(HMACSHA256.HashData(cle, Encoding.UTF8.GetBytes(message))).ToLowerInvariant();
    }

    private static string SansZeroDeTete(string identifiant)
    {
        if (string.IsNullOrEmpty(identifiant) || !identifiant.All(char.IsAsciiDigit)) return identifiant;
        var court = identifiant.TrimStart('0');
        return court.Length == 0 ? "0" : court;
    }
}

public interface IRelais
{
    /// <summary>Vrai seulement si le relais a pris l'acquittement (202). Ne lève pas pour une erreur réseau ou HTTP.</summary>
    Task<bool> EnvoyerAsync(
        RelayInfo relais, string deviceId, string incidentId, long ts, string sig, CancellationToken ct = default);

    /// <summary>Vrai si le dernier échec venait de la limite de débit (429) : il faut alors attendre plus longtemps.</summary>
    bool LimiteAtteinte => false;
}

/// <summary>
/// Client du relais. Comme <see cref="PsimClient"/> : certificat validé par Windows, aucune redirection, délai court.
/// Aucun en-tête Authorization : la clé d'appareil n'est jamais envoyée au portail.
/// </summary>
public sealed class RelaisClient : IRelais, IDisposable
{
    private readonly HttpClient _http;

    public RelaisClient(HttpMessageHandler? handler = null)
    {
        _http = new HttpClient(handler ?? PsimClient.CreerHandler(), disposeHandler: handler is null)
        {
            Timeout = Timeout.InfiniteTimeSpan,
        };
    }

    public bool LimiteAtteinte { get; private set; }

    /// <summary>Délai maximal d'un envoi ; réduit par les tests.</summary>
    internal TimeSpan Delai { get; init; } = TimeSpan.FromSeconds(8);

    public async Task<bool> EnvoyerAsync(
        RelayInfo relais, string deviceId, string incidentId, long ts, string sig, CancellationToken ct = default)
    {
        LimiteAtteinte = false;
        if (relais is null || !Appairage.RelaisValide(relais)) return false;

        using var delai = CancellationTokenSource.CreateLinkedTokenSource(ct);
        delai.CancelAfter(Delai);
        try
        {
            // Concaténation et non résolution d'URI : un préfixe de chemin (« /portail ») doit être conservé.
            using var requete = new HttpRequestMessage(HttpMethod.Post, new Uri(relais.Url.TrimEnd('/') + "/api/relay/ack"));
            requete.Headers.TryAddWithoutValidation("X-Relay-Token", relais.Token);
            requete.Content = new StringContent(
                Corps(relais.SiteId, deviceId, incidentId, ts, sig), Encoding.UTF8, "application/json");

            using var reponse = await _http
                .SendAsync(requete, HttpCompletionOption.ResponseHeadersRead, delai.Token)
                .ConfigureAwait(false);
            LimiteAtteinte = (int)reponse.StatusCode == 429;
            return (int)reponse.StatusCode == 202;
        }
        catch (Exception) when (ct.IsCancellationRequested)
        {
            throw new OperationCanceledException(ct);
        }
        catch (Exception)
        {
            return false;
        }
    }

    public void Dispose() => _http.Dispose();

    private static string Corps(string siteId, string deviceId, string incidentId, long ts, string sig)
    {
        using var flux = new MemoryStream();
        using (var json = new Utf8JsonWriter(flux))
        {
            json.WriteStartObject();
            json.WriteString("siteId", siteId);
            EcrireIdentifiant(json, "deviceId", deviceId);
            EcrireIdentifiant(json, "incidentId", incidentId);
            json.WriteNumber("ts", ts);
            json.WriteString("sig", sig);
            json.WriteEndObject();
        }

        return Encoding.UTF8.GetString(flux.ToArray());
    }

    /// <summary>Nombre JSON pour un entier écrit normalement (et exact en JavaScript), chaîne sinon.</summary>
    private static void EcrireIdentifiant(Utf8JsonWriter json, string nom, string valeur)
    {
        const long EntierSurMax = 9_007_199_254_740_991;
        if (long.TryParse(valeur, NumberStyles.None, CultureInfo.InvariantCulture, out var nombre)
            && nombre <= EntierSurMax
            && nombre.ToString(CultureInfo.InvariantCulture) == valeur)
        {
            json.WriteNumber(nom, nombre);
        }
        else
        {
            json.WriteString(nom, valeur);
        }
    }
}
