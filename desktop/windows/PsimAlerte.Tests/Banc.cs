namespace PsimAlerte.Tests;

/// <summary>Le strict nécessaire pour lancer des tests et dire lesquels échouent.</summary>
internal sealed class Banc
{
    private readonly List<(string Nom, Func<Task> Corps)> _tests = [];
    private string _groupe = "";

    public void Groupe(string nom) => _groupe = nom;

    public void Test(string nom, Action corps) => TestAsync(nom, () =>
    {
        corps();
        return Task.CompletedTask;
    });

    public void TestAsync(string nom, Func<Task> corps) => _tests.Add(($"{_groupe} : {nom}", corps));

    public async Task<int> LancerAsync()
    {
        var echecs = 0;
        foreach (var (nom, corps) in _tests)
        {
            try
            {
                // Un test bloqué (attente jamais libérée) doit échouer, pas figer la suite.
                await Task.Run(corps).WaitAsync(TimeSpan.FromSeconds(10));
                Console.WriteLine($"ok     {nom}");
            }
            catch (Exception e)
            {
                echecs++;
                Console.WriteLine($"ECHEC  {nom}\n       {e.GetType().Name} : {e.Message}");
            }
        }

        Console.WriteLine($"\n{_tests.Count} tests, {_tests.Count - echecs} réussis, {echecs} échec(s).");
        return echecs == 0 && _tests.Count > 0 ? 0 : 1;
    }
}

internal sealed class EchecDeTest(string message) : Exception(message);

internal static class Verif
{
    public static void Vrai(bool condition, string quoi = "condition attendue vraie")
    {
        if (!condition) throw new EchecDeTest(quoi);
    }

    public static void Faux(bool condition, string quoi = "condition attendue fausse") => Vrai(!condition, quoi);

    public static void Egal<T>(T attendu, T obtenu, string quoi = "valeur")
    {
        if (!EqualityComparer<T>.Default.Equals(attendu, obtenu))
        {
            throw new EchecDeTest($"{quoi} : attendu « {attendu} », obtenu « {obtenu} »");
        }
    }

    public static void Suite<T>(IEnumerable<T> attendu, IEnumerable<T> obtenu, string quoi = "suite") =>
        Egal(string.Join(" | ", attendu), string.Join(" | ", obtenu), quoi);

    public static T Leve<T>(Action action) where T : Exception
    {
        try
        {
            action();
        }
        catch (T e)
        {
            return e;
        }

        throw new EchecDeTest($"{typeof(T).Name} attendue, rien n'a été levé");
    }

    public static async Task<T> LeveAsync<T>(Func<Task> action) where T : Exception
    {
        try
        {
            await action();
        }
        catch (T e)
        {
            return e;
        }

        throw new EchecDeTest($"{typeof(T).Name} attendue, rien n'a été levé");
    }
}
