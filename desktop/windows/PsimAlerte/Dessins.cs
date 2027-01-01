using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;

namespace PsimAlerte;

/// <summary>Formes des pictogrammes : chaque état a la sienne, la couleur ne fait que la renforcer.</summary>
internal enum Forme
{
    Coche,        // rond vert : tout va bien
    Triangle,     // triangle jaune « ! » : attention
    Cloche,       // carré rouge avec cloche : alarme
    Critique,     // carré rouge « ! »
    Attente,      // rond gris « … » : connexion en cours
    HautParleur,  // essai de la sonnerie
    Internet,     // globe : parti par Internet
}

internal static class Dessins
{
    public static void Dessiner(Graphics g, Rectangle zone, Forme forme)
    {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var c = Math.Min(zone.Width, zone.Height);
        if (c <= 0) return;
        var etat = g.Save();
        g.TranslateTransform(zone.X + (zone.Width - c) / 2f, zone.Y + (zone.Height - c) / 2f);
        g.ScaleTransform(c / 100f, c / 100f); // tout est dessiné dans un carré de 100 x 100

        using var blanc = new SolidBrush(Color.White);
        switch (forme)
        {
            case Forme.Coche:
            {
                using var fond = new SolidBrush(Theme.Bon);
                using var trait = Plume(Color.White, 14);
                g.FillEllipse(fond, 2, 2, 96, 96);
                g.DrawLines(trait, new PointF[] { new(24, 52), new(43, 70), new(76, 32) });
                break;
            }
            case Forme.Triangle:
            {
                using var fond = new SolidBrush(Theme.Attention);
                using var bord = Plume(Theme.SurAttention, 5);
                using var encre = new SolidBrush(Theme.SurAttention);
                PointF[] points = { new(50, 5), new(96, 91), new(4, 91) };
                g.FillPolygon(fond, points);
                g.DrawPolygon(bord, points);
                g.FillRectangle(encre, 43, 34, 14, 32);
                g.FillEllipse(encre, 42, 71, 16, 16);
                break;
            }
            case Forme.Cloche:
            {
                using var fond = new SolidBrush(Theme.Alarme);
                using var bord = Plume(Color.White, 5);
                g.FillRectangle(fond, 2, 2, 96, 96);
                g.DrawRectangle(bord, 5, 5, 90, 90);
                using var cloche = new GraphicsPath();
                cloche.AddArc(29, 22, 42, 42, 180, 180);
                cloche.AddLine(71, 43, 73, 60);
                cloche.AddLine(73, 60, 82, 70);
                cloche.AddLine(82, 70, 18, 70);
                cloche.AddLine(18, 70, 27, 60);
                cloche.CloseFigure();
                g.FillPath(blanc, cloche);
                g.FillEllipse(blanc, 43, 13, 14, 14);
                g.FillEllipse(blanc, 42, 69, 16, 15);
                break;
            }
            case Forme.Critique:
            {
                using var fond = new SolidBrush(Theme.Alarme);
                g.FillRectangle(fond, 4, 4, 92, 92);
                g.FillRectangle(blanc, 42, 20, 16, 40);
                g.FillEllipse(blanc, 41, 67, 18, 18);
                break;
            }
            case Forme.Attente:
            {
                using var fond = new SolidBrush(Theme.HorsLigne);
                g.FillEllipse(fond, 2, 2, 96, 96);
                foreach (var x in new[] { 20, 43, 66 }) g.FillEllipse(blanc, x, 43, 14, 14);
                break;
            }
            case Forme.Internet:
            {
                using var fond = new SolidBrush(Theme.Bon);
                using var trait = Plume(Color.White, 6);
                g.FillEllipse(fond, 2, 2, 96, 96);
                g.DrawEllipse(trait, 18, 18, 64, 64);
                g.DrawEllipse(trait, 36, 18, 28, 64);
                g.DrawLine(trait, 18, 50, 82, 50);
                break;
            }
            case Forme.HautParleur:
            {
                using var fond = new SolidBrush(Theme.Cadre);
                using var trait = Plume(Color.White, 7);
                g.FillEllipse(fond, 2, 2, 96, 96);
                g.FillPolygon(blanc, new PointF[] { new(20, 38), new(34, 38), new(52, 22), new(52, 78), new(34, 62), new(20, 62) });
                g.DrawArc(trait, 46, 34, 24, 32, -60, 120);
                g.DrawArc(trait, 44, 22, 40, 56, -55, 110);
                break;
            }
        }
        g.Restore(etat);
    }

    private static Pen Plume(Color couleur, float epaisseur) =>
        new(couleur, epaisseur) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round };

    [DllImport("user32.dll")]
    private static extern bool DestroyIcon(IntPtr handle);

    /// <summary>Icône de zone de notification dessinée en mémoire. L'appelant la libère avec Dispose.</summary>
    public static Icon CreerIcone(Forme forme)
    {
        var taille = SystemInformation.SmallIconSize;
        using var image = new Bitmap(Math.Max(16, taille.Width), Math.Max(16, taille.Height));
        using (var g = Graphics.FromImage(image)) Dessiner(g, new Rectangle(Point.Empty, image.Size), forme);
        var poignee = image.GetHicon();
        try
        {
            using var provisoire = Icon.FromHandle(poignee);
            return (Icon)provisoire.Clone(); // le clone possède sa propre poignée
        }
        finally
        {
            DestroyIcon(poignee);
        }
    }
}

/// <summary>Pictogramme dans une fenêtre. Le texte voisin dit toujours la même chose avec des mots.</summary>
internal sealed class Pictogramme : Control
{
    private Forme _forme;

    public Pictogramme(Forme forme, int cote = 64)
    {
        _forme = forme;
        SetStyle(ControlStyles.SupportsTransparentBackColor | ControlStyles.OptimizedDoubleBuffer
                 | ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.ResizeRedraw, true);
        SetStyle(ControlStyles.Selectable, false);
        TabStop = false;
        BackColor = Color.Transparent;
        Size = new Size(cote, cote);
        Margin = new Padding(0, 0, 16, 0);
    }

    public Forme Forme
    {
        get => _forme;
        set { if (_forme != value) { _forme = value; Invalidate(); } }
    }

    protected override void OnPaint(PaintEventArgs e) => Dessins.Dessiner(e.Graphics, ClientRectangle, _forme);
}
