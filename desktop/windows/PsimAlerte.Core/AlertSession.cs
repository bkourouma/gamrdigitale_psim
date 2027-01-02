namespace PsimAlerte.Core;

public enum ConnectionState { Demarrage, Connecte, Injoignable, CertificatRefuse, NonAutorise }

/// <summary>Par où le dernier « J'ai vu » est parti.</summary>
public enum CheminConfirmation { Psim, Internet }

public sealed record AlarmItem(Alarm Alarm, bool Sonne, bool AcquittementEnAttente, bool EnvoyeParInternet);

/// <summary>Tout ce que l'interface a besoin d'afficher et de faire sonner, à un instant donné.</summary>
public sealed record SessionView(
    ConnectionState Connexion,
    string? DetailConnexion,
    bool AlerteInjoignable,
    TimeSpan? InjoignableDepuis,
    IReadOnlyList<AlarmItem> Alarmes,
    TestSignal? EssaiEnCours,
    bool DoitSonner,
    bool NouvelleAlerte,
    int AcquittementsEnAttente,
    CheminConfirmation? DerniereConfirmation);

/// <summary>
/// Les règles de décision de l'alerte : ce qui sonne, ce qui est tu, ce qui reste à envoyer au PSIM.
///
/// Non réentrante et sans verrou : tous les appels viennent du fil de l'interface. <see cref="JaiVu"/> peut en revanche
/// être appelé pendant que <see cref="TickAsync"/> attend le réseau ; on itère donc sur des copies et on retire par clé.
/// Ne pas ajouter de <c>ConfigureAwait(false)</c> : la suite doit revenir sur le fil appelant.
/// </summary>
public sealed class AlertSession
{
    private static readonly TimeSpan SeuilInjoignable = TimeSpan.FromSeconds(120);

    private const long PeriodeRelaisMs = 10 * 60_000;
    private const long RepriseRelaisIllisibleMs = 60_000;
    private const long AttenteApresEchecMs = 15_000;
    private const long AttenteApresLimiteMs = 60_000;
    private const long BudgetRelaisMs = 5_000;
    private const long AgeMaxRelaisMs = 24 * 3_600_000;
    private const long SilenceApresErreurMs = 120_000;
    private const long RepriseApresRefusMs = 30_000;

    private readonly IPsimApi _api;
    private readonly IAckStore _store;
    private readonly Func<long> _horloge;
    private readonly IRelais? _relais;
    private readonly RelaisConfig? _config;

    private readonly List<PendingAck> _file = [];

    // Acquittements confirmés par le PSIM mais pas encore reflétés par une liste d'alarmes lue ensuite.
    private readonly HashSet<string> _confirmees = new(StringComparer.Ordinal);
    // Refusées « déjà acquittées » (409) : tues seulement jusqu'à la lecture qui suit dans le même tour, réussie ou non.
    private readonly HashSet<string> _suspendues = new(StringComparer.Ordinal);
    private readonly HashSet<string> _essaisVus = new(StringComparer.Ordinal);
    private HashSet<string> _sonnaient = new(StringComparer.Ordinal);

    // Après un échec du relais : pas de nouvel essai avant cette heure (par occurrence, ou pour toutes après un 429).
    private readonly Dictionary<string, long> _pauses = new(StringComparer.Ordinal);
    private long _pauseGenerale;

    private IReadOnlyList<Alarm> _alarmes = [];
    private TestSignal? _essai;
    private ConnectionState _connexion = ConnectionState.Demarrage;
    private string? _detail;
    private long? _debutPanne;
    private long _refuseMs; // dernière lecture refusée (401), tant que Connexion est NonAutorise
    private long _decalageMs; // horloge du PSIM moins horloge du PC
    private RelayInfo? _infoRelais;
    private long? _prochaineLectureRelais;
    private bool _lectureRelaisEnCours;
    private CheminConfirmation? _derniereConfirmation;
    private bool _tickEnCours;
    private SessionView _vue;

    public AlertSession(
        IPsimApi api, IAckStore store, Func<long>? horlogeMs = null, IRelais? relais = null, RelaisConfig? config = null)
    {
        ArgumentNullException.ThrowIfNull(api);
        ArgumentNullException.ThrowIfNull(store);
        _api = api;
        _store = store;
        _horloge = horlogeMs ?? (() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
        _relais = relais;
        _config = config;
        _infoRelais = config?.Relay;

        foreach (var acq in Charger())
        {
            if (!EstEnFile(acq.Key)) _file.Add(acq);
        }

        _vue = Construire();
    }

    /// <summary>
    /// Le PSIM annonce un autre relais qu'avant (null : il l'a retiré). À l'interface de l'enregistrer dans les réglages.
    /// Levé sur le fil de <see cref="TickAsync"/>.
    /// </summary>
    public event Action<RelayInfo?>? RelaisModifie;

    /// <summary>La dernière vue produite, avec la durée de coupure à jour.</summary>
    public SessionView View
    {
        get
        {
            var (alerte, depuis) = Panne();
            return _vue with { AlerteInjoignable = alerte, InjoignableDepuis = depuis };
        }
    }

    /// <summary>
    /// Un tour de surveillance : envoie les acquittements en attente puis lit les alarmes. Les erreurs du PSIM ne sont
    /// pas levées, elles changent <see cref="SessionView.Connexion"/>. Seule l'annulation par l'appelant se propage.
    ///
    /// Un 401 peut n'être qu'une suspension : on continue de sonder, mais le réseau n'est sollicité que toutes les 30 s ;
    /// entre deux essais le tour ne fait que recalculer la vue.
    /// </summary>
    public async Task<SessionView> TickAsync(CancellationToken ct = default)
    {
        // Le tour précédent attend encore le réseau : vue courante, sans redéclencher l'annonce d'une alerte.
        if (_tickEnCours) return View with { NouvelleAlerte = false };

        // Les deux minutes d'un silence compté continuent de courir : la vue est recalculée même sans réseau.
        if (_connexion == ConnectionState.NonAutorise
            && EnPause(_refuseMs + RepriseApresRefusMs, _horloge(), RepriseApresRefusMs))
        {
            ct.ThrowIfCancellationRequested();
            return _vue = Construire();
        }

        _tickEnCours = true;
        try
        {
            // Ce qui devait partir à ce tour : un « J'ai vu » cliqué ensuite n'a pas encore eu sa chance.
            var aEnvoyer = _file.ToArray();
            await EnvoyerAcquittementsAsync(ct);
            // La lecture fait foi sur l'état de la connexion : un 200 l'emporte sur un 401 reçu par un acquittement.
            var lu = await LireAlarmesAsync(ct);
            if (lu) CompterLesEnvoisManques(aEnvoyer);
            // Le 409 peut signifier « relancée depuis votre clic » : sans confirmation lue, l'alarme doit resonner.
            _suspendues.Clear();
            var vue = _vue = Construire();
            // Non attendu : la lecture de /me ne doit jamais retarder la sonnerie d'une alarme.
            if (lu) _ = RafraichirRelaisAsync(ct);
            return vue;
        }
        finally
        {
            _tickEnCours = false;
        }
    }

    /// <summary>Fait taire tout ce que la dernière vue montrait comme sonnant.</summary>
    public SessionView JaiVu()
    {
        var maintenant = _horloge();
        var ajout = false;
        // La dernière vue, et non l'état interne : on n'acquitte jamais une alarme que l'utilisateur n'a pas eue à l'écran.
        foreach (var element in _vue.Alarmes)
        {
            if (!element.Sonne) continue;
            // L'heure envoyée est figée au clic, à l'heure du PSIM : elle doit survivre à un redémarrage.
            var acq = new PendingAck(element.Alarm.Id, element.Alarm.OpenedAt, maintenant, maintenant + _decalageMs);
            var position = _file.FindIndex(a => a.Key == acq.Key);
            if (position < 0)
            {
                _file.Add(acq);
            }
            else
            {
                // Elle resonnait faute de confirmation : le nouveau clic remplace l'ancien, relais compris.
                _file[position] = acq;
                _pauses.Remove(acq.Key);
            }

            ajout = true;
        }

        if (_vue.EssaiEnCours is { } essai) _essaisVus.Add(essai.Id);
        if (ajout) Enregistrer();
        return _vue = Construire();
    }

    private async Task EnvoyerAcquittementsAsync(CancellationToken ct)
    {
        var echoues = new HashSet<string>(StringComparer.Ordinal);
        var horsDAtteinte = false;

        foreach (var cle in _file.Select(a => a.Key).ToArray())
        {
            // La version actuelle : un nouveau « J'ai vu » a pu la remplacer pendant l'envoi des précédentes.
            if (_file.Find(a => a.Key == cle) is not { } acq) continue;
            try
            {
                var resultat = await _api.AckAsync(acq.AlarmId, Horodatage(acq), ct);
                switch (resultat)
                {
                    case AckResult.Acquitte:
                        Retirer(acq.Key);
                        _confirmees.Add(acq.Key);
                        _derniereConfirmation = CheminConfirmation.Psim;
                        break;
                    // Un clic plus récent, fait pendant l'envoi, n'est pas visé par ce refus : il partira au tour suivant.
                    case AckResult.DejaAcquitte when MemeClic(acq):
                        Retirer(acq.Key);
                        _suspendues.Add(acq.Key);
                        _derniereConfirmation = CheminConfirmation.Psim;
                        break;
                    case AckResult.Introuvable or AckResult.Refuse:
                        // L'occurrence n'est pas gardée tue : si le PSIM la dit toujours ouverte, elle resonne.
                        Retirer(acq.Key);
                        break;
                }
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception e)
            {
                // En fin de file, pour qu'un acquittement qui échoue toujours n'affame pas les suivants.
                var position = _file.FindIndex(a => a.Key == acq.Key);
                if (position >= 0)
                {
                    var courant = _file[position];
                    _file.RemoveAt(position);
                    _file.Add(courant);
                }

                var genre = (e as PsimException)?.Kind ?? PsimErrorKind.Injoignable;
                // Le PSIM a répondu sans prendre l'acquittement : compté même si la lecture qui suit échoue.
                if (e is PsimException { StatusCode: not null }
                    || genre is PsimErrorKind.Serveur or PsimErrorKind.TropDEssais or PsimErrorKind.NonAutorise)
                {
                    LancerSilenceCompte(acq.Key);
                }

                // Appareil refusé : ni les suivants ni le relais.
                if (genre == PsimErrorKind.NonAutorise) return;
                if (genre is PsimErrorKind.Serveur or PsimErrorKind.ReponseIllisible) echoues.Add(acq.Key);
                horsDAtteinte = genre is PsimErrorKind.Injoignable or PsimErrorKind.Certificat;
                // PSIM hors d'atteinte ou saturé : inutile d'attendre un délai par acquittement avant la suite.
                if (horsDAtteinte || genre == PsimErrorKind.TropDEssais) break;
            }
        }

        // PSIM hors d'atteinte : toute la file passe par le relais. Sinon seulement ce que le PSIM n'a pas su traiter.
        await EnvoyerParRelaisAsync(
            _file.Where(a => !a.EnvoyeParInternet && (horsDAtteinte || echoues.Contains(a.Key))).ToArray(), ct);
    }

    private async Task EnvoyerParRelaisAsync(IReadOnlyList<PendingAck> acks, CancellationToken ct)
    {
        if (_relais is null || _config is null) return;

        var debut = _horloge();
        foreach (var cle in acks.Select(a => a.Key))
        {
            if (_file.Find(a => a.Key == cle) is not { } acq) continue;
            var maintenant = _horloge();
            // Relais lent : le reste partira au tour suivant, la lecture des alarmes n'attend pas davantage.
            if (_infoRelais is not { } info || maintenant - debut >= BudgetRelaisMs) return;
            if (EnPause(_pauseGenerale, maintenant, AttenteApresLimiteMs)) return;
            if (_pauses.TryGetValue(acq.Key, out var pause) && EnPause(pause, maintenant, AttenteApresEchecMs)) continue;

            var ts = Horodatage(acq);
            // Le portail refuserait : inutile d'user la limite de débit dont les acquittements récents ont besoin.
            if (maintenant + _decalageMs - ts > AgeMaxRelaisMs) continue;

            var accepte = false;
            try
            {
                var signature = RelaisSignature.Signer(_config.DeviceKey, info.SiteId, _config.DeviceId, acq.AlarmId, ts);
                accepte = await _relais.EnvoyerAsync(info, _config.DeviceId, acq.AlarmId, ts, signature, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception)
            {
                // Un relais en panne n'arrête pas la surveillance.
            }

            if (accepte)
            {
                // Reste en file : l'alarme demeure muette et le PSIM sera prévenu directement dès que possible.
                // Un clic plus récent, fait pendant l'envoi, reste à relayer.
                if (!MemeClic(acq)) continue;
                var position = _file.FindIndex(a => a.Key == acq.Key);
                _file[position] = _file[position] with { EnvoyeParInternet = true };
                _pauses.Remove(acq.Key);
                _derniereConfirmation = CheminConfirmation.Internet;
                Enregistrer();
            }
            else if (_relais.LimiteAtteinte)
            {
                _pauseGenerale = _horloge() + AttenteApresLimiteMs;
                return;
            }
            else
            {
                _pauses[acq.Key] = _horloge() + AttenteApresEchecMs;
            }
        }
    }

    /// <summary>L'heure du clic, la même pour le PSIM et le relais (ancienne entrée : heure de mise en file).</summary>
    private static long Horodatage(PendingAck acq) => acq.RelaisTs != 0 ? acq.RelaisTs : acq.QueuedAtMs;

    private bool MemeClic(PendingAck acq) =>
        _file.Any(a => a.Key == acq.Key && a.QueuedAtMs == acq.QueuedAtMs && a.RelaisTs == acq.RelaisTs);

    /// <summary>
    /// Le silence sans limite n'est permis que si le PSIM est hors d'atteinte. La liste vient d'être lue : tout
    /// acquittement qui n'a pas abouti (échec quel qu'en soit le motif, ou pas essayé) d'une alarme qui demande encore à
    /// sonner lance ses deux minutes, qui courent ensuite même si le PSIM redevient injoignable.
    /// </summary>
    private void CompterLesEnvoisManques(IReadOnlyList<PendingAck> aEnvoyer)
    {
        foreach (var acq in aEnvoyer)
        {
            if (MemeClic(acq) && _alarmes.Any(a => a.Key == acq.Key && a.Ring)) LancerSilenceCompte(acq.Key);
        }
    }

    private void LancerSilenceCompte(string cle)
    {
        var position = _file.FindIndex(a => a.Key == cle);
        if (position < 0 || _file[position].PremiereErreurMs != 0) return;
        _file[position] = _file[position] with { PremiereErreurMs = _horloge() };
        Enregistrer();
    }

    /// <summary>Horloge du PC reculée : les deux minutes repartent de maintenant, au lieu d'attendre des heures.</summary>
    private void RecalerSilences(long maintenant)
    {
        var recale = false;
        for (var i = 0; i < _file.Count; i++)
        {
            if (_file[i].PremiereErreurMs <= maintenant) continue;
            _file[i] = _file[i] with { PremiereErreurMs = maintenant };
            recale = true;
        }

        if (recale) Enregistrer();
    }

    /// <summary>Une échéance plus lointaine que la pause elle-même trahit une horloge reculée : elle est caduque.</summary>
    private static bool EnPause(long jusqua, long maintenant, long duree) =>
        maintenant < jusqua && jusqua - maintenant <= duree;

    private async Task<bool> LireAlarmesAsync(CancellationToken ct)
    {
        try
        {
            var instantane = await _api.GetAlarmsAsync(ct);
            _alarmes = instantane.Alarms.ToArray();
            _essai = instantane.Test;
            if (instantane.ServerTime > 0) _decalageMs = instantane.ServerTime - _horloge();
            _connexion = ConnectionState.Connecte;
            _detail = null;
            _debutPanne = null;
            // Cette liste a été demandée après les confirmations : le PSIM fait de nouveau foi.
            _confirmees.Clear();
            PurgerAcquittementsPerimes();
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (PsimException e)
        {
            if (e.Kind == PsimErrorKind.NonAutorise) _refuseMs = _horloge();
            Echec(e.Kind switch
            {
                PsimErrorKind.NonAutorise => ConnectionState.NonAutorise,
                PsimErrorKind.Certificat => ConnectionState.CertificatRefuse,
                _ => ConnectionState.Injoignable,
            }, e.Message);
        }
        catch (Exception)
        {
            // Quoi qu'il arrive, la surveillance continue : une application plantée ne sonne plus.
            Echec(ConnectionState.Injoignable, "Erreur inattendue pendant la lecture des alarmes.");
        }

        return false;
    }

    /// <summary>
    /// Relit le relais annoncé par le PSIM (au premier tour réussi, puis toutes les 10 minutes). Un échec garde la valeur
    /// connue et ne change rien à l'état de la surveillance.
    /// </summary>
    private async Task RafraichirRelaisAsync(CancellationToken ct)
    {
        var maintenant = _horloge();
        if (_lectureRelaisEnCours
            || (_prochaineLectureRelais is { } prochaine && EnPause(prochaine, maintenant, PeriodeRelaisMs)))
        {
            return;
        }

        _lectureRelaisEnCours = true;
        _prochaineLectureRelais = maintenant + PeriodeRelaisMs;
        try
        {
            var appareil = await _api.GetMeAsync(ct);
            if (appareil.Relay != _infoRelais)
            {
                _infoRelais = appareil.Relay;
                _pauses.Clear();
                _pauseGenerale = 0;
                RelaisModifie?.Invoke(_infoRelais);
            }
        }
        catch (Exception)
        {
            // Sans attendre 10 minutes : tant que /me n'a pas répondu, on ne sait peut-être pas relayer.
            _prochaineLectureRelais = _horloge() + RepriseRelaisIllisibleMs;
        }
        finally
        {
            _lectureRelaisEnCours = false;
        }
    }

    /// <summary>
    /// Abandonne un acquittement que la liste lue rend sans objet : le PSIM connaît cette alarme mais l'occurrence vue
    /// ne sonne plus (acquittée, ou relancée mais pas encore à sonner sur cet appareil) ou a été remplacée. L'envoyer plus
    /// tard acquitterait un déclenchement jamais vu.
    /// </summary>
    private void PurgerAcquittementsPerimes()
    {
        var retires = _file.RemoveAll(acq =>
            _alarmes.Any(a => a.Id == acq.AlarmId) && !_alarmes.Any(a => a.Key == acq.Key && a.Ring));
        if (retires > 0) Enregistrer();
    }

    private void Echec(ConnectionState etat, string detail)
    {
        _connexion = etat;
        _detail = detail;
        _debutPanne ??= _horloge();
    }

    private (bool Alerte, TimeSpan? Depuis) Panne()
    {
        if (_debutPanne is not { } debut
            || _connexion is not (ConnectionState.Injoignable or ConnectionState.CertificatRefuse))
        {
            return (false, null);
        }

        var maintenant = _horloge();
        // Horloge du PC reculée : on repart de maintenant plutôt que d'attendre qu'elle rattrape son retard.
        if (maintenant < debut) _debutPanne = debut = maintenant;
        var duree = TimeSpan.FromMilliseconds(maintenant - debut);
        return (duree >= SeuilInjoignable, duree);
    }

    private SessionView Construire()
    {
        var maintenant = _horloge();
        RecalerSilences(maintenant);
        var enAttente = _file.ToDictionary(a => a.Key, StringComparer.Ordinal);
        var elements = _alarmes
            .Select(a =>
            {
                var attente = enAttente.TryGetValue(a.Key, out var acq);
                // Un « J'ai vu » en attente tait l'alarme, mais deux minutes seulement si le PSIM est atteint sans le prendre.
                var tue = acq is not null
                    ? acq.PremiereErreurMs == 0 || maintenant - acq.PremiereErreurMs < SilenceApresErreurMs
                    : _confirmees.Contains(a.Key) || _suspendues.Contains(a.Key);
                return new AlarmItem(a, a.Ring && !tue, attente, acq?.EnvoyeParInternet ?? false);
            })
            .OrderByDescending(e => e.Sonne)
            .ThenByDescending(e => e.Alarm.Severity == "critical")
            .ThenByDescending(e => e.Alarm.OpenedAt)
            .ThenBy(e => e.Alarm.Id, StringComparer.Ordinal)
            .ToArray();
        var essai = _essai is not null && !_essaisVus.Contains(_essai.Id) ? _essai : null;

        var sonnent = elements.Where(e => e.Sonne).Select(e => "alarme:" + e.Alarm.Key).ToHashSet(StringComparer.Ordinal);
        if (essai is not null) sonnent.Add("essai:" + essai.Id);
        var nouvelle = sonnent.Any(cle => !_sonnaient.Contains(cle));
        _sonnaient = sonnent;
        // Une nouvelle alerte : la confirmation précédente ne doit pas passer pour la sienne.
        if (nouvelle) _derniereConfirmation = null;

        var (alerte, depuis) = Panne();
        return new SessionView(
            _connexion, _detail, alerte, depuis, elements, essai, sonnent.Count > 0, nouvelle, _file.Count,
            _derniereConfirmation);
    }

    private bool EstEnFile(string cle) => _file.Any(a => a.Key == cle);

    private void Retirer(string cle)
    {
        _pauses.Remove(cle);
        if (_file.RemoveAll(a => a.Key == cle) > 0) Enregistrer();
    }

    private IReadOnlyList<PendingAck> Charger()
    {
        try
        {
            return _store.Load();
        }
        catch (Exception)
        {
            return [];
        }
    }

    private void Enregistrer()
    {
        try
        {
            _store.Save(_file.ToArray());
        }
        catch (Exception)
        {
            // La file en mémoire reste la référence tant que l'application tourne.
        }
    }
}
