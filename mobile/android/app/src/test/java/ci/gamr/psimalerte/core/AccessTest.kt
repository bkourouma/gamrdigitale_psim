package ci.gamr.psimalerte.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AccessTest {
    private val t0 = 1_000_000L

    private fun alarm(id: String) =
        Alarm(id, "critical", "Fumée $id", "Garage", "RDC", "fire", t0, "open", null, null, true)

    private fun AlertFlow.see(local: Long, vararg alarms: Alarm) =
        poll(beginPoll(), AlarmsSnapshot(local, alarms.toList(), null), local)

    private fun AlertFlow.keys() = ring.ringing().map { it.key }

    private fun AlertFlow.restart() = AlertFlow(
        RingState.fromJson(ring.toJson()),
        AckQueue.fromJson(acks.toJson()),
        AckReport.fromJson(lastAck?.toJson()),
    )

    @Test
    fun `un 401 suspend, un 200 reprend, puis une alarme sonne`() {
        val suspended = AccessPolicy.suspendedAfter(false, 401)
        assertTrue(suspended)
        assertFalse(AccessPolicy.suspendedAfter(suspended, 200))
        val flow = AlertFlow()
        flow.see(t0, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    @Test
    fun `tout succes leve la suspension, un nouveau 401 la remet`() {
        for (status in listOf(200, 201, 204)) assertFalse("$status", AccessPolicy.suspendedAfter(true, status))
        assertTrue(AccessPolicy.suspendedAfter(true, 401))
        assertTrue(AccessPolicy.suspendedAfter(false, 401))
    }

    @Test
    fun `un echec reseau ou une autre erreur ne change pas le drapeau`() {
        // null : réseau, certificat ou réponse illisible.
        for (status in listOf(null, 100, 302, 400, 403, 404, 409, 429, 500, 503)) {
            assertTrue("$status", AccessPolicy.suspendedAfter(true, status))
            assertFalse("$status", AccessPolicy.suspendedAfter(false, status))
        }
    }

    @Test
    fun `un appareil suspendu est sonde lentement mais sous le delai du PSIM`() {
        for (reachable in listOf(true, false)) {
            assertEquals(PollPolicy.SUSPENDED_MS, PollPolicy.interval(true, reachable))
        }
        assertEquals(30_000L, PollPolicy.SUSPENDED_MS)
        assertTrue(PollPolicy.SUSPENDED_MS < 60_000L)
        assertEquals(PollPolicy.FAST_MS, PollPolicy.interval(false, true))
        assertEquals(PollPolicy.SLOW_MS, PollPolicy.interval(false, false))
    }

    @Test
    fun `un J'ai vu en attente survit au 401 et repart apres la reactivation`() {
        val flow = AlertFlow()
        flow.see(t0, alarm("1"))
        flow.acknowledge(listOf("incident:1"), t0 + 1_000)
        assertFalse(flow.directReply(flow.acks.pending().single(), 401, t0 + 2_000))
        assertEquals(1, flow.acks.size)
        assertNull(flow.acks.pending().single().failedAt)
        assertEquals(AckChannel.PENDING, flow.lastAck?.channel)

        val restored = flow.restart()
        assertTrue(restored.directReply(restored.acks.pending().single(), 200, t0 + 3_600_000))
        assertEquals(0, restored.acks.size)
        assertEquals(AckChannel.PSIM, restored.lastAck?.channel)
    }

    @Test
    fun `un push sonne pendant la suspension`() {
        val flow = AlertFlow()
        flow.see(t0, alarm("1"))
        flow.acknowledge(listOf("incident:1"), t0 + 1_000)
        flow.directReply(flow.acks.pending().single(), 401, t0 + 2_000)
        val message = PushMessage.parse(
            mapOf("v" to "1", "kind" to "escalated", "incidentId" to "1", "ring" to "1", "sentAt" to "${t0 + 5_000}"),
        )!!
        assertTrue(flow.push(message, t0 + 5_000).rings)
        assertEquals(listOf("incident:1"), flow.keys())
    }
}
