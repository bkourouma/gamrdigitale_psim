namespace PsimAlerte.Core;

/// <summary>Une alarme (incident non clos) telle que le PSIM la décrit. <see cref="Ring"/> : elle demande à sonner.</summary>
public sealed record Alarm(
    string Id,
    string Severity,
    string Title,
    string Zone,
    string Floor,
    string Category,
    long OpenedAt,
    string Status,
    long? AckedAt,
    string? AckedBy,
    bool Ring)
{
    /// <summary>Identifie une occurrence : un identifiant réutilisé avec une autre heure d'ouverture est une autre alarme.</summary>
    public string Key => $"{Id}@{OpenedAt}";
}

/// <summary>Essai de sonnerie demandé depuis le PSIM.</summary>
public sealed record TestSignal(string Id, long SentAt);

/// <summary>Réponse de <c>GET /api/alert/alarms</c>.</summary>
public sealed record AlarmSnapshot(long ServerTime, IReadOnlyList<Alarm> Alarms, TestSignal? Test);

/// <summary>Réponse de l'appairage. La clé est un secret : elle n'apparaît pas dans <see cref="ToString"/>.</summary>
public sealed record PairResult(string DeviceKey, string DeviceId, string Label, string SiteName)
{
    public override string ToString() => $"PairResult {{ DeviceId = {DeviceId}, Label = {Label}, SiteName = {SiteName} }}";
}

/// <summary>Réponse de <c>GET /api/alert/me</c>.</summary>
public sealed record DeviceInfo(string DeviceId, string Label, int Level, string SiteName, RelayInfo? Relay = null);
