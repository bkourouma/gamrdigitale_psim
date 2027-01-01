using System.Net.Http.Headers;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Text;
using System.Text.Json;

namespace PsimAlerte.Core;

public enum PsimErrorKind { Injoignable, Certificat, NonAutorise, TropDEssais, Refuse, Serveur, ReponseIllisible }

/// <summary>Échec d'un échange avec le PSIM. Le message est affichable et ne contient jamais la clé d'appareil.</summary>
public sealed class PsimException : Exception
{
    public PsimException(PsimErrorKind kind, string message, int? statusCode = null, Exception? inner = null)
        : base(message, inner)
    {
        Kind = kind;
        StatusCode = statusCode;
    }

    public PsimErrorKind Kind { get; }

    public int? StatusCode { get; }
}

public enum AckResult { Acquitte, DejaAcquitte, Introuvable, Refuse }

public interface IPsimApi
{
    Task<AlarmSnapshot> GetAlarmsAsync(CancellationToken ct = default);

    /// <param name="ts">Heure du clic « J'ai vu », à l'horloge du PSIM : il refuse (409) un clic antérieur à une relance.</param>
    Task<AckResult> AckAsync(string alarmId, long ts, CancellationToken ct = default);

    Task<DeviceInfo> GetMeAsync(CancellationToken ct = default);
}

/// <summary>
/// Client HTTP du PSIM. La validation du certificat est laissée au magasin de Windows : ne jamais ajouter de rappel de
/// validation ici. Aucune redirection n'est suivie (la clé ne doit aller qu'à l'adresse appairée).
/// </summary>
public sealed class PsimClient : IPsimApi, IDisposable
{
    private const int TailleMax = 2 * 1024 * 1024;

    private readonly HttpClient _http;
    private readonly Uri _adresse;
    private readonly string? _cle;

    public PsimClient(Uri adresse, string? deviceKey = null, HttpMessageHandler? handler = null)
    {
        ArgumentNullException.ThrowIfNull(adresse);
        if (!Appairage.AdresseSure(adresse))
        {
            throw new ArgumentException("Adresse refusée : https est obligatoire en dehors de ce PC.", nameof(adresse));
        }

        if (deviceKey is not null && !Appairage.CleValide(deviceKey))
        {
            throw new ArgumentException("La clé d'appareil est mal formée.", nameof(deviceKey));
        }

        _adresse = new Uri(adresse.GetLeftPart(UriPartial.Authority));
        _cle = deviceKey;
        // Le délai est géré requête par requête (il couvre aussi la lecture du corps).
        _http = new HttpClient(handler ?? CreerHandler(), disposeHandler: handler is null) { Timeout = Timeout.InfiniteTimeSpan };
    }

    /// <summary>Délai maximal d'un échange ; réduit par les tests.</summary>
    internal TimeSpan Delai { get; init; } = TimeSpan.FromSeconds(8);

    internal static SocketsHttpHandler CreerHandler() => new()
    {
        AllowAutoRedirect = false,
        UseCookies = false,
        // Reconnexion régulière : un changement d'adresse IP du PSIM finit par être pris en compte.
        PooledConnectionLifetime = TimeSpan.FromMinutes(2),
    };

    public async Task<PairResult> PairAsync(string code, CancellationToken ct = default)
    {
        var corps = JsonSerializer.Serialize(new { code = Appairage.NormaliserCode(code), platform = "windows" });
        var (statut, texte) = await EnvoyerAsync(HttpMethod.Post, "/api/alert/pair", corps, avecCle: false, ct).ConfigureAwait(false);
        return Interpreter(statut, texte, PsimJson.ParsePair);
    }

    public async Task<DeviceInfo> GetMeAsync(CancellationToken ct = default)
    {
        var (statut, texte) = await EnvoyerAsync(HttpMethod.Get, "/api/alert/me", null, avecCle: true, ct).ConfigureAwait(false);
        return Interpreter(statut, texte, PsimJson.ParseMe);
    }

    public async Task<AlarmSnapshot> GetAlarmsAsync(CancellationToken ct = default)
    {
        var (statut, texte) = await EnvoyerAsync(HttpMethod.Get, "/api/alert/alarms", null, avecCle: true, ct).ConfigureAwait(false);
        return Interpreter(statut, texte, PsimJson.ParseSnapshot);
    }

    public async Task<AckResult> AckAsync(string alarmId, long ts, CancellationToken ct = default)
    {
        // « . » et « .. » changeraient le chemin demandé, même échappés.
        if (string.IsNullOrEmpty(alarmId) || alarmId is "." or "..") return AckResult.Introuvable;

        var chemin = $"/api/alert/alarms/{Uri.EscapeDataString(alarmId)}/ack";
        var (statut, texte) = await EnvoyerAsync(HttpMethod.Post, chemin, JsonSerializer.Serialize(new { ts }), avecCle: true, ct).ConfigureAwait(false);
        return statut switch
        {
            >= 200 and < 300 => AckResult.Acquitte,
            409 => AckResult.DejaAcquitte,
            404 => AckResult.Introuvable,
            401 or 408 or 429 => throw ErreurHttp(statut, texte),
            >= 400 and < 500 => AckResult.Refuse,
            _ => throw ErreurHttp(statut, texte),
        };
    }

    public void Dispose() => _http.Dispose();

    private T Interpreter<T>(int statut, string? texte, Func<string, T> lire)
    {
        if (statut is < 200 or >= 300) throw ErreurHttp(statut, texte);
        if (texte is null)
        {
            throw new PsimException(PsimErrorKind.ReponseIllisible, "La réponse du PSIM est trop volumineuse.", statut);
        }

        try
        {
            return lire(texte);
        }
        catch (FormatException e)
        {
            throw new PsimException(PsimErrorKind.ReponseIllisible, e.Message, statut, e);
        }
    }

    /// <summary>Envoie une requête et rend le statut et le corps (null si le corps dépasse la taille admise).</summary>
    private async Task<(int Statut, string? Texte)> EnvoyerAsync(
        HttpMethod methode, string chemin, string? corps, bool avecCle, CancellationToken ct)
    {
        using var delai = CancellationTokenSource.CreateLinkedTokenSource(ct);
        delai.CancelAfter(Delai);
        try
        {
            using var requete = new HttpRequestMessage(methode, new Uri(_adresse, chemin));
            if (avecCle && _cle is not null) requete.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _cle);
            if (corps is not null) requete.Content = new StringContent(corps, Encoding.UTF8, "application/json");

            using var reponse = await _http
                .SendAsync(requete, HttpCompletionOption.ResponseHeadersRead, delai.Token)
                .ConfigureAwait(false);
            var texte = await LireBorneAsync(reponse.Content, delai.Token).ConfigureAwait(false);
            return ((int)reponse.StatusCode, texte);
        }
        catch (Exception) when (ct.IsCancellationRequested)
        {
            throw new OperationCanceledException(ct);
        }
        catch (Exception e) when (e is HttpRequestException or IOException or SocketException or OperationCanceledException)
        {
            throw EstErreurTls(e)
                ? new PsimException(PsimErrorKind.Certificat,
                    "La connexion sécurisée a échoué : le certificat du PSIM n'est pas reconnu par ce PC.", null, e)
                : new PsimException(PsimErrorKind.Injoignable,
                    e is OperationCanceledException ? "Le PSIM ne répond pas (délai dépassé)." : "Le PSIM est injoignable.", null, e);
        }
    }

    private static async Task<string?> LireBorneAsync(HttpContent contenu, CancellationToken ct)
    {
        if (contenu.Headers.ContentLength > TailleMax) return null;

        using var flux = await contenu.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var tampon = new MemoryStream();
        var bloc = new byte[16 * 1024];
        int lus;
        while ((lus = await flux.ReadAsync(bloc, ct).ConfigureAwait(false)) > 0)
        {
            if (tampon.Length + lus > TailleMax) return null;
            tampon.Write(bloc, 0, lus);
        }

        return Encoding.UTF8.GetString(tampon.GetBuffer(), 0, (int)tampon.Length);
    }

    private static bool EstErreurTls(Exception? erreur)
    {
        for (; erreur is not null; erreur = erreur.InnerException)
        {
            if (erreur is AuthenticationException) return true;
        }

        return false;
    }

    private PsimException ErreurHttp(int statut, string? texte)
    {
        var (genre, phrase) = statut switch
        {
            401 => (PsimErrorKind.NonAutorise, "Cet appareil n'est plus autorisé par le PSIM."),
            408 => (PsimErrorKind.Injoignable, "Le PSIM ne répond pas (délai dépassé)."),
            429 => (PsimErrorKind.TropDEssais, "Trop d'essais. Patientez une minute puis recommencez."),
            >= 400 and < 500 => (PsimErrorKind.Refuse, "Le PSIM a refusé la demande."),
            >= 500 => (PsimErrorKind.Serveur, "Le PSIM a rencontré une erreur."),
            _ => (PsimErrorKind.ReponseIllisible, "Réponse inattendue : vérifiez l'adresse du PSIM."),
        };

        var message = (texte is null ? null : PsimJson.ParseError(texte)) ?? phrase;
        if (_cle is not null) message = message.Replace(_cle, "***", StringComparison.Ordinal);
        return new PsimException(genre, message, statut);
    }
}
