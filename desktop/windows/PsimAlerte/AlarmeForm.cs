using System.Globalization;
using System.Text;
using PsimAlerte.Core;

namespace PsimAlerte;

/// <summary>
/// Fenêtre des alarmes. <see cref="Afficher"/> et <see cref="AfficherEssaiSonnerie"/> ne font que remplir ;
/// <see cref="Surgir"/> l'amène au premier plan. Le son est piloté ailleurs.
/// </summary>
internal sealed class AlarmeForm : FenetreBase
{
    private const int DelaiArmementMs = 1000;
    private const int WmSysCommand = 0x0112;
    private const int ScClose = 0xF060;
    private const int ScMinimize = 0xF020;
    private static readonly CultureInfo Francais = CultureInfo.GetCultureInfo("fr-FR");

    private readonly Pictogramme _picto = new(Forme.Cloche, 96);
    private readonly Label _titre = Theme.Texte("ALARME", 36F, FontStyle.Bold);
    private readonly Label _sousTitre = Theme.Texte("", 16F);
    private readonly Label _bandeau = Theme.Texte("", 13F, FontStyle.Bold);
    private readonly Pictogramme _pictoEnvoi = new(Forme.Coche, 48);
    private readonly Label _envoi = Theme.Texte("", 20F, FontStyle.Bold);
    private readonly TableLayoutPanel _confirmation;
    private readonly ListeDefilante _defilant = new() { Dock = DockStyle.Fill, AutoScroll = true, Margin = new Padding(0, 10, 0, 10) };
    private readonly TableLayoutPanel _liste = Theme.Colonne();
    private readonly Button _jaiVu = Gros("J'ai vu", 32F);
    private readonly Button _arreterEssai = Gros("Arrêter l'essai", 26F);
    private readonly Button _fermer = Gros("Fermer", 18F);
    private readonly System.Windows.Forms.Timer _armement = new() { Interval = DelaiArmementMs };

    private bool _sonne;
    private string _signature = "";

    public event EventHandler? JaiVu;
    public event EventHandler? ArretEssai;

    public AlarmeForm()
    {
        SuspendLayout();
        DoubleBuffered = true;
        var racine = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 5, Padding = new Padding(24) };
        racine.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        racine.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        racine.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        racine.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        racine.RowStyles.Add(new RowStyle(SizeType.Percent, 100F));
        racine.RowStyles.Add(new RowStyle(SizeType.AutoSize));

        _bandeau.BackColor = Theme.Attention;
        _bandeau.ForeColor = Theme.SurAttention;
        _bandeau.Padding = new Padding(10, 6, 10, 6);
        _bandeau.Visible = false;

        _confirmation = Theme.Bandeau(_pictoEnvoi, _envoi);
        _confirmation.BackColor = Theme.Surface;
        _confirmation.ForeColor = Theme.Encre;
        _confirmation.Padding = new Padding(12, 8, 12, 8);
        _confirmation.Margin = new Padding(0, 8, 0, 0);
        _confirmation.Visible = false;

        _defilant.Controls.Add(_liste);

        var boutons = Theme.Colonne();
        boutons.Dock = DockStyle.None;
        boutons.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        boutons.Margin = new Padding(0);
        boutons.Controls.AddRange(new Control[] { _jaiVu, _arreterEssai, _fermer });
        _arreterEssai.Visible = false;
        _fermer.Visible = false;

        racine.Controls.Add(Theme.Bandeau(_picto, _titre, _sousTitre), 0, 0);
        racine.Controls.Add(_bandeau, 0, 1);
        racine.Controls.Add(_confirmation, 0, 2);
        racine.Controls.Add(_defilant, 0, 3);
        racine.Controls.Add(boutons, 0, 4);
        Controls.Add(racine);

        // Aucun AcceptButton ni CancelButton : une frappe en cours ne doit rien acquitter.
        _jaiVu.Click += (_, _) => JaiVu?.Invoke(this, EventArgs.Empty);
        _arreterEssai.Click += (_, _) => ArretEssai?.Invoke(this, EventArgs.Empty);
        _fermer.Click += (_, _) => Hide();
        _armement.Tick += (_, _) =>
        {
            _armement.Stop();
            _jaiVu.Enabled = true;
            _arreterEssai.Enabled = true;
        };

        Initialiser("PSIM Alerte - alarmes", new Size(860, 680));
        MinimumSize = new Size(560, 480);
        ResumeLayout(false);
        PerformLayout();
        ActiveControl = _defilant;
    }

    private static Button Gros(string texte, float points)
    {
        var b = Theme.Bouton(texte, Theme.Surface, Theme.Encre, points);
        b.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        b.Margin = new Padding(0, 6, 0, 0);
        b.Padding = new Padding(18, 12, 18, 12);
        return b;
    }

    public void Afficher(SessionView vue)
    {
        var essai = vue.EssaiEnCours is not null;
        var aVoir = vue.Alarmes.Any(a => a.Sonne);
        var nombre = vue.Alarmes.Count;
        var connecte = vue.Connexion == ConnectionState.Connecte;
        _sonne = vue.DoitSonner;

        Color fond;
        Forme forme;
        string titre, sousTitre;
        if (essai && !aVoir && nombre > 0)
        {
            // Des alarmes vues restent ouvertes : ne surtout pas écrire « aucune alarme réelle ».
            fond = Theme.Cadre;
            forme = Forme.HautParleur;
            titre = "ESSAI de la sirène";
            sousTitre = "Essai envoyé par le PSIM. Les alarmes en cours restent affichées ci-dessous.";
        }
        else if (essai && !aVoir)
        {
            fond = Theme.Cadre;
            forme = Forme.HautParleur;
            titre = "ESSAI — aucune alarme réelle";
            sousTitre = "Le PSIM vérifie que cet ordinateur sonne bien.";
        }
        else if (nombre > 0 || vue.DoitSonner)
        {
            fond = Theme.Alarme;
            forme = Forme.Cloche;
            titre = "ALARME";
            sousTitre = (nombre > 1 ? $"{nombre} alarmes en cours." : "1 alarme en cours.")
                        + (aVoir ? " Regardez puis appuyez sur « J'ai vu »."
                            : vue.Alarmes.Any(SansSonnerie) ? " Pas de sonnerie sur ce poste pour le moment."
                            : " Rien de nouveau à voir.")
                        + (essai ? " Un essai est aussi en cours." : "");
        }
        else if (connecte)
        {
            fond = Theme.Cadre;
            forme = Forme.Coche;
            titre = "Aucune alarme en cours";
            sousTitre = "Le PSIM est surveillé.";
        }
        else
        {
            fond = Theme.Cadre;
            forme = vue.Connexion == ConnectionState.Demarrage ? Forme.Attente : Forme.Triangle;
            titre = "Alarmes inconnues";
            sousTitre = "Cet ordinateur ne reçoit pas les alarmes pour le moment.";
        }

        Habiller(fond, forme, titre, sousTitre);
        var bandeau = vue.Connexion switch
        {
            ConnectionState.Injoignable => "⚠ PSIM injoignable : cette liste n'est peut-être plus à jour.",
            ConnectionState.CertificatRefuse => "⚠ Certificat du PSIM refusé : cette liste n'est peut-être plus à jour.",
            ConnectionState.NonAutorise => "⚠ Cet ordinateur n'est plus autorisé : cette liste n'est plus à jour.",
            _ => "",
        };
        _bandeau.Text = bandeau;
        _bandeau.Visible = bandeau.Length > 0;

        RemplirConfirmation(vue, aVoir);
        RemplirListe(vue.Alarmes);

        _arreterEssai.Visible = false;
        _jaiVu.Visible = vue.DoitSonner || aVoir;
        _fermer.Visible = !_sonne && !_jaiVu.Visible;
        ReglerBarreTitre();
    }

    /// <summary>Après « J'ai vu » : dit si la confirmation est partie, et par quel chemin.</summary>
    private void RemplirConfirmation(SessionView vue, bool aVoir)
    {
        var parInternet = vue.Alarmes.Any(a => a.EnvoyeParInternet);
        var enAttente = vue.Alarmes.Any(a => a.AcquittementEnAttente && !a.EnvoyeParInternet)
                        || (vue.AcquittementsEnAttente > 0 && !parInternet);

        Forme? forme = null;
        var texte = "";
        if (enAttente)
            (forme, texte) = (Forme.Attente, "Vu, envoi en attente");
        else if (parInternet || vue.DerniereConfirmation == CheminConfirmation.Internet)
            (forme, texte) = (Forme.Internet, "Confirmation envoyée par Internet");
        else if (vue.DerniereConfirmation == CheminConfirmation.Psim)
            (forme, texte) = (Forme.Coche, "Confirmation envoyée au PSIM");

        // Tant qu'il reste quelque chose à voir, aucune confirmation ne doit faire croire que c'est fait.
        var visible = forme is not null && !vue.DoitSonner && !aVoir;
        if (visible)
        {
            _pictoEnvoi.Forme = forme!.Value;
            if (_envoi.Text != texte) _envoi.Text = texte;
        }
        _confirmation.Visible = visible;
    }

    /// <summary>Essai lancé depuis cet ordinateur.</summary>
    public void AfficherEssaiSonnerie()
    {
        _sonne = true;
        Habiller(Theme.Cadre, Forme.HautParleur, "ESSAI DE LA SONNERIE",
            "Vérifiez que le volume est fort. Aucune alarme réelle.");
        _bandeau.Visible = false;
        _confirmation.Visible = false;
        RemplirListe(Array.Empty<AlarmItem>());
        _jaiVu.Visible = false;
        _fermer.Visible = false;
        _arreterEssai.Visible = true;
        ReglerBarreTitre();
    }

    /// <summary>Premier plan. Les boutons qui coupent le son ne s'activent qu'après une seconde.</summary>
    public void Surgir()
    {
        _armement.Stop();
        _jaiVu.Enabled = false;
        _arreterEssai.Enabled = false;
        TopMost = _sonne; // toujours devant tant que ça sonne
        FenetresWindows.Surgir(this);
        ActiveControl = _defilant;
        _armement.Start();
    }

    private void Habiller(Color fond, Forme forme, string titre, string sousTitre)
    {
        if (BackColor != fond)
        {
            BackColor = fond;
            ForeColor = Color.White;
        }
        _picto.Forme = forme;
        if (_titre.Text != titre) _titre.Text = titre;
        if (_sousTitre.Text != sousTitre) _sousTitre.Text = sousTitre;
    }

    private void ReglerBarreTitre()
    {
        if (!_sonne) TopMost = false;
        if (ControlBox == !_sonne) return;
        MinimizeBox = !_sonne;
        ControlBox = !_sonne;
    }

    private void RemplirListe(IReadOnlyList<AlarmItem> alarmes)
    {
        var triees = alarmes.OrderByDescending(a => a.Sonne)
            .ThenByDescending(a => a.Alarm.Severity == "critical")
            .ThenByDescending(a => a.Alarm.OpenedAt)
            .ToList();

        // On ne reconstruit que si quelque chose a changé : pas de clignotement toutes les 3 s.
        var empreinte = new StringBuilder(DateTime.Today.ToString("yyyyMMdd", CultureInfo.InvariantCulture));
        foreach (var a in triees)
            empreinte.Append('|').Append(a.Alarm.Key).Append(a.Alarm.Severity).Append(a.Alarm.Title)
                .Append(a.Alarm.Zone).Append(a.Alarm.Floor).Append(a.Alarm.OpenedAt).Append(Etat(a));
        if (empreinte.ToString() == _signature) return;
        _signature = empreinte.ToString();

        var position = _defilant.AutoScrollPosition;
        _liste.SuspendLayout();
        foreach (var ancien in _liste.Controls.Cast<Control>().ToArray()) ancien.Dispose();
        _liste.Controls.Clear();
        foreach (var a in triees) _liste.Controls.Add(Carte(a));
        _liste.ResumeLayout(true);
        _defilant.AutoScrollPosition = new Point(-position.X, -position.Y);
    }

    private Control Carte(AlarmItem element)
    {
        var a = element.Alarm;
        var critique = a.Severity == "critical";
        var picto = new Pictogramme(critique ? Forme.Critique : Forme.Triangle, LogicalToDeviceUnits(56))
        {
            Margin = new Padding(0, 0, LogicalToDeviceUnits(14), 0),
        };

        var lieu = string.Join(" — ", new[]
        {
            string.IsNullOrWhiteSpace(a.Zone) ? "" : $"Zone : {a.Zone}",
            string.IsNullOrWhiteSpace(a.Floor) ? "" : $"Étage : {a.Floor}",
        }.Where(s => s.Length > 0));

        var textes = new List<Control>
        {
            Theme.Texte($"{(critique ? "Critique" : "Avertissement")} — {a.Title}", 18F, FontStyle.Bold),
        };
        if (lieu.Length > 0) textes.Add(Theme.Texte(lieu, 15F));
        textes.Add(Theme.Texte($"Heure : {Heure(a.OpenedAt)}", 13F));
        var marque = element.Sonne ? "●" : SansSonnerie(element) ? "○" : element.AcquittementEnAttente && !element.EnvoyeParInternet ? "…" : "✓";
        textes.Add(Theme.Texte($"{marque} {Etat(element)}", 14F, FontStyle.Bold));

        var carte = Theme.Bandeau(picto, textes.ToArray());
        carte.BackColor = Theme.Surface;
        carte.ForeColor = Theme.Encre;
        carte.Padding = new Padding(LogicalToDeviceUnits(14));
        carte.Margin = new Padding(0, 0, 0, LogicalToDeviceUnits(10));
        return carte;
    }

    /// <summary>Ouverte, pas encore vue, et que le PSIM ne fait pas sonner ici (pas encore d'escalade).</summary>
    internal static bool SansSonnerie(AlarmItem a) =>
        !a.Sonne && !a.AcquittementEnAttente && !a.Alarm.Ring && a.Alarm.Status == "open";

    private static string Etat(AlarmItem a)
    {
        if (a.Sonne) return "À voir";
        if (a.Alarm.Status == "acknowledged")
            return string.IsNullOrWhiteSpace(a.Alarm.AckedBy) ? "Prise en compte" : $"Prise en compte par {a.Alarm.AckedBy}";
        if (a.EnvoyeParInternet) return "Vu — confirmation envoyée par Internet";
        if (a.AcquittementEnAttente) return "Vu, envoi en attente";
        if (SansSonnerie(a)) return "En cours — pas de sonnerie sur ce poste pour le moment";
        return "Vu"; // ouverte, sonnerie déjà confirmée au PSIM : la liste n'est pas encore relue
    }

    private static string Heure(long millisecondes)
    {
        var quand = DateTimeOffset.FromUnixTimeMilliseconds(millisecondes).ToLocalTime();
        return quand.Date == DateTime.Today
            ? quand.ToString("HH:mm", Francais)
            : quand.ToString("'le' dd/MM 'à' HH:mm", Francais);
    }

    protected override bool ProcessCmdKey(ref Message msg, Keys keyData)
    {
        if (keyData == Keys.Escape)
        {
            if (!_sonne) Hide();
            return true;
        }
        return base.ProcessCmdKey(ref msg, keyData);
    }

    protected override void WndProc(ref Message m)
    {
        if (_sonne && m.Msg == WmSysCommand)
        {
            var commande = (int)(m.WParam.ToInt64() & 0xFFF0);
            if (commande is ScClose or ScMinimize) return;
        }
        base.WndProc(ref m);
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        // « Afficher le bureau » réduit les fenêtres sans passer par le menu système.
        if (_sonne && WindowState == FormWindowState.Minimized && IsHandleCreated)
            BeginInvoke(() => { if (_sonne) WindowState = FormWindowState.Normal; });
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // L'arrêt de Windows et la sortie de l'application passent toujours.
        if (e.CloseReason is CloseReason.UserClosing or CloseReason.None)
        {
            e.Cancel = true;
            if (!_sonne) Hide();
        }
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _armement.Dispose();
        base.Dispose(disposing);
    }
}

/// <summary>Zone de défilement qui peut recevoir le focus : il n'est ainsi jamais posé d'office sur un bouton.</summary>
internal sealed class ListeDefilante : Panel
{
    public ListeDefilante()
    {
        SetStyle(ControlStyles.Selectable | ControlStyles.OptimizedDoubleBuffer, true);
        TabStop = true;
    }

    protected override bool IsInputKey(Keys keyData) =>
        keyData is Keys.Up or Keys.Down or Keys.PageUp or Keys.PageDown || base.IsInputKey(keyData);

    protected override void OnKeyDown(KeyEventArgs e)
    {
        var pas = e.KeyCode switch
        {
            Keys.Up => -40,
            Keys.Down => 40,
            Keys.PageUp => -ClientSize.Height,
            Keys.PageDown => ClientSize.Height,
            _ => 0,
        };
        if (pas != 0) AutoScrollPosition = new Point(0, Math.Max(0, -AutoScrollPosition.Y + pas));
        base.OnKeyDown(e);
    }
}
