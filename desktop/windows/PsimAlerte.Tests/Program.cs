using System.Text;
using PsimAlerte.Tests;

Console.OutputEncoding = Encoding.UTF8;

var dossier = Path.Combine(Path.GetTempPath(), "psimalerte-tests-" + Guid.NewGuid().ToString("N"));
Directory.CreateDirectory(dossier);
try
{
    var banc = new Banc();
    TestsJson.Declarer(banc);
    TestsAppairage.Declarer(banc);
    TestsClient.Declarer(banc);
    TestsSession.Declarer(banc);
    TestsFichiers.Declarer(banc, dossier);
    TestsSirene.Declarer(banc);
    TestsRelais.Declarer(banc, dossier);
    TestsSilence.Declarer(banc, dossier);
    return await banc.LancerAsync();
}
finally
{
    Directory.Delete(dossier, recursive: true);
}
