package ci.gamr.psimalerte.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PairLinkTest {
    @Test
    fun `un lien complet est lu et normalise`() {
        val request = PairLink.parse("psimalerte://pair?url=https%3A%2F%2F192.168.1.10%3A4000%2F&code=abcde-23456")
        assertEquals(PairRequest("https://192.168.1.10:4000", "ABCDE23456"), request)
    }

    @Test
    fun `l'ordre des parametres et les inconnus sont indifferents`() {
        val request = PairLink.parse("psimalerte://pair/?x=1&code=ABCDE23456&url=psim.local")
        assertEquals(PairRequest("https://psim.local", "ABCDE23456"), request)
    }

    @Test
    fun `les liens qui ne sont pas des appairages sont refuses`() {
        val query = "?url=psim.local&code=ABCDE23456"
        assertNull(PairLink.parse("https://pair$query"))
        assertNull(PairLink.parse("psimalerte://autre$query"))
        assertNull(PairLink.parse("psimalerte://pair/chemin$query"))
        assertNull(PairLink.parse("psimalerte:pair$query"))
        assertNull(PairLink.parse("n'importe quoi"))
        assertNull(PairLink.parse(""))
    }

    @Test
    fun `parametres manquants, repetes ou invalides refuses`() {
        assertNull(PairLink.parse("psimalerte://pair"))
        assertNull(PairLink.parse("psimalerte://pair?url=psim.local"))
        assertNull(PairLink.parse("psimalerte://pair?code=ABCDE23456"))
        assertNull(PairLink.parse("psimalerte://pair?url=psim.local&code=ABC"))
        assertNull(PairLink.parse("psimalerte://pair?url=&code=ABCDE23456"))
        assertNull(PairLink.parse("psimalerte://pair?url=a.local&url=b.local&code=ABCDE23456"))
        assertNull(PairLink.parse("psimalerte://pair?url=a.local&code=ABCDE23456&code=ABCDE23456"))
        assertNull(PairLink.parse("psimalerte://pair?url=%zz&code=ABCDE23456"))
        assertNull(PairLink.parse("psimalerte://pair?url=a b&code=ABCDE23456"))
    }

    @Test
    fun `une adresse en clair est refusee`() {
        assertNull(PairLink.parse("psimalerte://pair?url=http%3A%2F%2Fpsim.local&code=ABCDE23456"))
    }

    @Test
    fun `l'adresse recoit https et perd chemin, requete et barre finale`() {
        assertEquals("https://psim.local", ServerAddress.normalize("  PSIM.local  "))
        assertEquals("https://psim.local", ServerAddress.normalize("HTTPS://psim.local/"))
        assertEquals("https://psim.local:4000", ServerAddress.normalize("psim.local:4000/api/x?y=1#z"))
        assertEquals("https://10.0.0.5:443", ServerAddress.normalize("https://10.0.0.5:443/"))
        assertEquals("https://pc_garde:4000", ServerAddress.normalize("PC_GARDE:4000"))
        assertEquals("https://[fe80::1]:4000", ServerAddress.normalize("https://[FE80::1]:4000/x"))
        assertEquals("https://[::1]", ServerAddress.normalize("[::1]"))
    }

    @Test
    fun `les adresses dangereuses ou impossibles sont refusees`() {
        val refused = listOf(
            "", "   ", "http://psim.local", "ftp://psim.local", "https://", "https:///x", "http:psim",
            "https:/psim", "https://psim.local@mechant.example", "https://mechant.example\\@psim.local",
            "psim local", "psim.local:0", "psim.local:70000", "psim.local:abc", "psim.local:",
            "[::1", "[::1]x", "-psim.local", "psim%2elocal", "a".repeat(3000),
        )
        for (address in refused) assertNull("adresse $address", ServerAddress.normalize(address))
    }

    @Test
    fun `le code ignore casse, espaces et tirets`() {
        assertEquals("ABCDE23456", PairCode.normalize(" abcde 234-56 "))
        assertEquals("ABCDE23456", PairCode.normalize("ABCDE\u00a023456"))
        assertEquals("0189ABCXYZ", PairCode.normalize("0189abcxyz"))
    }

    @Test
    fun `un code de mauvaise longueur ou avec d'autres signes est refuse`() {
        for (code in listOf("", "ABCDE2345", "ABCDE234567", "ABCDE_3456", "ABCDÉ23456", "A".repeat(100))) {
            assertNull("code $code", PairCode.normalize(code))
        }
    }
}
