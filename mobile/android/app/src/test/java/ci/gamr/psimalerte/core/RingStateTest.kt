package ci.gamr.psimalerte.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RingStateTest {
    // Horloge injectée : le serveur a OFFSET ms d'avance sur le téléphone.
    private val offset = 100_000L
    private val t0 = 1_000_000L

    private fun server(local: Long) = local + offset

    private fun alarm(
        id: String,
        ring: Boolean = true,
        severity: String = "critical",
        ackedBy: String? = null,
        title: String = "Fumée $id",
        zone: String = "Garage",
        openedAt: Long? = t0,
    ) = Alarm(
        id, severity, title, zone, "RDC", "fire", openedAt,
        if (ring) "open" else "acknowledged", null, ackedBy, ring,
    )

    private fun RingState.poll(
        local: Long,
        vararg alarms: Alarm,
        pending: Set<String> = emptySet(),
        test: TestAlert? = null,
    ) = onPoll(AlarmsSnapshot(server(local), alarms.toList(), test), local, pending)

    private fun push(
        id: String?,
        sentAt: Long?,
        ring: Boolean = true,
        kind: String = "opened",
        severity: String = "critical",
        title: String = "Alarme poussée",
    ) = PushMessage(kind, id, ring, severity, title, "texte", "Garage", sentAt)

    private fun RingState.keys() = ringing().map { it.key }

    // R1

    @Test
    fun `une alarme a sonner sonne au sondage`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        val item = state.ringing().single()
        assertEquals("incident:1", item.key)
        assertEquals("1", item.incidentId)
        assertEquals("Fumée 1", item.title)
        assertEquals("Garage", item.zone)
        assertEquals("critical", item.severity)
        assertEquals(t0, item.since)
        assertNull(item.handledBy)
        assertFalse(item.isTest)
    }

    @Test
    fun `une alarme deja acquittee au premier sondage ne sonne pas`() {
        val state = RingState()
        state.poll(t0, alarm("1", ring = false, ackedBy = "Awa"))
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `un titre absent recoit un titre par defaut`() {
        val state = RingState()
        state.poll(t0, alarm("1", title = "", openedAt = null))
        assertEquals("Alarme", state.ringing().single().title)
        assertEquals(server(t0), state.ringing().single().since)
    }

    @Test
    fun `les alarmes critiques passent avant les autres et avant les essais`() {
        val state = RingState()
        state.startLocalTest(t0)
        state.poll(t0, alarm("1", severity = "warning"), alarm("2", openedAt = t0 + 5), alarm("3", openedAt = t0 + 1))
        assertEquals(listOf("incident:3", "incident:2", "incident:1", "local-test"), state.keys())
    }

    // R2

    @Test
    fun `ce qui sonne continue quand le PSIM dit pris en charge`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.poll(t0 + 5_000, alarm("1", ring = false, ackedBy = "Awa"))
        assertEquals("Awa", state.ringing().single().handledBy)
    }

    @Test
    fun `ce qui sonne continue quand le PSIM ne le liste plus`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.poll(t0 + 5_000)
        assertEquals("", state.ringing().single().handledBy)
        assertEquals("Fumée 1", state.ringing().single().title)
    }

    @Test
    fun `le nom de qui a pris en charge reste apres la cloture`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.poll(t0 + 5_000, alarm("1", ring = false, ackedBy = "Awa"))
        state.poll(t0 + 10_000)
        assertEquals("Awa", state.ringing().single().handledBy)
    }

    @Test
    fun `un incident redevenu a sonner n'est plus marque pris en charge`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.poll(t0 + 5_000, alarm("1", ring = false, ackedBy = "Awa"))
        state.poll(t0 + 10_000, alarm("1"))
        assertNull(state.ringing().single().handledBy)
    }

    @Test
    fun `un sondage plus ancien que le push ne le marque pas pris en charge`() {
        val state = RingState()
        state.onPush(push("7", server(t0 + 3_000)), t0 + 3_000)
        state.poll(t0)
        assertNull(state.ringing().single().handledBy)
        assertEquals(listOf("7"), state.acknowledge(listOf("incident:7"), t0 + 4_000))
    }

    // R3

    @Test
    fun `J'ai vu retire de la sonnerie et demande l'acquittement`() {
        val state = RingState()
        state.poll(t0, alarm("1"), alarm("2"))
        val acks = state.acknowledge(listOf("incident:1", "incident:2"), t0 + 1_000)
        assertEquals(listOf("1", "2"), acks)
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `J'ai vu ne concerne que les cles demandees`() {
        val state = RingState()
        state.poll(t0, alarm("1"), alarm("2"))
        assertEquals(listOf("2"), state.acknowledge(listOf("incident:2", "inconnue"), t0))
        assertEquals(listOf("incident:1"), state.keys())
    }

    @Test
    fun `un element deja pris en charge ou un essai ne s'acquitte pas`() {
        val state = RingState()
        state.poll(t0, alarm("1"), test = TestAlert("a", server(t0)))
        state.startLocalTest(t0)
        state.poll(t0 + 5_000)
        val acks = state.acknowledge(listOf("incident:1", RingKeys.TEST, RingKeys.LOCAL_TEST), t0 + 6_000)
        assertTrue(acks.isEmpty())
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `un incident tu ne sonne plus tant que l'acquittement attend`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0)
        state.poll(t0 + 5_000, alarm("1"), pending = setOf("1"))
        state.poll(t0 + 10_000, alarm("1"), pending = setOf("1"))
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `un element pris en charge puis rouvert sonne de nouveau apres J'ai vu`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.poll(t0 + 5_000, alarm("1", ring = false, ackedBy = "Awa"))
        state.acknowledge(listOf("incident:1"), t0 + 6_000)
        state.poll(t0 + 10_000, alarm("1"))
        assertEquals(listOf("incident:1"), state.keys())
    }

    // R4

    @Test
    fun `tu oublie quand le PSIM dit acquitte puis sonne a la reouverture`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0)
        state.poll(t0 + 5_000, alarm("1", ring = false))
        state.poll(t0 + 10_000, alarm("1"))
        assertEquals(listOf("incident:1"), state.keys())
    }

    @Test
    fun `tu oublie quand le PSIM ne liste plus l'incident`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0)
        state.poll(t0 + 5_000)
        state.poll(t0 + 10_000, alarm("1"))
        assertEquals(listOf("incident:1"), state.keys())
    }

    @Test
    fun `tu garde tant qu'un acquittement attend meme si l'incident est absent`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0)
        state.poll(t0 + 5_000, pending = setOf("1"))
        state.poll(t0 + 10_000, alarm("1"), pending = setOf("1"))
        assertTrue(state.ringing().isEmpty())
    }

    // R5

    @Test
    fun `un push fait sonner sans aucun sondage`() {
        val state = RingState()
        val effect = state.onPush(push("4", server(t0)), t0)
        assertTrue(effect.rings)
        assertEquals("4", effect.incidentId)
        assertEquals("Alarme poussée", state.ringing().single().title)
        assertEquals(server(t0), state.ringing().single().since)
    }

    @Test
    fun `un push en double ne duplique pas l'element`() {
        val state = RingState()
        state.onPush(push("4", server(t0)), t0)
        assertTrue(state.onPush(push("4", server(t0)), t0 + 500).rings)
        assertEquals(1, state.ringing().size)
    }

    @Test
    fun `un push puis le sondage ne donnent qu'un element`() {
        val state = RingState()
        state.onPush(push("4", server(t0)), t0)
        state.poll(t0 + 1_000, alarm("4"))
        assertEquals(1, state.ringing().size)
        assertEquals("Fumée 4", state.ringing().single().title)
        assertEquals(server(t0), state.ringing().single().since)
    }

    @Test
    fun `un push anterieur a J'ai vu ne refait pas sonner`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0 + 10_000)
        assertFalse(state.onPush(push("1", server(t0 + 9_000)), t0 + 11_000).rings)
        assertFalse(state.onPush(push("1", server(t0 + 10_000)), t0 + 11_000).rings)
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `une escalade plus recente que J'ai vu refait sonner`() {
        val state = RingState()
        state.poll(t0, alarm("1", severity = "warning"))
        state.acknowledge(listOf("incident:1"), t0 + 1_000)
        val effect = state.onPush(push("1", server(t0 + 2_000), kind = "escalated"), t0 + 2_100)
        assertTrue(effect.rings)
        assertEquals("critical", state.ringing().single().severity)
        assertNull(state.ringing().single().handledBy)
        assertEquals(listOf("1"), state.acknowledge(listOf("incident:1"), t0 + 3_000))
    }

    @Test
    fun `un push retarde reste muet meme apres l'oubli du sondage`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0 + 1_000)
        state.poll(t0 + 5_000)
        assertFalse(state.onPush(push("1", server(t0)), t0 + 6_000).rings)
    }

    @Test
    fun `un push sans sentAt sonne meme apres J'ai vu`() {
        val state = RingState()
        state.poll(t0, alarm("1"))
        state.acknowledge(listOf("incident:1"), t0)
        assertTrue(state.onPush(push("1", null), t0 + 1_000).rings)
    }

    @Test
    fun `une montre en avance jamais synchronisee ne tait pas l'escalade`() {
        val state = RingState()
        val sent = 5_000_000L
        // Aucun sondage : le téléphone a une heure d'avance sur le serveur.
        state.onPush(push("1", sent), sent + 3_600_000)
        state.acknowledge(listOf("incident:1"), sent + 3_610_000)
        assertFalse(state.onPush(push("1", sent), sent + 3_611_000).rings)
        assertTrue(state.onPush(push("1", sent + 60_000), sent + 3_660_000).rings)
    }

    @Test
    fun `un push ancien ne remplace pas une alerte plus recente`() {
        val state = RingState()
        state.onPush(push("1", server(t0 + 5_000), title = "Récent"), t0 + 5_000)
        state.onPush(push("1", server(t0), title = "Ancien", severity = "warning"), t0 + 6_000)
        assertEquals("Récent", state.ringing().single().title)
        assertEquals("critical", state.ringing().single().severity)
    }

    @Test
    fun `un push sans incident sonne sans rien a acquitter`() {
        val state = RingState()
        assertTrue(state.onPush(push(null, server(t0), kind = "reminder"), t0).rings)
        val key = state.keys().single()
        assertTrue(state.acknowledge(listOf(key), t0).isEmpty())
        assertFalse(state.onPush(push(null, server(t0), kind = "reminder"), t0 + 1).rings)
    }

    // R6

    @Test
    fun `un push sans sonnerie ne change rien`() {
        val state = RingState()
        assertFalse(state.onPush(push("1", server(t0), ring = false, kind = "closed"), t0).rings)
        assertTrue(state.ringing().isEmpty())
        state.poll(t0, alarm("2"))
        state.onPush(push("2", server(t0 + 1), ring = false, kind = "acknowledged"), t0 + 1)
        assertNull(state.ringing().single().handledBy)
    }

    // R7

    @Test
    fun `l'essai du push et celui du sondage ne font qu'un`() {
        val state = RingState()
        state.onPush(push(null, server(t0), kind = "test"), t0)
        state.poll(t0 + 1_000, test = TestAlert("a", server(t0)))
        assertEquals(listOf(RingKeys.TEST), state.keys())
        assertTrue(state.ringing().single().isTest)
        assertNull(state.ringing().single().incidentId)
    }

    @Test
    fun `un essai vu au sondage ne sonne qu'une fois`() {
        val state = RingState()
        state.poll(t0, test = TestAlert("a", server(t0)))
        assertEquals("Essai de sonnerie", state.ringing().single().title)
        state.acknowledge(listOf(RingKeys.TEST), t0 + 1_000)
        state.poll(t0 + 5_000, test = TestAlert("a", server(t0)))
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `un essai anterieur au dernier J'ai vu reste muet`() {
        val state = RingState()
        state.poll(t0)
        state.onPush(push(null, server(t0), kind = "test"), t0)
        state.acknowledge(listOf(RingKeys.TEST), t0 + 2_000)
        state.poll(t0 + 3_000, test = TestAlert("a", server(t0)))
        assertFalse(state.onPush(push(null, server(t0 + 1_000), kind = "test"), t0 + 3_000).rings)
        assertTrue(state.ringing().isEmpty())
    }

    @Test
    fun `un nouvel essai sonne apres le precedent`() {
        val state = RingState()
        state.poll(t0, test = TestAlert("a", server(t0)))
        state.acknowledge(listOf(RingKeys.TEST), t0 + 1_000)
        state.poll(t0 + 5_000, test = TestAlert("b", server(t0 + 4_000)))
        assertEquals(listOf(RingKeys.TEST), state.keys())
    }

    @Test
    fun `l'essai continue de sonner apres sa disparition du sondage`() {
        val state = RingState()
        state.poll(t0, test = TestAlert("a", server(t0)))
        state.poll(t0 + 70_000)
        assertEquals(listOf(RingKeys.TEST), state.keys())
    }

    // R8

    @Test
    fun `l'essai local a sa propre cle et ne laisse aucune trace`() {
        val state = RingState()
        state.startLocalTest(t0)
        state.startLocalTest(t0 + 1)
        val item = state.ringing().single()
        assertEquals(RingKeys.LOCAL_TEST, item.key)
        assertTrue(item.isTest)
        assertTrue(state.acknowledge(listOf(item.key), t0 + 2).isEmpty())
        state.startLocalTest(t0 + 3)
        assertEquals(1, state.ringing().size)
    }

    // Heure du serveur

    @Test
    fun `le decalage s'apprend du sondage et ignore la gigue du reseau`() {
        val state = RingState()
        assertEquals(t0, state.serverNow(t0))
        state.poll(t0)
        assertEquals(server(t0), state.serverNow(t0))
        state.onPoll(AlarmsSnapshot(server(t0) + 900, emptyList(), null), t0, emptySet())
        assertEquals(server(t0), state.serverNow(t0))
        state.onPoll(AlarmsSnapshot(server(t0) + 60_000, emptyList(), null), t0, emptySet())
        assertEquals(server(t0) + 60_000, state.serverNow(t0))
        state.onPoll(AlarmsSnapshot(null, emptyList(), null), t0, emptySet())
        assertEquals(server(t0) + 60_000, state.serverNow(t0))
    }

    // Persistance

    @Test
    fun `l'etat survit a un redemarrage du processus`() {
        val state = RingState()
        state.poll(t0, alarm("1"), alarm("2"), test = TestAlert("a", server(t0)))
        state.acknowledge(listOf("incident:2", RingKeys.TEST), t0 + 1_000)
        state.poll(t0 + 2_000, alarm("1", ring = false, ackedBy = "Awa"), pending = setOf("2"))

        val restored = RingState.fromJson(state.toJson())
        assertEquals(state.ringing(), restored.ringing())
        assertEquals(server(t0), restored.serverNow(t0))
        restored.poll(t0 + 3_000, alarm("2"), pending = setOf("2"), test = TestAlert("a", server(t0)))
        assertEquals(listOf("incident:1"), restored.keys())
        assertFalse(restored.onPush(push("2", server(t0)), t0 + 4_000).rings)
    }

    @Test
    fun `les valeurs nulles survivent a la sauvegarde`() {
        val state = RingState()
        state.startLocalTest(t0)
        val item = RingState.fromJson(state.toJson()).ringing().single()
        assertNull(item.incidentId)
        assertNull(item.handledBy)
    }

    @Test
    fun `une sauvegarde absente ou abimee donne un etat vide`() {
        for (json in listOf(null, "", "   ", "pas du json", "[]", "{\"items\":[1,null,{}]}", "{\"seen\":{\"a\":\"x\"}}")) {
            assertTrue(RingState.fromJson(json).ringing().isEmpty())
        }
    }
}
