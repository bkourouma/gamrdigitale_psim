package ci.gamr.psimalerte.core

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AckQueueTest {
    @Test
    fun `succes, alarme close et 409 retirent l'acquittement`() {
        for (status in listOf(200, 201, 204, 404, 409)) {
            assertEquals("code $status", AckDecision.REMOVE, AckPolicy.decide(status))
        }
    }

    @Test
    fun `les pannes et les autres erreurs font reessayer`() {
        for (status in listOf(null, 400, 403, 408, 410, 422, 429, 500, 502, 503, 504, 302, 100)) {
            assertEquals("code $status", AckDecision.RETRY, AckPolicy.decide(status))
        }
    }

    @Test
    fun `un 401 refuse l'acces sans retirer l'acquittement`() {
        assertEquals(AckDecision.UNAUTHORIZED, AckPolicy.decide(401))
    }

    @Test
    fun `seule une erreur repondue lance le delai de resonnerie`() {
        for (status in listOf(400, 403, 408, 410, 422, 429, 500, 502, 503)) {
            assertTrue("code $status", AckPolicy.answeredError(status))
        }
        for (status in listOf(null, 100, 200, 204, 302, 401, 404, 409)) {
            assertFalse("code $status", AckPolicy.answeredError(status))
        }
    }

    @Test
    fun `le relais ne sert que si le PSIM est muet ou en panne`() {
        for (status in listOf(null, 302, 429, 500, 503)) assertTrue("code $status", AckPolicy.mayRelay(status))
        for (status in listOf(200, 400, 401, 403, 404, 409, 422)) {
            assertFalse("code $status", AckPolicy.mayRelay(status))
        }
    }

    @Test
    fun `l'envoi direct porte l'heure du clic en nombre`() {
        val body = JSONObject(AckRequest.body(PendingAck("7", 1L, ackedAt = 1_800_000_000_123L)))
        assertTrue(body.get("ts") is Number)
        assertEquals(1_800_000_000_123L, body.getLong("ts"))
        assertEquals(1, body.length())
    }

    @Test
    fun `la premiere erreur est gardee, survit au redemarrage et s'efface a un nouveau J'ai vu`() {
        val queue = AckQueue()
        queue.add(listOf("1"), 1_000L)
        val ack = queue.pending().single()
        assertTrue(queue.fail(ack, 2_000L))
        assertFalse(queue.fail(ack, 3_000L))
        assertEquals(2_000L, AckQueue.fromJson(queue.toJson()).pending().single().failedAt)
        queue.add(listOf("1"), 9_000L)
        assertNull(queue.pending().single().failedAt)
        assertEquals(9_000L, queue.pending().single().ackedAt)
        assertFalse(queue.fail(ack, 10_000L))
    }

    @Test
    fun `ajout sans doublon et dans l'ordre`() {
        val queue = AckQueue()
        queue.add(listOf("1", "2", "1"))
        queue.add(listOf("2", "3"))
        assertEquals(3, queue.size)
        assertEquals(listOf("1", "2", "3"), queue.pending().map { it.incidentId })
        assertEquals(setOf("1", "2", "3"), queue.ids())
    }

    @Test
    fun `seule une decision de retrait vide la file`() {
        val queue = AckQueue()
        queue.add(listOf("1"))
        val ack = queue.pending().single()
        assertFalse(queue.apply(ack, AckDecision.RETRY))
        assertFalse(queue.apply(ack, AckDecision.UNAUTHORIZED))
        assertEquals(1, queue.size)
        assertTrue(queue.apply(ack, AckDecision.REMOVE))
        assertFalse(queue.apply(ack, AckDecision.REMOVE))
        assertEquals(0, queue.size)
    }

    @Test
    fun `la reponse d'un envoi annule ne retire pas le nouvel acquittement`() {
        val queue = AckQueue()
        queue.add(listOf("1"))
        val sent = queue.pending().single()
        assertTrue(queue.drop("1"))
        assertFalse(queue.drop("1"))
        queue.add(listOf("1"))
        assertFalse(queue.contains(sent))
        assertFalse(queue.apply(sent, AckDecision.REMOVE))
        assertEquals(1, queue.size)
    }

    @Test
    fun `la file est bornee et garde les plus recents`() {
        val queue = AckQueue()
        queue.add((1..AckQueue.MAX + 5).map { it.toString() })
        assertEquals(AckQueue.MAX, queue.size)
        assertEquals("6", queue.pending().first().incidentId)
    }

    @Test
    fun `la file survit a un redemarrage`() {
        val queue = AckQueue()
        queue.add(listOf("12", "abc-3"))
        val restored = AckQueue.fromJson(queue.toJson())
        assertEquals(listOf("12", "abc-3"), restored.pending().map { it.incidentId })
    }

    @Test
    fun `une sauvegarde abimee donne une file vide ou filtree`() {
        for (json in listOf(null, "", "{}", "pas du json")) assertEquals(0, AckQueue.fromJson(json).size)
        assertEquals(setOf("5"), AckQueue.fromJson("[\"../x\",null,4,\"5\"]").ids())
    }
}
