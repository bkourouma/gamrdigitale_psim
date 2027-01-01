using System.Media;
using PsimAlerte.Core;

namespace PsimAlerte;

/// <summary>
/// Sirène en boucle. Windows peut la couper sans prévenir (changement de sortie audio, veille, son d'une boîte de
/// dialogue) : tant qu'il faut sonner, elle est donc relancée. À appeler sur le seul fil de l'interface.
/// </summary>
internal sealed class Sonnerie : IDisposable
{
    internal const long PeriodeRelanceMs = 12_000;

    private readonly Action _jouer;
    private readonly Action _arreter;
    private readonly Func<long> _horlogeMs;
    private readonly IDisposable? _ressources;
    private long _dernierLancementMs;

    public Sonnerie()
    {
        var lecteur = new Lecteur();
        _jouer = lecteur.Jouer;
        _arreter = lecteur.Arreter;
        _horlogeMs = () => Environment.TickCount64;
        _ressources = lecteur;
    }

    /// <summary>Pour vérifier les règles sans émettre de son.</summary>
    internal Sonnerie(Action jouer, Action arreter, Func<long> horlogeMs)
    {
        _jouer = jouer;
        _arreter = arreter;
        _horlogeMs = horlogeMs;
    }

    /// <summary>Faut-il sonner en ce moment ?</summary>
    public bool Active { get; private set; }

    /// <param name="relancer">Nouvelle alarme : repartir même si la sirène est censée jouer déjà.</param>
    public void Regler(bool sonner, bool relancer = false)
    {
        if (sonner)
        {
            var debut = !Active;
            Active = true;
            if (debut || relancer) Lancer();
        }
        else if (Active)
        {
            Active = false;
            Executer(_arreter);
        }
    }

    /// <summary>Après une boîte de dialogue. Sans effet s'il ne faut pas sonner.</summary>
    public void Relancer()
    {
        if (Active) Lancer();
    }

    /// <summary>À appeler souvent (chaque seconde) : relance toutes les 12 s environ.</summary>
    public void Entretenir()
    {
        if (Active && _horlogeMs() - _dernierLancementMs >= PeriodeRelanceMs) Lancer();
    }

    private void Lancer()
    {
        _dernierLancementMs = _horlogeMs();
        Executer(_jouer);
    }

    private static void Executer(Action action)
    {
        try
        {
            action();
        }
        catch (Exception e)
        {
            // Pas de carte son, par exemple : la relance périodique retentera.
            Journal.Noter(e);
        }
    }

    public void Dispose()
    {
        Regler(false);
        _ressources?.Dispose();
    }

    private sealed class Lecteur : IDisposable
    {
        private MemoryStream? _flux;
        private SoundPlayer? _lecteur;

        public void Jouer()
        {
            if (_lecteur is null)
            {
                _flux = new MemoryStream(Sirene.CreerWav());
                _lecteur = new SoundPlayer(_flux);
                _lecteur.Load();
            }
            _lecteur.PlayLooping();
        }

        public void Arreter() => _lecteur?.Stop();

        public void Dispose()
        {
            _lecteur?.Dispose();
            _flux?.Dispose();
        }
    }
}
