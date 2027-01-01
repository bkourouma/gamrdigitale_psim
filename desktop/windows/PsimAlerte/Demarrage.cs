using Microsoft.Win32;

namespace PsimAlerte;

/// <summary>Lancement avec Windows (clé Run de l'utilisateur). Écrit seulement quand l'utilisateur coche ou décoche.</summary>
internal static class Demarrage
{
    private const string Cle = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string Nom = "GAMR-DIGITALE PsimAlerte";

    public static bool EstActif()
    {
        try
        {
            using var cle = Registry.CurrentUser.OpenSubKey(Cle);
            return cle?.GetValue(Nom) is string;
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            return false;
        }
    }

    public static bool Definir(bool actif)
    {
        try
        {
            using var cle = Registry.CurrentUser.CreateSubKey(Cle);
            if (actif) cle.SetValue(Nom, $"\"{Environment.ProcessPath}\"");
            else cle.DeleteValue(Nom, throwOnMissingValue: false);
            return true;
        }
        catch (Exception e)
        {
            Journal.Noter(e);
            return false;
        }
    }
}
