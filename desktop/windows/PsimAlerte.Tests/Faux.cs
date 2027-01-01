using System.Net;
using System.Text;
using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal sealed class Horloge
{
    public long Ms { get; set; } = 1_800_000_000_000;

    public long Lire() => Ms;

    public void Avancer(long ms) => Ms += ms;
}

/// <summary>PSIM simulé pour les règles de session : chaque appel est noté, chaque réponse est programmable.</summary>
internal sealed class FauxApi : IPsimApi
{
    public List<string> Appels { get; } = [];

    public Func<Task<AlarmSnapshot>> Lecture { get; set; } = () => Task.FromResult(new AlarmSnapshot(0, [], null));

    public Func<string, Task<AckResult>> Acquittement { get; set; } = _ => Task.FromResult(AckResult.Acquitte);

    public int LecturesMe { get; private set; }

    public Func<Task<DeviceInfo>> Moi { get; set; } = () => Task.FromResult(new DeviceInfo("7", "PC", 1, "Site"));

    public Task<DeviceInfo> GetMeAsync(CancellationToken ct = default)
    {
        LecturesMe++;
        return Moi();
    }

    public Task<AlarmSnapshot> GetAlarmsAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Appels.Add("lire");
        return Lecture();
    }

    /// <summary>Heure de clic reçue avec chaque acquittement.</summary>
    public List<long> Horodatages { get; } = [];

    public Task<AckResult> AckAsync(string alarmId, long ts, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Horodatages.Add(ts);
        Appels.Add("ack " + alarmId);
        return Acquittement(alarmId);
    }

    public void Rend(params Alarm[] alarmes) => RendAvecEssai(null, alarmes);

    public void RendAvecEssai(TestSignal? essai, params Alarm[] alarmes)
    {
        var instantane = new AlarmSnapshot(0, alarmes, essai);
        Lecture = () => Task.FromResult(instantane);
    }

    public void Tombe(PsimErrorKind genre = PsimErrorKind.Injoignable) =>
        Lecture = () => Task.FromException<AlarmSnapshot>(Erreur(genre));

    public void AcquitteEn(AckResult resultat) => Acquittement = _ => Task.FromResult(resultat);

    public void AcquitteEchoue(PsimErrorKind genre) => Acquittement = _ => Task.FromException<AckResult>(Erreur(genre));

    public static PsimException Erreur(PsimErrorKind genre) => new(genre, "panne " + genre);
}

internal sealed class MemoireStore : IAckStore
{
    public List<PendingAck> Contenu { get; private set; } = [];

    public int Ecritures { get; private set; }

    public IReadOnlyList<PendingAck> Load() => Contenu.ToArray();

    public void Save(IReadOnlyList<PendingAck> acks)
    {
        Ecritures++;
        Contenu = [.. acks];
    }
}

internal sealed class StoreEnPanne : IAckStore
{
    public IReadOnlyList<PendingAck> Load() => throw new IOException("disque");

    public void Save(IReadOnlyList<PendingAck> acks) => throw new IOException("disque");
}

internal sealed record Requete(string Methode, string Chemin, string? Autorisation, string? Corps);

internal sealed class FauxHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> repondre)
    : HttpMessageHandler
{
    public List<Requete> Requetes { get; } = [];

    public static FauxHandler Rend(int statut, string corps = "{}") => new((_, _) => Task.FromResult(Reponse(statut, corps)));

    public static FauxHandler Echoue(Exception erreur) => new((_, _) => Task.FromException<HttpResponseMessage>(erreur));

    public static HttpResponseMessage Reponse(int statut, string corps) => new((HttpStatusCode)statut)
    {
        Content = new StringContent(corps, Encoding.UTF8, "application/json"),
    };

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        Requetes.Add(new Requete(
            request.Method.Method,
            request.RequestUri!.AbsolutePath,
            request.Headers.Authorization?.ToString(),
            request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken)));
        return await repondre(request, cancellationToken);
    }
}

/// <summary>Flux sans longueur annoncée, ou qui casse en cours de lecture.</summary>
internal sealed class FluxSimule(int octets, bool casse) : Stream
{
    private int _restants = octets;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }

    public override int Read(byte[] buffer, int offset, int count)
    {
        if (_restants == 0)
        {
            if (casse) throw new IOException("connexion coupée");
            return 0;
        }

        var lus = Math.Min(count, _restants);
        buffer.AsSpan(offset, lus).Fill((byte)' ');
        _restants -= lus;
        return lus;
    }

    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}

internal sealed class FauxProtecteur : ISecretProtector
{
    public bool Refuse { get; set; }

    public byte[] Proteger(byte[] clair) => clair.Select(o => (byte)(o ^ 0x5A)).ToArray();

    public byte[] Deproteger(byte[] chiffre) => Refuse
        ? throw new System.Security.Cryptography.CryptographicException("autre compte Windows")
        : Proteger(chiffre);
}
