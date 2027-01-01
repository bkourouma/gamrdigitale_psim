namespace PsimAlerte.Core;

/// <summary>Écriture « tout ou rien » : une coupure de courant laisse l'ancien fichier ou le nouveau, jamais un morceau.</summary>
internal static class FichierAtomique
{
    public static void Ecrire(string chemin, byte[] contenu)
    {
        var complet = Path.GetFullPath(chemin);
        var dossier = Path.GetDirectoryName(complet);
        if (!string.IsNullOrEmpty(dossier)) Directory.CreateDirectory(dossier);

        var temporaire = $"{complet}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (var flux = new FileStream(temporaire, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                flux.Write(contenu);
                flux.Flush(flushToDisk: true);
            }

            // Un antivirus peut tenir le fichier un instant : quelques reprises très courtes.
            for (var essai = 1; ; essai++)
            {
                try
                {
                    File.Move(temporaire, complet, overwrite: true);
                    return;
                }
                catch (Exception e) when (essai < 4 && e is IOException or UnauthorizedAccessException)
                {
                    Thread.Sleep(20 * essai);
                }
            }
        }
        finally
        {
            try
            {
                if (File.Exists(temporaire)) File.Delete(temporaire);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                // Un reste temporaire est sans conséquence.
            }
        }
    }

    /// <summary>Lit un petit fichier ; null s'il est absent ou anormalement gros.</summary>
    public static byte[]? Lire(string chemin, int tailleMax)
    {
        var info = new FileInfo(chemin);
        return info.Exists && info.Length <= tailleMax ? File.ReadAllBytes(chemin) : null;
    }
}
