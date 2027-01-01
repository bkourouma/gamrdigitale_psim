package ci.gamr.psimalerte.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RelayTest {
    // Valeur d'essai, pas une clé réelle. Vecteurs calculés hors de l'application (Node, puis Python et OpenSSL).
    private val deviceKey = "pad_7_" + "A".repeat(43)

    private fun me(relay: String) = ResponseParser.me("""{"deviceId":7,"push":null$relay}""")!!

    // Signature

    @Test
    fun `l'empreinte de la cle d'appareil est son SHA-256 en hexadecimal`() {
        assertEquals(
            "0608c53734cc27070db45acc3f9b86bebbfe02d1d1c75ccef152f0050fdf4cd3",
            RelaySignature.deviceKeyHash(deviceKey),
        )
    }

    @Test
    fun `la signature suit le vecteur de reference`() {
        assertEquals(
            "36482b60a1f63bac83362c977196bf10e225a4868ce3e3416b8d0afc8b800065",
            RelaySignature.sign(deviceKey, "site-demo", "7", "42", 1_800_000_000_000L),
        )
    }

    @Test
    fun `la signature suit le vecteur publie par le portail`() {
        assertEquals(
            "7c80dae1e51d5e7d311a5fe7f0ee92552039f6a060e2b7c84fad507363e930e6",
            RelaySignature.sign(deviceKey, "site-exemple", "7", "42", 1_767_225_600_000L),
        )
    }

    // Corps envoyé au relais

    @Test
    fun `les identifiants entiers partent en nombres, le site en chaine`() {
        val body = RelayRequest.body(deviceKey, "site-demo", "7", "42", 1_800_000_000_000L)
        val json = JSONObject(body)
        assertEquals("site-demo", json.get("siteId"))
        assertTrue(json.get("deviceId") is Number)
        assertTrue(json.get("incidentId") is Number)
        assertTrue(json.get("ts") is Number)
        assertEquals(7, json.getInt("deviceId"))
        assertEquals(42, json.getInt("incidentId"))
        assertEquals(1_800_000_000_000L, json.getLong("ts"))
        assertEquals("36482b60a1f63bac83362c977196bf10e225a4868ce3e3416b8d0afc8b800065", json.getString("sig"))
        assertEquals(5, json.length())
        assertFalse(body.contains(deviceKey))
        assertFalse(body.contains(RelaySignature.deviceKeyHash(deviceKey)))
    }

    @Test
    fun `un identifiant qui n'est pas un entier part en chaine`() {
        for (id in listOf("abc-3", "007", "-4", "99999999999999999999")) {
            val json = JSONObject(RelayRequest.body(deviceKey, "s", id, id, 1L))
            assertEquals(id, json.get("deviceId"))
            assertEquals(id, json.get("incidentId"))
        }
    }

    // Adresse du relais

    @Test
    fun `l'adresse du relais garde son prefixe sans barre finale`() {
        assertEquals("https://suivi.exemple.com", RelayAddress.normalize("https://Suivi.Exemple.com/"))
        assertEquals("https://exemple.com:8443/portail/a", RelayAddress.normalize("HTTPS://exemple.com:8443/portail/a//"))
        assertEquals("https://exemple.com/portail", RelayAddress.normalize(" https://exemple.com/portail "))
    }

    @Test
    fun `une adresse de relais douteuse est refusee`() {
        val refused = listOf(
            null, "", "http://exemple.com", "exemple.com", "ftp://exemple.com", "https://", "https:///chemin",
            "https://a@exemple.com", "https://exemple.com?x=1", "https://exemple.com/a?x=1", "https://exemple.com#f",
            "https://exemple.com/a#f", "https://exemple.com/a b", "https://exemple.com/a\\b", "https://exemple.com:0",
            "https://exemple.com/" + "a".repeat(3000),
        )
        for (url in refused) assertNull("adresse $url", RelayAddress.normalize(url))
    }

    // GET /api/alert/me

    @Test
    fun `me donne le relais quand il est complet`() {
        val relay = me(""","relay":{"url":"https://exemple.com/p/","siteId":"site-demo","token":"0aF9"}""").relay!!
        assertEquals(RelayConfig("https://exemple.com/p", "site-demo", "0aF9"), relay)
        assertFalse(relay.toString().contains("0aF9"))
    }

    @Test
    fun `me sans relais, absent ou null`() {
        assertNull(me("").relay)
        assertNull(me(""","relay":null""").relay)
        assertNull(me(""","relay":"https://exemple.com"""").relay)
    }

    @Test
    fun `un relais en http ou incomplet est ignore sans rendre la reponse illisible`() {
        val bad = listOf(
            """{"url":"http://exemple.com","siteId":"s1","token":"ab"}""",
            """{"url":null,"siteId":"s1","token":"ab"}""",
            """{"url":"https://exemple.com","siteId":null,"token":"ab"}""",
            """{"url":"https://exemple.com","siteId":"s1\nx","token":"ab"}""",
            """{"url":"https://exemple.com","siteId":" s1","token":"ab"}""",
            """{"url":"https://exemple.com","siteId":"s1","token":null}""",
            """{"url":"https://exemple.com","siteId":"s1","token":"zz"}""",
            """{"url":"https://exemple.com","siteId":"s1","token":"ab\r\nX: y"}""",
        )
        for (relay in bad) assertNull(relay, me(""","relay":$relay""").relay)
    }

    // Réponses

    @Test
    fun `seules les reponses attendues comptent`() {
        assertEquals(Unit, ResponseParser.relayQueued("""{"status":"queued"}"""))
        for (body in listOf("", "{}", """{"status":null}""", """{"status":"ok"}""", "<html></html>")) {
            assertNull(body, ResponseParser.relayQueued(body))
        }
        assertEquals(Unit, ResponseParser.ackReply("""{"alarm":{"id":1,"status":"acknowledged"}}"""))
        for (body in listOf("", "{}", """{"alarm":null}""", """{"status":"queued"}""", "<html></html>")) {
            assertNull(body, ResponseParser.ackReply(body))
        }
    }

    @Test
    fun `decision apres la reponse du relais`() {
        for (status in listOf(200, 202)) assertEquals("$status", RelayDecision.QUEUED, RelayPolicy.decide(status))
        for (status in listOf(null, 301, 302, 429, 500, 502, 503)) {
            assertEquals("$status", RelayDecision.RETRY, RelayPolicy.decide(status))
        }
        for (status in listOf(400, 401, 403, 404, 413, 415)) {
            assertEquals("$status", RelayDecision.GIVE_UP, RelayPolicy.decide(status))
        }
    }
}
