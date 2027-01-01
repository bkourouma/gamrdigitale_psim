package ci.gamr.psimalerte.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AlertFlowTest {
    // Horloge injectée : le serveur a OFFSET ms d'avance sur le téléphone.
    private val offset = 100_000L
    private val t0 = 1_000_000L
    private val delay = AckQueue.ERROR_GRACE_MS

    private fun server(local: Long) = local + offset

    private fun alarm(
        id: String,
        ring: Boolean = true,
        status: String = "open",
        severity: String = "critical",
        openedAt: Long? = t0,
    ) = Alarm(id, severity, "Fumée $id", "Garage", "RDC", "fire", openedAt, status, null, null, ring)

    // Ouverte au PSIM mais pas (encore) à sonner : niveau 2 avant l'escalade.
    private fun silent(id: String = "1") = alarm(id, ring = false)

    private fun taken(id: String = "1") = alarm(id, ring = false, status = "acknowledged")

    private fun push(id: String, sentAt: Long) =
        PushMessage("escalated", id, true, "critical", "Alarme poussée", "texte", "Garage", sentAt)

    private fun AlertFlow.see(local: Long, vararg alarms: Alarm) =
        poll(beginPoll(), AlarmsSnapshot(server(local), alarms.toList(), null), local)

    private fun AlertFlow.keys() = ring.ringing().map { it.key }

    private fun AlertFlow.ack() = acks.pending().single()

    private fun AlertFlow.reply(status: Int?, local: Long) = directReply(ack(), status, local)

    private fun AlertFlow.restart() = AlertFlow(
        RingState.fromJson(ring.toJson()),
        AckQueue.fromJson(acks.toJson()),
        AckReport.fromJson(lastAck?.toJson()),
    )

    /** L'alarme 1 a sonné puis « J'ai vu » a été touché à t0 + 1 s. */
    private fun acknowledged() = AlertFlow().apply {
        see(t0, alarm("1"))
        acknowledge(listOf("incident:1"), t0 + 1_000)
    }

    // Heure du clic envoyée au PSIM

    @Test
    fun `l'heure du clic est corrigee du decalage avec le serveur`() {
        val flow = acknowledged()
        assertEquals(server(t0 + 1_000), flow.ack().ackedAt)
        assertEquals(AckReport(AckChannel.PENDING, t0 + 1_000), flow.lastAck)
    }

    @Test
    fun `J'ai vu ne precede jamais l'alerte montree`() {
        val flow = AlertFlow()
        flow.see(t0)
        // L'heure du serveur est estimée avec 5 s de retard sur le push.
        flow.push(push("1", server(t0 + 5_000)), t0 + 100)
        flow.acknowledge(listOf("incident:1"), t0 + 200)
        assertEquals(server(t0 + 5_000), flow.ack().ackedAt)
    }

    // 409 et 404

    @Test
    fun `apres un 409 le sondage qui donne l'incident a sonner le fait sonner`() {
        val flow = acknowledged()
        assertTrue(flow.reply(409, t0 + 2_000))
        assertEquals(0, flow.acks.size)
        assertNull(flow.lastAck)
        flow.see(t0 + 5_000, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    @Test
    fun `apres un 409 une alarme deja acquittee reste muette`() {
        val flow = acknowledged()
        flow.reply(409, t0 + 2_000)
        flow.see(t0 + 5_000, taken())
        flow.see(t0 + 10_000)
        assertTrue(flow.keys().isEmpty())
    }

    @Test
    fun `un 409 sans sonnerie encore puis la sonnerie fait sonner`() {
        val flow = acknowledged()
        flow.reply(409, t0 + 2_000)
        flow.see(t0 + 5_000, silent())
        assertTrue(flow.keys().isEmpty())
        flow.see(t0 + 10_000, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    @Test
    fun `un 404 est termine`() {
        val flow = acknowledged()
        assertTrue(flow.reply(404, t0 + 2_000))
        assertEquals(0, flow.acks.size)
        assertEquals(AckChannel.PSIM, flow.lastAck?.channel)
        flow.see(t0 + delay * 2)
        assertTrue(flow.keys().isEmpty())
    }

    @Test
    fun `la reponse a un envoi annule par une nouvelle sonnerie ne change rien`() {
        val flow = acknowledged()
        val old = flow.ack()
        flow.push(push("1", server(t0 + 2_000)), t0 + 2_000)
        assertFalse(flow.directReply(old, 409, t0 + 3_000))
        assertFalse(flow.directReply(old, 500, t0 + 3_000))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    // Erreur répondue par le PSIM

    @Test
    fun `apres une erreur repondue, silence a 119 s et sonnerie a 120 s`() {
        for (status in listOf(400, 403, 429, 500, 503)) {
            val flow = acknowledged()
            assertTrue("$status", flow.reply(status, t0 + 2_000))
            assertEquals("$status", server(t0 + 2_000), flow.ack().failedAt)
            flow.see(t0 + 2_000 + delay - 1_000, alarm("1"))
            assertTrue("$status", flow.keys().isEmpty())
            assertEquals("$status", 1, flow.acks.size)
            flow.see(t0 + 2_000 + delay, alarm("1"))
            assertEquals("$status", listOf("incident:1"), flow.keys())
            assertEquals("$status", 0, flow.acks.size)
            assertNull("$status", flow.lastAck)
        }
    }

    @Test
    fun `le delai court depuis la premiere erreur, meme si le PSIM ne repond plus ensuite`() {
        val flow = acknowledged()
        flow.reply(500, t0 + 2_000)
        assertFalse(flow.reply(503, t0 + 100_000))
        assertFalse(flow.reply(null, t0 + 101_000))
        flow.see(t0 + 2_000 + delay, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    // Acquittement non transmis alors que le sondage répond

    @Test
    fun `sans aucun sondage reussi, le silence dure`() {
        val flow = acknowledged()
        assertFalse(flow.reply(null, t0 + 2_000))
        assertFalse(flow.reply(null, t0 + delay * 10))
        assertTrue(flow.keys().isEmpty())
        assertEquals(1, flow.acks.size)
        assertEquals(AckChannel.PENDING, flow.lastAck?.channel)
    }

    @Test
    fun `sans reponse et sondage a sonner, silence a 119 s et sonnerie a 120 s`() {
        val flow = acknowledged()
        assertFalse(flow.reply(null, t0 + 2_000))
        flow.see(t0 + 1_000 + delay - 1_000, alarm("1"))
        assertTrue(flow.keys().isEmpty())
        assertEquals(1, flow.acks.size)
        flow.see(t0 + 1_000 + delay, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
        assertEquals(0, flow.acks.size)
        assertNull(flow.lastAck)
    }

    @Test
    fun `sans aucune tentative, silence a 119 s et sonnerie a 120 s, meme apres un redemarrage`() {
        val flow = acknowledged()
        flow.see(t0 + 1_000 + delay - 1_000, alarm("1"))
        assertTrue(flow.keys().isEmpty())
        val restored = flow.restart()
        restored.see(t0 + 1_000 + delay, alarm("1"))
        assertEquals(listOf("incident:1"), restored.keys())
        assertEquals(0, restored.acks.size)
    }

    @Test
    fun `non transmis et alarme plus ouverte, l'entree reste pour l'envoi direct`() {
        for (after in listOf(emptyList<Alarm>(), listOf(taken()))) {
            val flow = acknowledged()
            flow.see(t0 + delay * 2, *after.toTypedArray())
            assertTrue(flow.keys().isEmpty())
            assertEquals(1, flow.acks.size)
        }
    }

    @Test
    fun `apres un 404 un sondage qui donne quand meme l'incident a sonner le fait sonner`() {
        val flow = acknowledged()
        val before = flow.beginPoll()
        flow.reply(404, t0 + 2_000)
        // Demandé avant le 404 : il ne dit rien de ce qui a suivi.
        flow.poll(before, AlarmsSnapshot(server(t0 + 1_500), listOf(alarm("1")), null), t0 + 1_500)
        assertTrue(flow.keys().isEmpty())
        flow.see(t0 + 5_000, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    @Test
    fun `une erreur puis une alarme close ou acquittee ne font pas resonner`() {
        for (after in listOf(emptyList<Alarm>(), listOf(taken()))) {
            val flow = acknowledged()
            flow.reply(403, t0 + 2_000)
            flow.see(t0 + delay * 2, *after.toTypedArray())
            assertTrue(flow.keys().isEmpty())
            assertEquals(0, flow.acks.size)
            assertNull(flow.lastAck)
        }
    }

    @Test
    fun `un sondage demande avant l'erreur ne l'efface pas`() {
        val flow = acknowledged()
        val before = flow.beginPoll()
        flow.reply(500, t0 + 2_000)
        flow.poll(before, AlarmsSnapshot(server(t0 + 1_500), emptyList(), null), t0 + 1_500)
        assertEquals(server(t0 + 2_000), flow.ack().failedAt)
    }

    @Test
    fun `une erreur sur une alarme sans sonnerie garde l'acquittement, la sonnerie fait sonner aussitot`() {
        val flow = acknowledged()
        flow.reply(500, t0 + 2_000)
        flow.see(t0 + delay * 2, silent())
        assertTrue(flow.keys().isEmpty())
        assertEquals(1, flow.acks.size)
        flow.see(t0 + delay * 2 + 5_000, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
        assertEquals(0, flow.acks.size)
    }

    @Test
    fun `un succes apres une erreur termine l'affaire`() {
        val flow = acknowledged()
        flow.reply(500, t0 + 2_000)
        assertTrue(flow.reply(200, t0 + 7_000))
        assertEquals(0, flow.acks.size)
        assertEquals(AckChannel.PSIM, flow.lastAck?.channel)
    }

    @Test
    fun `l'heure de l'erreur survit a un redemarrage`() {
        val flow = acknowledged()
        flow.reply(500, t0 + 2_000)
        val restored = flow.restart()
        restored.see(t0 + 2_000 + delay - 1_000, alarm("1"))
        assertTrue(restored.keys().isEmpty())
        restored.see(t0 + 2_000 + delay, alarm("1"))
        assertEquals(listOf("incident:1"), restored.keys())
    }

    @Test
    fun `avec le relais, une erreur repondue laisse les deux minutes`() {
        val flow = acknowledged()
        flow.reply(500, t0 + 2_000)
        assertTrue(flow.relayReply(flow.ack(), RelayDecision.QUEUED, server(t0 + 3_000), t0 + 3_000))
        flow.see(t0 + 2_000 + delay - 1_000, alarm("1"))
        assertTrue(flow.keys().isEmpty())
        flow.see(t0 + 2_000 + delay, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
        assertEquals(0, flow.acks.size)
    }

    // Nouvelle sonnerie

    @Test
    fun `sans sonnerie puis a sonner, l'incident sonne meme avec un acquittement en attente`() {
        val flow = acknowledged()
        flow.see(t0 + 5_000, silent())
        assertEquals(1, flow.acks.size)
        assertTrue(flow.keys().isEmpty())
        flow.see(t0 + 10_000, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
        assertEquals(0, flow.acks.size)
        assertNull(flow.lastAck)
    }

    @Test
    fun `une alarme connue sans sonnerie sonne quand le PSIM le demande`() {
        val flow = AlertFlow()
        flow.see(t0, silent())
        assertTrue(flow.keys().isEmpty())
        flow.see(t0 + 5_000, alarm("1"))
        assertEquals(listOf("incident:1"), flow.keys())
    }

    @Test
    fun `le passage a sonner est reconnu apres un redemarrage`() {
        val flow = acknowledged()
        flow.see(t0 + 5_000, silent())
        val restored = flow.restart()
        restored.see(t0 + 10_000, alarm("1"))
        assertEquals(listOf("incident:1"), restored.keys())
    }

    @Test
    fun `une reponse plus vieille que J'ai vu ne prepare pas une nouvelle sonnerie`() {
        val flow = AlertFlow()
        flow.see(t0)
        flow.push(push("1", server(t0 + 1_000)), t0 + 1_000)
        flow.acknowledge(listOf("incident:1"), t0 + 2_000)
        flow.see(t0 + 500, silent())
        flow.see(t0 + 5_000, alarm("1"))
        assertTrue(flow.keys().isEmpty())
        assertEquals(1, flow.acks.size)
    }

    @Test
    fun `un push qui sonne remplace l'ancien etat sans sonnerie`() {
        val flow = AlertFlow()
        flow.see(t0, silent())
        flow.push(push("1", server(t0 + 1_000)), t0 + 1_000)
        flow.acknowledge(listOf("incident:1"), t0 + 2_000)
        flow.see(t0 + 5_000, alarm("1"))
        assertTrue(flow.keys().isEmpty())
    }

    @Test
    fun `une relance apres un acquittement accepte sonne meme sans sondage intermediaire`() {
        val flow = acknowledged()
        flow.reply(200, t0 + 2_000)
        val restored = flow.restart()
        restored.see(t0 + 5_000, alarm("1"))
        assertEquals(listOf("incident:1"), restored.keys())
    }

    @Test
    fun `une reponse demandee avant l'acceptation ne refait pas sonner`() {
        val flow = acknowledged()
        val before = flow.beginPoll()
        flow.reply(200, t0 + 2_000)
        flow.poll(before, AlarmsSnapshot(server(t0 + 1_500), listOf(alarm("1")), null), t0 + 1_500)
        assertTrue(flow.keys().isEmpty())
        flow.see(t0 + 5_000, taken())
        assertTrue(flow.keys().isEmpty())
    }

    @Test
    fun `un J'ai vu touche pendant la demande n'est pas annule par une acceptation plus ancienne`() {
        val flow = acknowledged()
        flow.reply(200, t0 + 2_000)
        val before = flow.beginPoll()
        flow.push(push("1", server(t0 + 3_000)), t0 + 3_000)
        flow.acknowledge(listOf("incident:1"), t0 + 4_000)
        flow.poll(before, AlarmsSnapshot(server(t0 + 3_500), listOf(alarm("1")), null), t0 + 3_500)
        assertTrue(flow.keys().isEmpty())
        assertEquals(1, flow.acks.size)
    }

    // Sans sonnerie ne veut pas dire acquittée

    @Test
    fun `ring faux ne marque pas pris en charge ce qui sonne`() {
        for (status in listOf("open", "")) {
            val flow = AlertFlow()
            flow.see(t0, alarm("1"))
            flow.see(t0 + 5_000, alarm("1", ring = false, status = status))
            assertNull(flow.ring.ringing().single().handledBy)
            flow.acknowledge(listOf("incident:1"), t0 + 6_000)
            assertEquals(1, flow.acks.size)
        }
    }

    @Test
    fun `une alarme rouverte sans sonnerie n'est plus marquee prise en charge`() {
        val flow = AlertFlow()
        flow.see(t0, alarm("1"))
        flow.see(t0 + 5_000, taken())
        assertEquals("", flow.ring.ringing().single().handledBy)
        flow.see(t0 + 10_000, silent())
        assertNull(flow.ring.ringing().single().handledBy)
    }

    // Push

    @Test
    fun `un push fait sonner quel que soit le sort de l'acquittement`() {
        for (status in listOf(null, 200, 404, 409, 500)) {
            val flow = acknowledged()
            flow.reply(status, t0 + 2_000)
            assertTrue("$status", flow.push(push("1", server(t0 + 3_000)), t0 + 3_000).rings)
            assertEquals("$status", listOf("incident:1"), flow.keys())
            assertEquals("$status", 0, flow.acks.size)
        }
    }

    // Identifiants numériques

    @Test
    fun `le push et le sondage designent le meme incident numerique`() {
        val flow = AlertFlow()
        flow.push(push("12", server(t0)), t0)
        val snapshot = ResponseParser.alarms(
            """{"serverTime":${server(t0 + 1_000)},"alarms":[{"id":12,"status":"open","ring":true}]}""",
        )!!
        flow.poll(flow.beginPoll(), snapshot, t0 + 1_000)
        assertEquals(listOf("incident:12"), flow.keys())
    }

    // Alarmes ouvertes sans sonnerie

    @Test
    fun `les alarmes ouvertes sans sonnerie sont montrees, les critiques d'abord`() {
        val flow = AlertFlow()
        assertTrue(flow.watching().isEmpty())
        flow.see(
            t0,
            alarm("1", ring = false, severity = "warning", openedAt = t0),
            alarm("2", ring = false, openedAt = t0 + 5),
            alarm("3", ring = false, openedAt = t0 + 1),
            alarm("4"),
            taken("5"),
        )
        assertEquals(listOf("3", "2", "1"), flow.watching().map { it.id })
        assertEquals(listOf("incident:4"), flow.keys())
        flow.see(t0 + 5_000)
        assertTrue(flow.watching().isEmpty())
    }

    @Test
    fun `ce qui sonne n'est pas montre comme sans sonnerie`() {
        val flow = AlertFlow()
        flow.see(t0, silent("1"), silent("2"))
        flow.push(push("1", server(t0 + 1_000)), t0 + 1_000)
        assertEquals(listOf("2"), flow.watching().map { it.id })
    }

    @Test
    fun `la liste sans sonnerie n'est pas enregistree`() {
        val flow = AlertFlow()
        flow.see(t0, silent())
        assertTrue(flow.restart().watching().isEmpty())
    }
}
