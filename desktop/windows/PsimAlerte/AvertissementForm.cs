namespace PsimAlerte;

/// <summary>Avertissement jaune, sans son : PSIM injoignable, ou ordinateur qui n'est plus autorisé.</summary>
internal sealed class AvertissementForm : FenetreBase
{
    private readonly Label _titre = Theme.Texte("", 20F, FontStyle.Bold);
    private readonly Label _explication = Theme.Texte("", 14F);
    private readonly Label _quoiFaire = Theme.Texte("", 13F);
    private readonly Button _associer = Theme.Principal("Associer à nouveau");
    private readonly Button _aide = Theme.Secondaire("Aide pour le certificat");
    private readonly Button _fermer = Theme.Secondaire("Fermer");

    public event EventHandler? Associer;
    public event EventHandler? AideCertificat;

    public AvertissementForm()
    {
        SuspendLayout();
        BackColor = Theme.Attention;
        ForeColor = Theme.SurAttention;

        var contenu = Theme.Colonne();
        contenu.Controls.AddRange(new Control[]
        {
            Theme.Bandeau(new Pictogramme(Forme.Triangle, 88), _titre),
            _explication,
            _quoiFaire,
            Theme.Boutons(_associer, _aide, _fermer),
        });
        PoserEnDefilant(contenu);

        _associer.Click += (_, _) => Associer?.Invoke(this, EventArgs.Empty);
        _aide.Click += (_, _) => AideCertificat?.Invoke(this, EventArgs.Empty);
        _fermer.Click += (_, _) => Close();
        CancelButton = _fermer;

        Initialiser("PSIM Alerte - avertissement", new Size(660, 460));
        TopMost = true;
        ResumeLayout(false);
        PerformLayout();
    }

    public void AfficherInjoignable(int minutes, bool certificat)
    {
        _titre.Text = certificat ? "Certificat du PSIM refusé" : "PSIM injoignable";
        _explication.Text = $"PSIM injoignable depuis {Duree(minutes)}. Les alarmes ne peuvent pas arriver sur cet ordinateur.";
        _quoiFaire.Text = "Que faire :\n• Vérifiez que cet ordinateur est connecté au réseau du site.\n• Vérifiez que l'ordinateur du PSIM est allumé.\n• Prévenez le responsable sécurité et surveillez le site autrement."
                          + (certificat ? "\n• Installez à nouveau le certificat du PSIM." : "");
        _associer.Visible = false;
        _aide.Visible = certificat;
    }

    public void AfficherNonAutorise()
    {
        _titre.Text = "Poste suspendu ou retiré";
        _explication.Text = "Le PSIM refuse cet ordinateur. Les alarmes ne peuvent pas arriver ici.";
        _quoiFaire.Text = "Que faire : appelez l'administrateur du PSIM.\n• Poste suspendu : rien à faire ici, la surveillance reprendra toute seule après sa réactivation.\n• Poste retiré : demandez un nouveau code, puis appuyez sur « Associer à nouveau ».";
        _associer.Visible = true;
        _aide.Visible = false;
    }

    private static string Duree(int minutes) => minutes > 1 ? $"{minutes} minutes" : "1 minute";

    public void Surgir()
    {
        FenetresWindows.Surgir(this);
        ActiveControl = _fermer; // jamais sur « Associer à nouveau » d'office
    }
}
