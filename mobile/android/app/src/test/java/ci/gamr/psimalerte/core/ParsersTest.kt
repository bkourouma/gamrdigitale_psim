package ci.gamr.psimalerte.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ParsersTest {
    @Test
    fun `une reponse d'alarmes complete est lue`() {
        val snapshot = ResponseParser.alarms(
            """{"serverTime":1700000000000,"alarms":[{"id":12,"severity":"critical","title":"Fumée","zone":"Garage",
               "floor":0,"category":"fire","openedAt":1699999999000,"status":"open","ackedAt":null,"ackedBy":null,
               "ring":true}],"test":null}""",
        )!!
        assertEquals(1700000000000L, snapshot.serverTime)
        assertNull(snapshot.test)
        val alarm = snapshot.alarms.single()
        assertEquals("12", alarm.id)
        assertEquals("0", alarm.floor)
        assertEquals(1699999999000L, alarm.openedAt)
        assertNull(alarm.ackedAt)
        assertNull(alarm.ackedBy)
        assertTrue(alarm.ring)
    }

    @Test
    fun `les valeurs null ne deviennent pas la chaine null`() {
        val alarm = ResponseParser.alarms(
            """{"alarms":[{"id":"a-1","severity":null,"title":null,"zone":null,"openedAt":null,"status":"open"}]}""",
        )!!.alarms.single()
        assertEquals("", alarm.severity)
        assertEquals("", alarm.title)
        assertEquals("", alarm.zone)
        assertNull(alarm.openedAt)
        assertTrue(alarm.ring)
    }

    @Test
    fun `ring absent se deduit du statut`() {
        val alarms = ResponseParser.alarms(
            """{"alarms":[{"id":1,"status":"acknowledged","ackedBy":"Awa"},{"id":2,"status":"open","ring":false},
               {"id":3,"ring":"1"}]}""",
        )!!.alarms
        assertFalse(alarms[0].ring)
        assertEquals("Awa", alarms[0].ackedBy)
        assertFalse(alarms[1].ring)
        assertTrue(alarms[2].ring)
    }

    @Test
    fun `un statut absent vaut ouverte`() {
        val alarms = ResponseParser.alarms(
            """{"alarms":[{"id":1},{"id":2,"status":"","ring":false},{"id":3,"status":"acknowledged"}]}""",
        )!!.alarms
        assertTrue(alarms[0].ring)
        assertTrue(alarms[0].isOpen)
        assertFalse(alarms[1].ring)
        assertTrue(alarms[1].isOpen)
        assertFalse(alarms[1].isAcknowledged)
        assertFalse(alarms[2].ring)
        assertFalse(alarms[2].isOpen)
        assertTrue(alarms[2].isAcknowledged)
    }

    @Test
    fun `les identifiants numeriques du PSIM sont lus sans notation scientifique ni decimale`() {
        val snapshot = ResponseParser.alarms(
            """{"alarms":[{"id":12},{"id":12345678901}],"test":{"id":1767225600000,"sentAt":1767225600000}}""",
        )!!
        assertEquals(listOf("12", "12345678901"), snapshot.alarms.map { it.id })
        assertEquals("1767225600000", snapshot.test!!.id)
    }

    @Test
    fun `les entrees sans identifiant utilisable sont ignorees`() {
        val alarms = ResponseParser.alarms(
            """{"alarms":[null,5,{"title":"x"},{"id":null},{"id":"../ack"},{"id":"a b"},{"id":7.0}]}""",
        )!!.alarms
        assertEquals(listOf("7"), alarms.map { it.id })
    }

    @Test
    fun `l'essai est lu`() {
        val snapshot = ResponseParser.alarms("""{"alarms":[],"test":{"id":5,"sentAt":"1700000000000"}}""")!!
        assertEquals(TestAlert("5", 1700000000000L), snapshot.test)
        assertNull(snapshot.serverTime)
    }

    @Test
    fun `une reponse illisible n'est pas prise pour aucune alarme`() {
        for (body in listOf("", "<html></html>", "[]", "{}", """{"alarms":null}""", """{"alarms":"non"}""")) {
            assertNull("réponse $body", ResponseParser.alarms(body))
        }
    }

    @Test
    fun `me avec et sans configuration push`() {
        val me = ResponseParser.me(
            """{"deviceId":3,"label":"Téléphone d'Awa","level":2,"siteName":"Résidence",
               "push":{"projectId":"p","appId":"a","apiKey":"k","senderId":"s"}}""",
        )!!
        assertEquals("3", me.deviceId)
        assertEquals("2", me.level)
        assertEquals(PushConfig("p", "a", "k", "s"), me.push)
        assertNull(ResponseParser.me("""{"deviceId":3,"push":null}""")!!.push)
        assertNull(ResponseParser.me("""{"deviceId":3,"push":{"projectId":"p","appId":null}}""")!!.push)
        assertNull(ResponseParser.me("""{"label":"x"}"""))
    }

    @Test
    fun `l'appairage exige une cle utilisable dans un en-tete`() {
        val paired = ResponseParser.pair("""{"deviceKey":"pad_4_abc-DEF_1","deviceId":4,"label":"L","siteName":"S"}""")!!
        assertEquals("pad_4_abc-DEF_1", paired.deviceKey)
        assertEquals("4", paired.deviceId)
        assertFalse(paired.toString().contains("pad_4"))
        assertNull(ResponseParser.pair("""{"deviceId":4}"""))
        assertNull(ResponseParser.pair("""{"deviceKey":null}"""))
        assertNull(ResponseParser.pair("""{"deviceKey":"a\r\nX: y"}"""))
    }

    @Test
    fun `le message d'erreur du PSIM est extrait`() {
        assertEquals("Code expiré", ResponseParser.errorMessage("""{"error":"Code expiré"}"""))
        assertNull(ResponseParser.errorMessage("""{"error":null}"""))
        assertNull(ResponseParser.errorMessage("Bad Gateway"))
    }

    @Test
    fun `un message push est lu`() {
        val message = PushMessage.parse(
            mapOf(
                "v" to "1", "kind" to "escalated", "incidentId" to "12", "ring" to "1", "severity" to "critical",
                "title" to "Fumée", "body" to "Garage", "zone" to "Garage", "sentAt" to "1700000000000",
            ),
        )!!
        assertTrue(message.ring)
        assertFalse(message.isTest)
        assertEquals("12", message.incidentId)
        assertEquals(1700000000000L, message.sentAt)
    }

    @Test
    fun `un message push incomplet reste exploitable`() {
        val message = PushMessage.parse(
            mapOf("v" to "1", "kind" to "test", "ring" to "1", "incidentId" to "", "sentAt" to "x"),
        )!!
        assertTrue(message.isTest)
        assertNull(message.incidentId)
        assertNull(message.sentAt)
        assertFalse(PushMessage.parse(mapOf("v" to "1", "kind" to "closed", "ring" to "0"))!!.ring)
    }

    @Test
    fun `un message etranger est ignore`() {
        assertNull(PushMessage.parse(emptyMap()))
        assertNull(PushMessage.parse(mapOf("ring" to "1")))
        assertNull(PushMessage.parse(mapOf("v" to "1")))
    }

    @Test
    fun `les textes sont nettoyes et bornes`() {
        val message = PushMessage.parse(mapOf("v" to "1", "ring" to "1", "title" to "a\nb" + "c".repeat(1000)))!!
        assertTrue(message.title.startsWith("a b"))
        assertEquals(300, message.title.length)
    }
}
