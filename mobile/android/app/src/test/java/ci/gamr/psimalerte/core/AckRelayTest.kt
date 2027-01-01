package ci.gamr.psimalerte.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AckRelayTest {
    private val t0 = 1_800_000_000_000L
    private val day = AckQueue.RELAY_MAX_AGE_MS
    private val grace = AckQueue.RELAY_GRACE_MS

    private fun queueOf(vararg ids: String, at: Long = t0) = AckQueue().apply { add(ids.toList(), at) }

    private fun AckQueue.first() = pending().first()

    private fun alarm(id: String, ring: Boolean = true) = Alarm(
        id, "critical", "Fumée", "Garage", "RDC", "fire", t0,
        if (ring) "open" else "acknowledged", null, null, ring,
    )

    // File avec relais

    @Test
    fun `une entree relayee reste en file sans compter comme en attente`() {
        val queue = queueOf("1", "2")
        val ack = queue.first()
        assertTrue(queue.canRelay(ack, t0))
        assertTrue(queue.markRelayed(ack, t0 + 100))
        assertEquals(2, queue.size)
        assertEquals(1, queue.untransmittedCount)
        assertEquals(setOf("2"), queue.untransmittedIds())
        assertEquals(t0 + 100, queue.first().relayedAt)
        assertEquals(t0, queue.first().ackedAt)
        assertTrue(queue.contains(ack))
        assertFalse(queue.canRelay(ack, t0 + 200))
    }

    @Test
    fun `un refus du relais laisse seulement l'envoi direct`() {
        val queue = queueOf("1")
        val ack = queue.first()
        assertTrue(queue.refuseRelay(ack))
        assertFalse(queue.canRelay(ack, t0))
        assertEquals(1, queue.untransmittedCount)
        assertTrue(queue.apply(ack, AckDecision.REMOVE))
    }

    @Test
    fun `apres 24 h le relais n'est plus propose`() {
        val queue = queueOf("1")
        assertTrue(queue.canRelay(queue.first(), t0 + day - 1))
        assertFalse(queue.canRelay(queue.first(), t0 + day))
        // Sans relais accepté, l'envoi direct garde l'entrée.
        assertFalse(queue.expire(t0 + 10 * day))
        assertEquals(1, queue.size)
    }

    @Test
    fun `une entree relayee est abandonnee 24 h apres J'ai vu`() {
        val queue = queueOf("1", "2")
        queue.markRelayed(queue.first(), t0 + 3_600_000)
        assertFalse(queue.expire(t0 + day - 1))
        assertTrue(queue.expire(t0 + day))
        assertEquals(setOf("2"), queue.ids())
    }

    @Test
    fun `la reponse tardive d'un envoi annule ne touche pas le nouvel acquittement`() {
        val queue = queueOf("1")
        val old = queue.first()
        queue.drop("1")
        queue.add(listOf("1"), t0 + 5_000)
        assertFalse(queue.markRelayed(old, t0))
        assertFalse(queue.refuseRelay(old))
        assertFalse(queue.canRelay(old, t0))
        assertNull(queue.first().relayedAt)
    }

    @Test
    fun `un nouveau J'ai vu remplace une entree deja confiee au relais ou refusee`() {
        val queue = queueOf("1", "2", "3")
        queue.markRelayed(queue.pending()[0], t0)
        queue.refuseRelay(queue.pending()[1])
        queue.add(listOf("1", "2", "3"), t0 + 9_000)
        val byId = queue.pending().associateBy { it.incidentId }
        assertEquals(t0 + 9_000, byId.getValue("1").ackedAt)
        assertNull(byId.getValue("1").relayedAt)
        assertFalse(byId.getValue("2").relayRefused)
        // Rien n'était parti : la même confirmation (même heure, donc même signature) est réessayée.
        assertEquals(t0, byId.getValue("3").ackedAt)
    }

    @Test
    fun `l'heure signee et l'etat du relais survivent a un redemarrage`() {
        val queue = queueOf("1", "2", "3")
        queue.markRelayed(queue.pending()[0], t0 + 10)
        queue.refuseRelay(queue.pending()[1])
        val restored = AckQueue.fromJson(queue.toJson())
        assertEquals(
            queue.pending().map { it.copy(seq = 0) },
            restored.pending().map { it.copy(seq = 0) },
        )
        assertEquals(2, restored.untransmittedCount)
    }

    @Test
    fun `une sauvegarde abimee ne plante pas`() {
        val json = """[{"id":null},{"id":"../x"},{},{"id":"4","at":"x","relayedAt":null,"refused":"?"},"5",[]]"""
        val queue = AckQueue.fromJson(json)
        assertEquals(setOf("4", "5"), queue.ids())
        assertEquals(0L, queue.first().ackedAt)
        assertNull(queue.first().relayedAt)
        assertFalse(queue.first().relayRefused)
        // Sans heure connue, rien n'est proposé au relais.
        assertFalse(queue.canRelay(queue.first(), t0))
    }

    // Confrontation au sondage

    @Test
    fun `une entree relayee dont l'alarme n'est plus ouverte est retiree`() {
        val queue = queueOf("1", "2", "3")
        queue.markRelayed(queue.pending()[0], t0)
        queue.markRelayed(queue.pending()[1], t0)
        val ringAgain = queue.reconcile(queue.pending(), listOf(alarm("1", ring = false), alarm("3")), t0 + 1_000)
        assertTrue(ringAgain.isEmpty())
        assertEquals(setOf("3"), queue.ids())
    }

    @Test
    fun `une alarme ouverte sans sonnerie n'est pas un acquittement, l'entree relayee reste`() {
        val queue = queueOf("1")
        queue.markRelayed(queue.first(), t0)
        val silent = alarm("1", ring = false).copy(status = "open")
        assertTrue(queue.reconcile(queue.pending(), listOf(silent), t0 + 3_600_000).isEmpty())
        assertTrue(queue.reconcile(queue.pending(), listOf(silent.copy(status = "")), t0 + 3_600_000).isEmpty())
        assertEquals(1, queue.size)
    }

    @Test
    fun `un incident qui sonne encore est laisse le temps que le PSIM releve le relais`() {
        val queue = queueOf("1")
        queue.markRelayed(queue.first(), t0)
        val candidates = queue.pending()
        assertTrue(queue.reconcile(candidates, listOf(alarm("1")), t0 + grace - 1).isEmpty())
        // L'heure serveur estimée peut précéder de peu le dépôt.
        assertTrue(queue.reconcile(candidates, listOf(alarm("1")), t0 - 2_000).isEmpty())
        assertEquals(1, queue.size)
        assertEquals(listOf("1"), queue.reconcile(candidates, listOf(alarm("1")), t0 + grace))
        assertEquals(0, queue.size)
    }

    @Test
    fun `seules les entrees relayees avant le sondage sont confrontees`() {
        val queue = queueOf("1")
        val before = queue.pending().filter { it.relayedAt != null }
        queue.markRelayed(queue.first(), t0)
        assertTrue(queue.reconcile(before, emptyList(), t0 + day).isEmpty())
        // Pas encore relayée au moment de la liste : l'envoi reste à faire.
        val other = queueOf("2")
        assertTrue(other.reconcile(other.pending(), emptyList(), t0).isEmpty())
        assertEquals(1, queue.size)
        assertEquals(1, other.size)
    }

    @Test
    fun `les entrees d'un incident qui sonne sont retirees, relayees ou non`() {
        val queue = queueOf("1", "2", "3")
        queue.markRelayed(queue.pending()[0], t0)
        queue.markRelayed(queue.pending()[2], t0)
        assertTrue(queue.dropRinging(listOf("1", "2")))
        assertEquals(setOf("3"), queue.ids())
        assertFalse(queue.dropRinging(listOf("2")))
    }

    // Réouverture avec une entrée relayée encore en file

    // Les étapes d'un sondage, telles qu'AlertCenter les enchaîne.
    private fun AlertFlow.step(local: Long, vararg alarms: Alarm) {
        poll(beginPoll(), AlarmsSnapshot(local, alarms.toList(), null), local)
    }

    private fun seenAndRelayed(): Pair<RingState, AckQueue> {
        val flow = AlertFlow()
        flow.step(t0, alarm("1"))
        flow.acknowledge(listOf("incident:1"), t0)
        flow.acks.markRelayed(flow.acks.first(), t0)
        return flow.ring to flow.acks
    }

    private fun RingState.sync(queue: AckQueue, local: Long, vararg alarms: Alarm) {
        AlertFlow(this, queue).step(local, *alarms)
    }

    @Test
    fun `une reouverture apres un acquittement relaye et releve sonne`() {
        val (state, queue) = seenAndRelayed()
        state.sync(queue, t0 + 5_000, alarm("1", ring = false))
        assertEquals(0, queue.size)
        state.sync(queue, t0 + 10_000, alarm("1"))
        assertEquals("incident:1", state.ringing().single().key)
    }

    @Test
    fun `une reouverture que le telephone absent n'a pas vue acquitter sonne aussi`() {
        val (state, queue) = seenAndRelayed()
        state.sync(queue, t0 + 3_600_000, alarm("1"))
        assertEquals("incident:1", state.ringing().single().key)
        // Rien ne reste à envoyer en direct : l'ancien « J'ai vu » n'acquitte pas la nouvelle alerte.
        assertEquals(0, queue.size)
    }

    @Test
    fun `juste apres le depot l'incident reste muet et l'envoi direct reste en file`() {
        val (state, queue) = seenAndRelayed()
        state.sync(queue, t0 + 5_000, alarm("1"))
        assertTrue(state.ringing().isEmpty())
        assertEquals(1, queue.size)
    }

    @Test
    fun `un push plus recent annule aussi une entree relayee`() {
        val (state, queue) = seenAndRelayed()
        val effect = state.onPush(
            PushMessage("retriggered", "1", true, "critical", "Fumée", "", "Garage", t0 + 2_000),
            t0 + 2_000,
        )
        assertTrue(effect.rings)
        assertTrue(queue.drop(effect.incidentId!!))
        state.sync(queue, t0 + 3_000, alarm("1"))
        assertEquals("incident:1", state.ringing().single().key)
    }

    // Ce qu'affiche l'écran

    @Test
    fun `seuls un succes ou un incident clos comptent comme recus par le PSIM`() {
        for (status in listOf(200, 204, 404)) assertTrue("$status", AckPolicy.received(status))
        for (status in listOf(null, 302, 400, 401, 403, 409, 429, 500)) {
            assertFalse("$status", AckPolicy.received(status))
        }
    }

    @Test
    fun `le rapport reste en attente tant qu'un acquittement n'est pas transmis`() {
        val pending = AckReport(AckChannel.PENDING, t0)
        assertEquals(pending, AckReport.sent(pending, AckChannel.PSIM, 1, t0 + 5))
        assertEquals(AckReport(AckChannel.PSIM, t0 + 5), AckReport.sent(pending, AckChannel.PSIM, 0, t0 + 5))
        assertEquals(AckReport(AckChannel.INTERNET, t0 + 5), AckReport.sent(pending, AckChannel.INTERNET, 0, t0 + 5))
        val internet = AckReport(AckChannel.INTERNET, t0)
        assertEquals(AckReport(AckChannel.PENDING, t0 + 5), AckReport.sent(internet, AckChannel.PSIM, 2, t0 + 5))
    }

    @Test
    fun `un abandon ne laisse ni attente sans objet ni faux succes`() {
        val pending = AckReport(AckChannel.PENDING, t0)
        assertNull(AckReport.dropped(pending, 0))
        assertEquals(pending, AckReport.dropped(pending, 1))
        val internet = AckReport(AckChannel.INTERNET, t0)
        assertEquals(internet, AckReport.dropped(internet, 0))
        assertNull(AckReport.dropped(null, 0))
    }

    @Test
    fun `le rapport survit a un redemarrage et ignore une sauvegarde abimee`() {
        for (channel in AckChannel.values()) {
            val report = AckReport(channel, t0)
            assertEquals(report, AckReport.fromJson(report.toJson()))
        }
        val bad = listOf(null, "", "x", "{}", """{"channel":"AUTRE","at":1}""", """{"channel":"PSIM","at":null}""")
        for (json in bad) assertNull("$json", AckReport.fromJson(json))
    }
}
