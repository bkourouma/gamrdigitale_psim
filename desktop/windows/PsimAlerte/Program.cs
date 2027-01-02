namespace PsimAlerte;

internal static class Program
{
    // Une seule instance par session Windows : deux sirènes en parallèle n'auraient aucun sens.
    private const string NomMutex = @"Local\GAMR-DIGITALE.PsimAlerte";

    [STAThread]
    private static void Main()
    {
        using var mutex = new Mutex(initiallyOwned: true, NomMutex, out var premiere);
        ApplicationConfiguration.Initialize();

        if (!premiere)
        {
            MessageBox.Show(
                "PSIM Alerte est déjà ouvert.\n\nCherchez son icône en bas à droite de l'écran, près de l'horloge.",
                "PSIM Alerte", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return;
        }

        // Une erreur imprévue ne doit jamais fermer la surveillance.
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += (_, e) => Journal.Noter(e.Exception);

        using var contexte = new ContexteZone();
        Application.Run(contexte);
        GC.KeepAlive(mutex);
    }
}
