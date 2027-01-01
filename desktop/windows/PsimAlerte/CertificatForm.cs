using System.Diagnostics;
using PsimAlerte.Core;

namespace PsimAlerte;

/// <summary>Aide pour installer le certificat du PSIM. L'application ne contourne jamais la vérification.</summary>
internal sealed class CertificatForm : FenetreBase
{
    private readonly TextBox _adresse = new()
    {
        Anchor = AnchorStyles.Left | AnchorStyles.Right,
        Font = Theme.Police(14F),
        AccessibleName = "Adresse du PSIM",
    };
    private readonly Label _message = Theme.Texte("", 12F, FontStyle.Bold);

    public CertificatForm()
    {
        SuspendLayout();
        BackColor = Theme.Fond;
        ForeColor = Theme.Encre;
        _message.Visible = false;

        var telecharger = Theme.Principal("Télécharger le certificat");
        var fermer = Theme.Secondaire("Fermer");
        telecharger.Click += (_, _) => Telecharger();
        fermer.Click += (_, _) => Close();
        CancelButton = fermer;

        var contenu = Theme.Colonne();
        contenu.Controls.AddRange(new Control[]
        {
            Theme.Bandeau(new Pictogramme(Forme.Triangle, 56), Theme.Texte("Installer le certificat du PSIM", 20F, FontStyle.Bold)),
            Theme.Texte("Le PSIM du site chiffre les échanges avec son propre certificat. Tant qu'il n'est pas installé sur cet ordinateur, Windows ne peut pas vérifier qu'il parle bien au PSIM : les alarmes ne sont pas reçues."),
            Theme.Texte("Avant de télécharger", 14F, FontStyle.Bold),
            Theme.Texte("• Faites-le depuis le réseau du site et vérifiez bien l'adresse ci-dessous.\n• Le navigateur affiche un avertissement tant que le certificat n'est pas installé.\n• En cas de doute, demandez le fichier à votre installateur."),
            Theme.Texte("Adresse du PSIM", 13F, FontStyle.Bold),
            _adresse,
            _message,
            Theme.Boutons(telecharger),
            Theme.Texte("Ensuite", 14F, FontStyle.Bold),
            Theme.Texte("1. Ouvrez le fichier psim-certificat.crt.\n2. Cliquez sur « Installer le certificat… ».\n3. Choisissez « Utilisateur actuel ».\n4. Choisissez « Placer tous les certificats dans le magasin suivant ».\n5. Sélectionnez « Autorités de certification racines de confiance ».\n6. Terminez, puis confirmez.\n7. Revenez ici et réessayez.", 13F),
            Theme.Boutons(fermer),
        });
        PoserEnDefilant(contenu);

        Initialiser("PSIM Alerte - aide pour le certificat", new Size(700, 720));
        ResumeLayout(false);
        PerformLayout();
    }

    public void Preremplir(string adresse) => _adresse.Text = adresse;

    private void Dire(string message)
    {
        _message.Text = message;
        _message.Visible = message.Length > 0;
    }

    private void Telecharger()
    {
        if (!Appairage.TryNormaliserAdresse(_adresse.Text, out var adresse, out var erreur) || adresse is null)
        {
            Dire($"⚠ {erreur}");
            _adresse.Focus();
            return;
        }
        if (adresse.Scheme != Uri.UriSchemeHttps && adresse.Scheme != Uri.UriSchemeHttp)
        {
            Dire("⚠ L'adresse doit commencer par https://");
            return;
        }
        try
        {
            var lien = adresse.AbsoluteUri.TrimEnd('/') + "/api/agent-cert";
            using var _ = Process.Start(new ProcessStartInfo(lien) { UseShellExecute = true });
            Dire("Le navigateur s'ouvre : ouvrez ensuite le fichier téléchargé.");
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            Dire("⚠ Le navigateur n'a pas pu s'ouvrir. Demandez le fichier à votre installateur.");
        }
    }
}
