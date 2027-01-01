using System.Text;
using PsimAlerte.Core;

namespace PsimAlerte.Tests;

internal static class TestsSirene
{
    private const int Frequence = 44_100;

    private static short[] Echantillons(byte[] wav) =>
        Enumerable.Range(0, (wav.Length - 44) / 2).Select(i => BitConverter.ToInt16(wav, 44 + 2 * i)).ToArray();

    /// <summary>Fréquence apparente sur 50 ms, par comptage des passages par zéro montants.</summary>
    private static double Hauteur(short[] s, double depart)
    {
        var debut = (int)(depart * Frequence);
        var fin = debut + Frequence / 20;
        var passages = 0;
        for (var i = debut + 1; i < fin; i++)
        {
            if (s[i - 1] < 0 && s[i] >= 0) passages++;
        }

        return passages * 20;
    }

    public static void Declarer(Banc b)
    {
        b.Groupe("Sirène");

        b.Test("en-tête WAV PCM 16 bits mono et tailles cohérentes", () =>
        {
            var w = Sirene.CreerWav();
            string Mot(int o) => Encoding.ASCII.GetString(w, o, 4);
            Verif.Egal("RIFF", Mot(0));
            Verif.Egal(w.Length - 8, BitConverter.ToInt32(w, 4));
            Verif.Egal("WAVE", Mot(8));
            Verif.Egal("fmt ", Mot(12));
            Verif.Egal(16, BitConverter.ToInt32(w, 16));
            Verif.Egal((short)1, BitConverter.ToInt16(w, 20), "PCM");
            Verif.Egal((short)1, BitConverter.ToInt16(w, 22), "mono");
            Verif.Egal(Frequence, BitConverter.ToInt32(w, 24));
            Verif.Egal(Frequence * 2, BitConverter.ToInt32(w, 28));
            Verif.Egal((short)2, BitConverter.ToInt16(w, 32));
            Verif.Egal((short)16, BitConverter.ToInt16(w, 34));
            Verif.Egal("data", Mot(36));
            Verif.Egal(w.Length - 44, BitConverter.ToInt32(w, 40));
            Verif.Egal(4 * Frequence * 2, w.Length - 44, "quatre secondes");
        });

        b.Test("fort sans saturer", () =>
        {
            var crete = Echantillons(Sirene.CreerWav()).Max(e => Math.Abs((int)e));
            Verif.Vrai(crete is > 28_000 and < 32_000, "crête " + crete);
        });

        b.Test("bouclage sans claquement", () =>
        {
            var s = Echantillons(Sirene.CreerWav());
            var pasMax = Enumerable.Range(1, s.Length - 1).Max(i => Math.Abs(s[i] - s[i - 1]));
            Verif.Egal((short)0, s[0]);
            Verif.Vrai(Math.Abs(s[0] - s[^1]) <= pasMax, $"saut au raccord {s[^1]}");
            Verif.Vrai(s[^1] < 0, "le dernier échantillon doit arriver vers zéro par en dessous");
        });

        b.Test("monte de ~650 à ~1500 Hz puis redescend", () =>
        {
            var s = Echantillons(Sirene.CreerWav());
            Verif.Vrai(Hauteur(s, 0) is >= 600 and <= 720, "grave au début : " + Hauteur(s, 0));
            Verif.Vrai(Hauteur(s, 0.975) is >= 1440 and <= 1520, "aigu à 1 s : " + Hauteur(s, 0.975));
            Verif.Vrai(Hauteur(s, 1.95) is >= 600 and <= 720, "grave à 2 s : " + Hauteur(s, 1.95));
        });
    }
}
