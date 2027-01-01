using PsimAlerte.Core;

namespace PsimAlerte;

/// <summary>Association de cet ordinateur au PSIM.</summary>
internal sealed class AppairageForm : FenetreBase
{
    private readonly TextBox _adresse = Champ("Adresse du PSIM");
    private readonly TextBox _code = Champ("Code d'appairage");
    private readonly CheckBox _demarrage = new()
    {
        Text = "Démarrer avec Windows",
        AutoSize = true,
        Margin = new Padding(0, 12, 0, 4),
        Font = Theme.Police(13F),
        UseMnemonic = false,
    };
    private readonly Button _associer = Theme.Principal("Associer cet ordinateur");
    private readonly Button _aide = Theme.Secondaire("Aide pour le certificat");
    private readonly Label _message = Theme.Texte("", 13F, FontStyle.Bold);
    private readonly TableLayoutPanel _erreur;
    private readonly Pictogramme _pictoErreur = new(Forme.Triangle, 40);
    private readonly CancellationTokenSource _abandon = new();
    private bool _remplissage;
    private bool _occupe;

    public event Action<Reglages>? Associe;
    public event Action<string>? AideCertificat;
    public event Action<bool>? DemarrageChoisi;

    public AppairageForm()
    {
        SuspendLayout();
        BackColor = Theme.Fond;
        ForeColor = Theme.Encre;

        _erreur = Theme.Bandeau(_pictoErreur, _message);
        _erreur.BackColor = Theme.AttentionDouce;
        _erreur.Padding = new Padding(10);
        _erreur.Margin = new Padding(0, 10, 0, 0);
        _erreur.Visible = false;

        var contenu = Theme.Colonne();
        contenu.Controls.AddRange(new Control[]
        {
            Theme.Texte("Associer cet ordinateur au PSIM", 20F, FontStyle.Bold),
            Theme.Texte("Demandez l'adresse et le code à l'administrateur du PSIM. Vous pouvez aussi coller le lien d'appairage dans l'un des deux champs."),
            Theme.Texte("Adresse du PSIM", 13F, FontStyle.Bold),
            _adresse,
            Theme.Texte("Exemple : https://192.168.1.10:3033", 11F),
            Theme.Texte("Code d'appairage", 13F, FontStyle.Bold),
            _code,
            Theme.Texte("Exemple : K7PQ4M2XRT (10 lettres et chiffres). Il ne sert qu'une fois et expire vite.", 11F),
            _demarrage,
            _erreur,
            Theme.Boutons(_associer, _aide),
        });
        PoserEnDefilant(contenu);

        _adresse.TextChanged += (_, _) => LireLien(_adresse);
        _code.TextChanged += (_, _) => LireLien(_code);
        _associer.Click += async (_, _) => await AssocierAsync();
        _aide.Click += (_, _) => AideCertificat?.Invoke(_adresse.Text);
        _demarrage.Click += (_, _) => DemarrageChoisi?.Invoke(_demarrage.Checked);
        AcceptButton = _associer;

        Initialiser("PSIM Alerte - association", new Size(640, 620));
        ResumeLayout(false);
        PerformLayout();
    }

    private static TextBox Champ(string nom) => new()
    {
        Anchor = AnchorStyles.Left | AnchorStyles.Right,
        Font = Theme.Police(16F),
        AccessibleName = nom,
        Margin = new Padding(0, 2, 0, 2),
    };

    /// <summary>Remplit les champs (aucun effet sur Windows ni sur le réseau).</summary>
    public void Preremplir(string adresse, string code, bool demarrageActif)
    {
        _adresse.Text = adresse;
        _code.Text = code;
        _demarrage.Checked = demarrageActif;
    }

    public void AfficherErreur(string message)
    {
        _message.Text = message.Length == 0 ? "" : $"Erreur : {message}";
        _erreur.Visible = message.Length > 0;
    }

    public void Occuper(bool occupe)
    {
        _occupe = occupe;
        _associer.Enabled = !occupe;
        _adresse.ReadOnly = occupe;
        _code.ReadOnly = occupe;
        _associer.Text = occupe ? "Association en cours…" : "Associer cet ordinateur";
    }

    private void LireLien(TextBox source)
    {
        if (_remplissage || !Appairage.TryLireLienAppairage(source.Text.Trim(), out var adresse, out var code)) return;
        _remplissage = true;
        _adresse.Text = adresse;
        _code.Text = code;
        _remplissage = false;
    }

    private async Task AssocierAsync()
    {
        if (_occupe) return;
        AfficherErreur("");
        if (!Appairage.TryNormaliserAdresse(_adresse.Text, out var adresse, out var erreur) || adresse is null)
        {
            AfficherErreur(erreur);
            _adresse.Focus();
            return;
        }
        var code = Appairage.NormaliserCode(_code.Text);
        if (!Appairage.CodeValide(code))
        {
            AfficherErreur("Le code d'appairage est incomplet ou mal recopié : il compte 10 lettres et chiffres.");
            _code.Focus();
            return;
        }

        Occuper(true);
        try
        {
            using var client = new PsimClient(adresse);
            var resultat = await client.PairAsync(code, _abandon.Token);
            if (IsDisposed) return;
            Associe?.Invoke(new Reglages(adresse, resultat.DeviceKey, resultat.DeviceId, resultat.Label, resultat.SiteName));
        }
        catch (OperationCanceledException) when (_abandon.IsCancellationRequested)
        {
            // Fenêtre fermée pendant l'association.
        }
        catch (PsimException e)
        {
            if (IsDisposed) return;
            AfficherErreur(Expliquer(e));
            if (e.Kind == PsimErrorKind.Certificat) AideCertificat?.Invoke(_adresse.Text);
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            if (!IsDisposed) AfficherErreur("L'association n'a pas abouti. Réessayez.");
        }
        finally
        {
            if (!IsDisposed) Occuper(false);
        }
    }

    private static string Expliquer(PsimException e) => e.Kind switch
    {
        PsimErrorKind.NonAutorise => "Ce code n'est pas bon ou a expiré. Demandez un nouveau code.",
        PsimErrorKind.TropDEssais => "Trop d'essais. Attendez quelques minutes, puis recommencez.",
        PsimErrorKind.Injoignable => "Le PSIM ne répond pas. Vérifiez l'adresse et que cet ordinateur est sur le bon réseau.",
        PsimErrorKind.Certificat => "Windows ne fait pas encore confiance au certificat du PSIM. Suivez « Aide pour le certificat », puis réessayez.",
        PsimErrorKind.ReponseIllisible => "Cette adresse ne répond pas comme un PSIM. Vérifiez-la.",
        _ => e.Message,
    };

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        _abandon.Cancel();
        base.OnFormClosed(e);
    }
}
