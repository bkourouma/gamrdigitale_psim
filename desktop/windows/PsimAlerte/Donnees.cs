using System.Security.Cryptography;
using System.Text;
using PsimAlerte.Core;

namespace PsimAlerte;

/// <summary>Emplacement des fichiers de l'application, dans le profil de l'utilisateur Windows.</summary>
internal static class Donnees
{
    public static string Dossier => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "GAMR-DIGITALE", "PsimAlerte");

    public static string Acquittements => Path.Combine(Dossier, "acquittements.json");
}

/// <summary>Chiffrement DPAPI : la clé de l'appareil n'est lisible que par ce compte Windows.</summary>
internal sealed class ProtecteurDpapi : ISecretProtector
{
    // Entropie fixe, propre à l'application. Ce n'est pas un secret : elle sépare nos données des autres.
    private static readonly byte[] Entropie = Encoding.UTF8.GetBytes("GAMR-DIGITALE.PsimAlerte.v1");

    public byte[] Proteger(byte[] clair) => ProtectedData.Protect(clair, Entropie, DataProtectionScope.CurrentUser);

    public byte[] Deproteger(byte[] chiffre) => ProtectedData.Unprotect(chiffre, Entropie, DataProtectionScope.CurrentUser);
}

/// <summary>Petit journal local des erreurs imprévues (jamais de clé ni de code).</summary>
internal static class Journal
{
    private const long TailleMax = 200_000;

    public static void Noter(Exception e)
    {
        try
        {
            Directory.CreateDirectory(Donnees.Dossier);
            var chemin = Path.Combine(Donnees.Dossier, "journal.txt");
            if (File.Exists(chemin) && new FileInfo(chemin).Length > TailleMax) File.Delete(chemin);
            File.AppendAllText(chemin, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss} {e.GetType().Name} : {e.Message}{Environment.NewLine}");
        }
        catch (Exception)
        {
            // Le journal est un confort : son échec ne doit rien interrompre.
        }
    }
}
