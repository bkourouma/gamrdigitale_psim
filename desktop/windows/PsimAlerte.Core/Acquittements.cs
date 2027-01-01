using System.Text.Json;

namespace PsimAlerte.Core;

/// <summary>
/// Un « J'ai vu » pas encore confirmé par le PSIM. <see cref="RelaisTs"/> : heure du clic à l'horloge du PSIM, envoyée
/// au PSIM comme au relais. <see cref="EnvoyeParInternet"/> : le relais l'a pris, il ne reste qu'à le confirmer au
/// PSIM. <see cref="PremiereErreurMs"/> : début des deux
/// minutes de silence compté (horloge du PC) : première réponse d'erreur, ou première lecture réussie alors que l'envoi
/// n'a pas abouti ; 0 tant que le PSIM est hors d'atteinte.
/// </summary>
public sealed record PendingAck(
    string AlarmId, long OpenedAt, long QueuedAtMs, long RelaisTs = 0, bool EnvoyeParInternet = false,
    long PremiereErreurMs = 0)
{
    public string Key => $"{AlarmId}@{OpenedAt}";
}

public interface IAckStore
{
    IReadOnlyList<PendingAck> Load();

    void Save(IReadOnlyList<PendingAck> acks);
}

/// <summary>
/// File des acquittements sur disque, pour survivre à un redémarrage. Un fichier illisible vaut une file vide (les
/// alarmes resonneront : c'est le bon côté de l'erreur) et un disque en panne ne doit jamais arrêter la surveillance.
/// </summary>
public sealed class FileAckStore : IAckStore
{
    private const int TailleMax = 1024 * 1024;

    private readonly string _chemin;

    public FileAckStore(string chemin)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(chemin);
        _chemin = chemin;
    }

    public IReadOnlyList<PendingAck> Load()
    {
        try
        {
            var contenu = FichierAtomique.Lire(_chemin, TailleMax);
            if (contenu is null) return [];
            var lus = JsonSerializer.Deserialize<List<PendingAck?>>(contenu);
            return lus?.Where(a => !string.IsNullOrEmpty(a?.AlarmId)).Select(a => a!).ToList() ?? [];
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or NotSupportedException
                                      or ArgumentException or InvalidOperationException)
        {
            return [];
        }
    }

    public void Save(IReadOnlyList<PendingAck> acks)
    {
        try
        {
            FichierAtomique.Ecrire(_chemin, JsonSerializer.SerializeToUtf8Bytes(acks));
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or NotSupportedException or ArgumentException)
        {
            // La file reste en mémoire ; elle sera réécrite au prochain changement.
        }
    }
}
