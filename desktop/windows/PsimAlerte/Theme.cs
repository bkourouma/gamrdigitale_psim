using System.Runtime.InteropServices;

namespace PsimAlerte;

/// <summary>Couleurs de DESIGN.md et éléments communs aux fenêtres.</summary>
internal static class Theme
{
    public static readonly Color Cadre = ColorTranslator.FromHtml("#244c87");
    public static readonly Color Alarme = ColorTranslator.FromHtml("#b42e1c");
    public static readonly Color Encre = ColorTranslator.FromHtml("#10264a");
    public static readonly Color Fond = ColorTranslator.FromHtml("#eaf4fb");
    public static readonly Color Surface = Color.White;
    public static readonly Color Attention = ColorTranslator.FromHtml("#f5b800");
    public static readonly Color SurAttention = ColorTranslator.FromHtml("#2a1c00");
    public static readonly Color AttentionDouce = ColorTranslator.FromHtml("#fff4d1");
    public static readonly Color Bon = ColorTranslator.FromHtml("#1f7a35");
    public static readonly Color HorsLigne = ColorTranslator.FromHtml("#586579");
    public static readonly Color Focus = ColorTranslator.FromHtml("#fadf38");

    public static Font Police(float points, FontStyle style = FontStyle.Regular) => new("Segoe UI", points, style);

    /// <summary>Gros bouton plat, avec un contour de focus bien visible au clavier.</summary>
    public static Button Bouton(string texte, Color fond, Color encre, float points = 13F)
    {
        var b = new Button
        {
            Text = texte,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Padding = new Padding(18, 8, 18, 8),
            Margin = new Padding(0, 6, 12, 6),
            Font = Police(points, FontStyle.Bold),
            BackColor = fond,
            ForeColor = encre,
            FlatStyle = FlatStyle.Flat,
            UseVisualStyleBackColor = false,
            UseMnemonic = false,
            Cursor = Cursors.Hand,
        };
        var repos = fond == Surface ? Cadre : fond;
        b.FlatAppearance.BorderSize = 3;
        b.FlatAppearance.BorderColor = repos;
        b.GotFocus += (_, _) => b.FlatAppearance.BorderColor = fond == Surface ? Attention : Focus;
        b.LostFocus += (_, _) => b.FlatAppearance.BorderColor = repos;
        return b;
    }

    public static Button Principal(string texte) => Bouton(texte, Cadre, Color.White);

    public static Button Secondaire(string texte) => Bouton(texte, Surface, Encre);

    /// <summary>Texte qui passe à la ligne dans la largeur de sa colonne.</summary>
    public static Label Texte(string texte, float points = 12F, FontStyle style = FontStyle.Regular) => new()
    {
        Text = texte,
        AutoSize = true,
        Anchor = AnchorStyles.Left | AnchorStyles.Right,
        Font = Police(points, style),
        Margin = new Padding(0, 4, 0, 4),
        UseMnemonic = false,
    };

    public static TableLayoutPanel Colonne()
    {
        var t = new TableLayoutPanel
        {
            ColumnCount = 1,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Dock = DockStyle.Top,
        };
        t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        return t;
    }

    /// <summary>Pictogramme à gauche, textes à droite.</summary>
    public static TableLayoutPanel Bandeau(Control pictogramme, params Control[] textes)
    {
        var t = new TableLayoutPanel
        {
            ColumnCount = 2,
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Anchor = AnchorStyles.Left | AnchorStyles.Right,
            Margin = new Padding(0),
        };
        t.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
        t.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100F));
        t.Controls.Add(pictogramme, 0, 0);
        var colonne = Colonne();
        colonne.Dock = DockStyle.None;
        colonne.Anchor = AnchorStyles.Left | AnchorStyles.Right;
        colonne.Margin = new Padding(0);
        colonne.Controls.AddRange(textes);
        t.Controls.Add(colonne, 1, 0);
        return t;
    }

    public static FlowLayoutPanel Boutons(params Control[] boutons)
    {
        var f = new FlowLayoutPanel
        {
            AutoSize = true,
            AutoSizeMode = AutoSizeMode.GrowAndShrink,
            Anchor = AnchorStyles.Left | AnchorStyles.Right,
            WrapContents = true,
            Margin = new Padding(0, 10, 0, 0),
        };
        f.Controls.AddRange(boutons);
        return f;
    }
}

internal static class FenetresWindows
{
    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr fenetre);

    /// <summary>Affiche la fenêtre au premier plan.</summary>
    public static void Surgir(Form f)
    {
        if (!f.Visible) f.Show();
        if (f.WindowState == FormWindowState.Minimized) f.WindowState = FormWindowState.Normal;
        f.BringToFront();
        f.Activate();
        SetForegroundWindow(f.Handle);
    }
}

/// <summary>Base des fenêtres : polices grandes, mise à l'échelle selon l'écran, taille bornée à l'écran.</summary>
internal abstract class FenetreBase : Form
{
    protected void Initialiser(string titre, Size taille)
    {
        Text = titre;
        Font = Theme.Police(12F);
        AutoScaleDimensions = new SizeF(96F, 96F);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = taille;
        StartPosition = FormStartPosition.CenterScreen;
        KeyPreview = true;
    }

    /// <summary>Pose un contenu en colonne, avec défilement s'il dépasse de l'écran.</summary>
    protected void PoserEnDefilant(TableLayoutPanel contenu)
    {
        var defilant = new Panel { Dock = DockStyle.Fill, AutoScroll = true, Padding = new Padding(24) };
        defilant.Controls.Add(contenu);
        Controls.Add(defilant);
    }

    protected override void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        var libre = Screen.FromControl(this).WorkingArea;
        if (Width > libre.Width || Height > libre.Height)
        {
            Size = new Size(Math.Min(Width, libre.Width), Math.Min(Height, libre.Height));
            Location = new Point(libre.X + (libre.Width - Width) / 2, libre.Y + (libre.Height - Height) / 2);
        }
    }
}
