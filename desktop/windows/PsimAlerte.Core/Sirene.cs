namespace PsimAlerte.Core;

/// <summary>Le son d'alarme, calculé en mémoire (aucun fichier audio à livrer).</summary>
public static class Sirene
{
    private const int Frequence = 44_100;
    private const int DureeS = 4;
    private const double PeriodeS = 2; // une montée et une descente
    private const double Basse = 650;
    private const double Haute = 1500;
    private const double Volume = 0.92;
    private const double Durete = 2; // écrête en douceur : plus perçant qu'un sinus, sans saturer

    /// <summary>
    /// WAV PCM 16 bits mono, prévu pour être joué en boucle : la durée contient un nombre entier de périodes et de
    /// cycles, la phase est donc continue au raccord (pas de claquement).
    /// </summary>
    public static byte[] CreerWav()
    {
        var echantillons = Frequence * DureeS;
        var octets = echantillons * 2;
        using var flux = new MemoryStream(44 + octets);
        using var ecrit = new BinaryWriter(flux);

        ecrit.Write("RIFF"u8);
        ecrit.Write(36 + octets);
        ecrit.Write("WAVE"u8);
        ecrit.Write("fmt "u8);
        ecrit.Write(16);
        ecrit.Write((short)1); // PCM
        ecrit.Write((short)1); // mono
        ecrit.Write(Frequence);
        ecrit.Write(Frequence * 2);
        ecrit.Write((short)2);
        ecrit.Write((short)16);
        ecrit.Write("data"u8);
        ecrit.Write(octets);

        const double milieu = (Basse + Haute) / 2;
        const double ecart = (Haute - Basse) / 2;
        var norme = Math.Tanh(Durete);
        for (var i = 0; i < echantillons; i++)
        {
            var t = (double)i / Frequence;
            // Intégrale de la fréquence instantanée milieu - ecart·cos(2πt/période).
            var phase = 2 * Math.PI * (milieu * t - ecart * PeriodeS / (2 * Math.PI) * Math.Sin(2 * Math.PI * t / PeriodeS));
            var valeur = Math.Tanh(Durete * Math.Sin(phase)) / norme;
            ecrit.Write((short)Math.Round(valeur * Volume * short.MaxValue));
        }

        ecrit.Flush();
        return flux.ToArray();
    }
}
