using PsimAlerte.Core;

namespace PsimAlerte;

/// <summary>Icône près de l'horloge, boucle d'interrogation du PSIM et ouverture des fenêtres.</summary>
internal sealed class ContexteZone : ApplicationContext
{
    private const int PeriodeMs = 3000;

    private readonly ReglagesStore _magasin = new(Donnees.Dossier, new ProtecteurDpapi());
    private readonly Sonnerie _sonnerie = new();
    private readonly System.Windows.Forms.Timer _minuterie = new() { Interval = PeriodeMs };
    // Minuterie à part : elle tourne aussi sans session et pendant les boîtes de dialogue.
    private readonly System.Windows.Forms.Timer _entretienSon = new() { Interval = 1000 };
    private readonly Dictionary<Forme, Icon> _icones = new();
    private readonly ContextMenuStrip _menu = new();
    private readonly ToolStripMenuItem _ligneEtat = new() { Enabled = false };
    private readonly ToolStripMenuItem _itemDemarrage = new("Démarrer avec Windows");
    private readonly NotifyIcon _zone = new();

    private Reglages? _reglages;
    private PsimClient? _client;
    private RelaisClient? _relais;
    private AlertSession? _session;
    private CancellationTokenSource? _annulation;
    private bool _interrogation;
    private bool _relancer;

    private AlarmeForm? _alarmes;
    private AppairageForm? _appairage;
    private CertificatForm? _certificat;
    private AvertissementForm? _avertissement;

    private bool _essaiLocal;
    private bool _sonnait;
    private readonly HashSet<string> _alarmesConnues = new(StringComparer.Ordinal);
    private bool _bulleOuvreAlarmes;
    private bool _coupureSignalee;
    private bool _refusSignale;
    private bool _certificatSignale;
    private bool _fini;

    public ContexteZone()
    {
        _menu.Font = Theme.Police(11F);
        _itemDemarrage.Click += (_, _) => ChoisirDemarrage(!_itemDemarrage.Checked);
        _menu.Items.AddRange(new ToolStripItem[]
        {
            _ligneEtat,
            new ToolStripSeparator(),
            new ToolStripMenuItem("Voir les alarmes", null, (_, _) => VoirAlarmes()),
            new ToolStripMenuItem("Tester la sonnerie", null, (_, _) => TesterSonnerie()),
            _itemDemarrage,
            new ToolStripMenuItem("Aide pour le certificat", null, (_, _) => AiderCertificat(_reglages?.Adresse.AbsoluteUri ?? "")),
            new ToolStripMenuItem("Associer à nouveau…", null, (_, _) => AssocierANouveau()),
            new ToolStripSeparator(),
            new ToolStripMenuItem("Quitter", null, (_, _) => Quitter()),
        });
        _menu.Opening += (_, _) => _itemDemarrage.Checked = Demarrage.EstActif();

        _zone.ContextMenuStrip = _menu;
        _zone.DoubleClick += (_, _) => VoirAlarmes();
        _zone.BalloonTipClicked += (_, _) =>
        {
            if (_bulleOuvreAlarmes) VoirAlarmes();
        };
        ActualiserZone(null);
        _zone.Visible = true;

        _minuterie.Tick += async (_, _) => await InterrogerAsync();
        _entretienSon.Tick += (_, _) => _sonnerie.Entretenir();
        _entretienSon.Start();

        // Les fenêtres et le réseau attendent que la boucle de messages tourne.
        var lancement = new System.Windows.Forms.Timer { Interval = 100 };
        lancement.Tick += (_, _) =>
        {
            lancement.Stop();
            lancement.Dispose();
            Lancer();
        };
        lancement.Start();
    }

    private void Lancer()
    {
        try
        {
            _reglages = _magasin.Charger();
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            _reglages = null;
        }

        if (_reglages is null) OuvrirAppairage("");
        else DemarrerSession(_reglages);
    }

    // ---- Session ----

    private void DemarrerSession(Reglages reglages)
    {
        ArreterSession();
        try
        {
            _annulation = new CancellationTokenSource();
            _client = new PsimClient(reglages.Adresse, reglages.DeviceKey);
            _relais = new RelaisClient();
            var session = new AlertSession(_client, new FileAckStore(Donnees.Acquittements), null, _relais,
                new RelaisConfig(reglages.DeviceKey, reglages.DeviceId, reglages.Relay));
            session.RelaisModifie += relais => EnregistrerRelais(session, relais);
            _session = session;
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            ArreterSession();
            Bulle("PSIM Alerte ne peut pas démarrer", "Associez à nouveau cet ordinateur depuis le menu.");
            ActualiserZone(null);
            return;
        }
        ActualiserZone(_session.View);
        _minuterie.Start();
        _ = InterrogerAsync();
    }

    private void ArreterSession()
    {
        _minuterie.Stop();
        _annulation?.Cancel();
        _client?.Dispose();
        _relais?.Dispose();
        _annulation = null;
        _client = null;
        _relais = null;
        _session = null;
        _interrogation = false;
        _relancer = false;
        _sonnait = false;
        _alarmesConnues.Clear();
        _coupureSignalee = false;
        _refusSignale = false;
        _certificatSignale = false;
    }

    /// <summary>Le PSIM a changé (ou retiré) le relais Internet : on le garde pour le prochain démarrage.</summary>
    private void EnregistrerRelais(AlertSession session, RelayInfo? relais)
    {
        // Une session remplacée ne doit pas écraser les réglages de la nouvelle.
        if (!ReferenceEquals(session, _session) || _reglages is null) return;
        _reglages = _reglages with { Relay = relais };
        try
        {
            _magasin.Enregistrer(_reglages);
        }
        catch (Exception e)
        {
            Journal.Noter(e); // la surveillance continue avec le réglage en mémoire
        }
    }

    /// <summary>Un seul échange à la fois. Aucune erreur n'arrête la minuterie.</summary>
    private async Task InterrogerAsync()
    {
        var session = _session;
        var annulation = _annulation;
        if (session is null || annulation is null) return;
        if (_interrogation)
        {
            _relancer = true;
            return;
        }
        _interrogation = true;
        try
        {
            do
            {
                _relancer = false;
                var vue = await session.TickAsync(annulation.Token);
                if (!ReferenceEquals(session, _session)) return; // ré-association entre-temps
                Appliquer(vue);
            }
            while (_relancer);
        }
        catch (OperationCanceledException) when (annulation.IsCancellationRequested)
        {
        }
        catch (Exception e)
        {
            Journal.Noter(e);
        }
        finally
        {
            if (ReferenceEquals(session, _session)) _interrogation = false;
        }
    }

    private void Appliquer(SessionView vue)
    {
        // Une vraie alarme (ou un essai du PSIM) prend la place de l'essai local.
        if (_essaiLocal && vue.DoitSonner) _essaiLocal = false;

        _sonnerie.Regler(vue.DoitSonner || _essaiLocal, relancer: vue.NouvelleAlerte);
        ActualiserZone(vue);

        if (!_essaiLocal)
        {
            var surgir = vue.NouvelleAlerte || (vue.DoitSonner && (!_sonnait || _alarmes?.Visible != true));
            if (surgir) FenetreAlarmes().Afficher(vue);
            else if (_alarmes?.Visible == true) _alarmes.Afficher(vue);
            if (surgir) FenetreAlarmes().Surgir();
        }
        _sonnait = vue.DoitSonner;

        SignalerEtat(vue);
        SignalerSansSonnerie(vue); // en dernier : c'est sa bulle qui doit rester cliquable
    }

    /// <summary>Alarme nouvelle qui ne sonne pas ici : une bulle, sans sirène ni fenêtre imposée.</summary>
    private void SignalerSansSonnerie(SessionView vue)
    {
        var nouvelles = vue.Alarmes
            .Where(a => _alarmesConnues.Add(a.Alarm.Key) && AlarmeForm.SansSonnerie(a))
            .ToList();
        if (nouvelles.Count == 0) return;
        var texte = $"Nouvelle alarme (sans sonnerie) : {nouvelles[0].Alarm.Title}";
        if (texte.Length > 200) texte = texte[..199] + "…";
        if (nouvelles.Count > 1) texte += $" (et {nouvelles.Count - 1} de plus)";
        _bulleOuvreAlarmes = true;
        _zone.ShowBalloonTip(10_000, "PSIM Alerte", texte, ToolTipIcon.None);
    }

    private void SignalerEtat(SessionView vue)
    {
        if (vue.Connexion == ConnectionState.Connecte)
        {
            _coupureSignalee = false;
            _refusSignale = false;
            _certificatSignale = false;
            _avertissement?.Close();
            return;
        }

        if (vue.Connexion == ConnectionState.NonAutorise)
        {
            // Une alarme qui sonne garde l'écran ; l'avertissement viendra ensuite.
            if (_refusSignale || vue.DoitSonner) return;
            _refusSignale = true;
            Bulle("Cet ordinateur n'est plus autorisé", "Les alarmes n'arrivent plus ici.");
            var f = FenetreAvertissement();
            f.AfficherNonAutorise();
            f.Surgir();
            return;
        }

        var certificat = vue.Connexion == ConnectionState.CertificatRefuse;
        if (certificat && !_certificatSignale)
        {
            _certificatSignale = true;
            Bulle("Certificat du PSIM refusé", "Ouvrez « Aide pour le certificat » dans le menu de PSIM Alerte.");
        }

        if (!vue.AlerteInjoignable) return;
        var minutes = Math.Max(2, (int)(vue.InjoignableDepuis?.TotalMinutes ?? 2));
        if (!_coupureSignalee)
        {
            // Une alarme qui sonne garde l'écran ; l'avertissement viendra ensuite.
            if (vue.DoitSonner) return;
            _coupureSignalee = true;
            Bulle("PSIM injoignable", "Les alarmes ne peuvent pas arriver sur cet ordinateur.");
            var f = FenetreAvertissement();
            f.AfficherInjoignable(minutes, certificat);
            f.Surgir();
        }
        else
        {
            _avertissement?.AfficherInjoignable(minutes, certificat); // fermée par l'utilisateur : on ne la rouvre pas
        }
    }

    // ---- Zone de notification ----

    private void ActualiserZone(SessionView? vue)
    {
        string etat;
        Forme forme;
        if (vue is null)
        {
            etat = _reglages is null ? "Cet ordinateur n'est pas associé au PSIM" : "PSIM Alerte ne surveille pas";
            forme = Forme.Triangle;
        }
        else
        {
            (etat, forme) = vue.Connexion switch
            {
                ConnectionState.Connecte => ($"Connecté au PSIM de {_reglages?.SiteName}", Forme.Coche),
                ConnectionState.Injoignable => ("PSIM injoignable", Forme.Triangle),
                ConnectionState.CertificatRefuse => ("Certificat du PSIM refusé", Forme.Triangle),
                ConnectionState.NonAutorise => ("Cet ordinateur n'est plus autorisé", Forme.Triangle),
                _ => ("Connexion au PSIM en cours…", Forme.Attente),
            };
        }

        var bulle = etat;
        var nombre = vue?.Alarmes.Count ?? 0;
        if (nombre > 0)
        {
            forme = Forme.Cloche;
            bulle = $"{(nombre > 1 ? $"{nombre} ALARMES" : "1 ALARME")} - {etat}";
        }
        else if (vue?.EssaiEnCours is not null || _essaiLocal)
        {
            forme = Forme.Cloche;
            bulle = $"Essai en cours - {etat}";
        }

        if (!_icones.TryGetValue(forme, out var icone)) _icones[forme] = icone = Dessins.CreerIcone(forme);
        if (!ReferenceEquals(_zone.Icon, icone)) _zone.Icon = icone;
        if (bulle.Length > 63) bulle = bulle[..62] + "…";
        if (_zone.Text != bulle) _zone.Text = bulle;
        _ligneEtat.Text = etat.Replace("&", "&&");
    }

    private void Bulle(string titre, string texte)
    {
        _bulleOuvreAlarmes = false;
        _zone.ShowBalloonTip(10_000, titre, texte, ToolTipIcon.Warning);
    }

    // ---- Fenêtres ----

    private AlarmeForm FenetreAlarmes()
    {
        if (_alarmes is { IsDisposed: false }) return _alarmes;
        _alarmes = new AlarmeForm();
        _alarmes.JaiVu += (_, _) => AcquitterVu();
        _alarmes.ArretEssai += (_, _) => ArreterEssai();
        return _alarmes;
    }

    private AvertissementForm FenetreAvertissement()
    {
        if (_avertissement is { IsDisposed: false }) return _avertissement;
        var f = new AvertissementForm();
        f.Associer += (_, _) => AssocierANouveau();
        f.AideCertificat += (_, _) => AiderCertificat(_reglages?.Adresse.AbsoluteUri ?? "");
        f.FormClosed += (_, _) =>
        {
            if (ReferenceEquals(_avertissement, f)) _avertissement = null;
        };
        return _avertissement = f;
    }

    private void VoirAlarmes()
    {
        if (_essaiLocal)
        {
            FenetreAlarmes().Surgir();
            return;
        }
        if (_session is null)
        {
            OuvrirAppairage(_reglages?.Adresse.AbsoluteUri ?? "");
            return;
        }
        var f = FenetreAlarmes();
        f.Afficher(_session.View);
        f.Surgir();
    }

    private void TesterSonnerie()
    {
        if (_session?.View.DoitSonner == true)
        {
            VoirAlarmes();
            return;
        }
        _essaiLocal = true;
        var f = FenetreAlarmes();
        f.AfficherEssaiSonnerie();
        f.Surgir();
        _sonnerie.Regler(true);
    }

    private void ArreterEssai()
    {
        _essaiLocal = false;
        _sonnerie.Regler(false);
        _alarmes?.Afficher(_session?.View ?? VueVide());
        _alarmes?.Hide();
        ActualiserZone(_session?.View);
    }

    // Sans session (essai avant association) : de quoi remettre la fenêtre au repos.
    private static SessionView VueVide() => new(ConnectionState.Demarrage, null, false, null,
        Array.Empty<AlarmItem>(), null, false, false, 0, null);

    private void AcquitterVu()
    {
        if (_session is null) return;
        _sonnerie.Regler(false); // le silence d'abord, l'envoi au PSIM ensuite
        try
        {
            Appliquer(_session.JaiVu());
        }
        catch (Exception e)
        {
            Journal.Noter(e);
        }
        _ = InterrogerAsync();
    }

    private void AiderCertificat(string adresse)
    {
        if (_certificat is not { IsDisposed: false })
        {
            _certificat = new CertificatForm();
            _certificat.FormClosed += (_, _) => _sonnerie.Relancer();
            _certificat.Preremplir(adresse);
        }
        // L'avertissement est au premier plan : il ne doit pas cacher l'aide.
        _avertissement?.Close();
        FenetresWindows.Surgir(_certificat);
    }

    private void OuvrirAppairage(string adresse)
    {
        if (_appairage is not { IsDisposed: false })
        {
            var f = new AppairageForm();
            f.Preremplir(adresse, "", Demarrage.EstActif());
            f.Associe += TerminerAppairage;
            f.AideCertificat += AiderCertificat;
            f.DemarrageChoisi += ChoisirDemarrage;
            f.FormClosed += (_, _) =>
            {
                _sonnerie.Relancer();
                if (!ReferenceEquals(_appairage, f)) return;
                _appairage = null;
                if (!_fini && _reglages is null)
                    Bulle("Cet ordinateur n'est pas associé", "Il ne sonnera pas en cas d'alarme.");
            };
            _appairage = f;
        }
        // L'avertissement reste au premier plan : il cacherait l'écran d'association.
        // Une alarme qui sonne, elle, reste devant tout (sa fenêtre est « toujours au premier plan »).
        _avertissement?.Close();
        FenetresWindows.Surgir(_appairage);
    }

    /// <summary>Le nouvel appairage a réussi : c'est seulement maintenant que l'ancien est remplacé.</summary>
    private void TerminerAppairage(Reglages reglages)
    {
        try
        {
            _magasin.Enregistrer(reglages);
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            _appairage?.AfficherErreur("L'association n'a pas pu être enregistrée sur cet ordinateur. Demandez un nouveau code et réessayez.");
            return;
        }

        ArreterSession();
        _essaiLocal = false;
        _sonnerie.Regler(false);
        _alarmes?.Dispose();
        _alarmes = null;
        _avertissement?.Close();
        try
        {
            // Les acquittements d'une association précédente ne concernent pas celle-ci.
            File.Delete(Donnees.Acquittements);
        }
        catch (DirectoryNotFoundException)
        {
        }
        catch (Exception e)
        {
            Journal.Noter(e);
        }

        _reglages = reglages;
        _certificat?.Close();
        _appairage?.Close();
        DemarrerSession(reglages);
        Bulle("Ordinateur associé", "PSIM Alerte reste près de l'horloge et sonnera en cas d'alarme. Essayez « Tester la sonnerie ».");
    }

    private void AssocierANouveau()
    {
        if (_appairage is not { IsDisposed: false } && _reglages is not null
            && !Confirmer("Associer à nouveau cet ordinateur ?\n\nL'association actuelle reste en service tant que la nouvelle n'a pas réussi. Ensuite elle est remplacée, et les « J'ai vu » pas encore envoyés au PSIM sont perdus.",
                "Associer à nouveau")) return;
        OuvrirAppairage(_reglages?.Adresse.AbsoluteUri ?? "");
    }

    private void ChoisirDemarrage(bool actif)
    {
        if (!Demarrage.Definir(actif))
            Bulle("Démarrage avec Windows", "Le réglage n'a pas pu être enregistré.");
        _itemDemarrage.Checked = Demarrage.EstActif();
    }

    private bool Confirmer(string question, string titre)
    {
        // Fenêtre porteuse au premier plan : la question ne reste pas cachée derrière l'alarme.
        using var porteur = new Form { TopMost = true, ShowInTaskbar = false };
        // Pendant une alarme, pas d'icône : son bruit système couperait la sirène.
        var icone = _sonnerie.Active ? MessageBoxIcon.None : MessageBoxIcon.Warning;
        var reponse = MessageBox.Show(porteur, question, titre, MessageBoxButtons.YesNo, icone,
            MessageBoxDefaultButton.Button2);
        _sonnerie.Relancer();
        return reponse == DialogResult.Yes;
    }

    private void Quitter()
    {
        if (!Confirmer("Cet ordinateur ne sonnera plus en cas d'alarme.\n\nQuitter PSIM Alerte ?", "Quitter")) return;
        ExitThread();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing && !_fini)
        {
            _fini = true;
            ArreterSession();
            _minuterie.Dispose();
            _entretienSon.Dispose();
            _sonnerie.Dispose();
            _zone.Visible = false;
            _zone.Dispose();
            _menu.Dispose();
            _alarmes?.Dispose();
            _appairage?.Dispose();
            _certificat?.Dispose();
            _avertissement?.Dispose();
            foreach (var icone in _icones.Values) icone.Dispose();
        }
        base.Dispose(disposing);
    }
}
