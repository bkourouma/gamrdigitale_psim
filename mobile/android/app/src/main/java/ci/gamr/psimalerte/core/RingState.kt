package ci.gamr.psimalerte.core

import org.json.JSONArray
import org.json.JSONObject

/** Effet d'un message push : [rings] vrai s'il fait sonner, [incidentId] l'incident concerné. */
data class PushEffect(val rings: Boolean, val incidentId: String? = null)

/**
 * Décision « sonner ou se taire ». Non protégé contre les accès concurrents : l'appelant synchronise.
 *
 * Règles :
 *  R1 sondage : une alarme ring=true non tue sonne.
 *  R2 ce qui sonne continue jusqu'à « J'ai vu » ; il n'est marqué pris en charge que si le sondage ne le liste plus ou
 *     le donne « acknowledged ». ring=false seul ne veut jamais dire acquitté.
 *  R3 « J'ai vu » : retire, mémorise « tu » à l'heure du serveur, renvoie les incidents à acquitter.
 *  R4 un incident tu est oublié quand le sondage ne le donne plus à sonner et qu'aucun acquittement n'attend.
 *  R5 push ring=1 : sonne, sauf si l'incident a été tu à une heure >= sentAt.
 *  R6 push ring=0 : ne change rien.
 *  R7 essai du PSIM : une seule clé, qu'il vienne du push ou du sondage.
 *  R8 essai local.
 *  R9 un incident vu à ring=false au sondage, ou dont le PSIM a accepté l'acquittement (ou l'a dit clos, 404), puis
 *     donné ring=true sonne, même tu : c'est une nouvelle sonnerie.
 */
class RingState {
    /** [alertedAt] : heure serveur de la dernière alerte (push ou première vue au sondage). */
    private class Entry(var item: RingItem, var alertedAt: Long)

    private val entries = LinkedHashMap<String, Entry>()

    // Incidents tus que le sondage ne doit pas refaire sonner (R1, R4).
    private val quiet = LinkedHashSet<String>()

    // Clé -> heure serveur du dernier « J'ai vu », pour écarter les push anciens (R5, R7). Gardé après l'oubli R4 :
    // un push retardé d'une alarme déjà vue ne doit pas refaire sonner.
    private val seen = LinkedHashMap<String, Long>()

    // Incidents vus à ring=false au dernier sondage, et acquittements acceptés qu'aucun sondage n'a encore suivis (R9).
    private val silent = LinkedHashSet<String>()
    private val confirmed = LinkedHashSet<String>()
    private var seenTestId: String? = null
    private var clockOffset = 0L
    private var offsetKnown = false

    /** Heure du serveur estimée à partir de celle du téléphone. */
    fun serverNow(localNow: Long): Long = localNow + clockOffset

    /** Ce qui sonne : alarmes réelles d'abord, critiques d'abord, puis les plus anciennes. */
    fun ringing(): List<RingItem> = entries.values
        .map { it.item }
        .sortedWith(compareBy<RingItem>({ it.isTest }, { it.severity != "critical" }, { it.since }, { it.key }))

    /** Heure serveur de la dernière alerte de l'élément [key] ; null s'il ne sonne pas. */
    fun alertedAt(key: String): Long? = entries[key]?.alertedAt

    /** Acquittements acceptés par le PSIM, à relever avant de demander les alarmes. */
    fun confirmedIds(): Set<String> = LinkedHashSet(confirmed)

    /**
     * Applique un sondage réussi. [localNow] est l'heure du téléphone au milieu de la requête,
     * [pendingAcks] les incidents dont l'acquittement n'est pas encore parti, [confirmedBefore] ceux que le PSIM avait
     * acceptés avant la demande (une réponse partie plus tôt ne dit rien de ce qui a suivi).
     */
    fun onPoll(
        snapshot: AlarmsSnapshot,
        localNow: Long,
        pendingAcks: Set<String>,
        confirmedBefore: Set<String> = emptySet(),
    ) {
        val serverTime = snapshot.serverTime?.takeIf { it > 0 }
        if (serverTime != null) {
            val offset = serverTime - localNow
            // Hystérésis : la latence du réseau ne doit pas réécrire le décalage à chaque sondage.
            if (!offsetKnown || Math.abs(offset - clockOffset) > OFFSET_TOLERANCE_MS) clockOffset = offset
            offsetKnown = true
        }
        val snapshotTime = serverTime ?: serverNow(localNow)
        val listed = snapshot.alarms.associateBy { it.id }
        // Un push ou un « J'ai vu » arrivé pendant la demande a retiré l'incident : son acceptation ne compte plus.
        val accepted = confirmedBefore.filterTo(HashSet<String>()) { it in confirmed }

        for (entry in entries.values) {
            val id = entry.item.incidentId ?: continue
            val alarm = listed[id]
            if (alarm != null && alarm.ring) {
                entry.item = merged(entry.item, alarm.title, alarm.zone, alarm.severity, null)
                if (id in silent || id in accepted) entry.alertedAt = maxOf(entry.alertedAt, snapshotTime)
            } else if (snapshotTime >= entry.alertedAt) {
                // Un sondage plus vieux que le push ne dit rien de cette alerte : on ne la croit pas prise en charge.
                val handled = alarm == null || alarm.isAcknowledged
                entry.item = merged(
                    entry.item,
                    alarm?.title.orEmpty(),
                    alarm?.zone.orEmpty(),
                    alarm?.severity.orEmpty(),
                    // Le nom déjà connu est gardé quand l'incident, clos, sort ensuite de la liste.
                    if (handled) alarm?.ackedBy ?: entry.item.handledBy ?: "" else null,
                )
            }
        }

        for (alarm in snapshot.alarms) {
            if (!alarm.ring) continue
            if (alarm.id in silent || alarm.id in accepted) quiet.remove(alarm.id)
            if (alarm.id in quiet) continue
            val key = RingKeys.incident(alarm.id)
            if (key in entries) continue
            val since = alarm.openedAt?.takeIf { it > 0 } ?: snapshotTime
            entries[key] = Entry(
                RingItem(
                    key, alarm.id, alarm.title.ifEmpty { DEFAULT_TITLE }, alarm.zone, alarm.severity,
                    since, null, false,
                ),
                snapshotTime,
            )
        }

        quiet.removeAll { it !in pendingAcks && listed[it]?.ring != true }

        silent.retainAll(listed.keys)
        for (alarm in snapshot.alarms) {
            if (alarm.ring) {
                silent.remove(alarm.id)
            } else {
                // Une réponse plus vieille que le dernier push ou « J'ai vu » ne prépare pas une nouvelle sonnerie.
                val key = RingKeys.incident(alarm.id)
                val latest = maxOf(seen[key] ?: 0L, entries[key]?.alertedAt ?: 0L)
                if (snapshotTime >= latest) silent.add(alarm.id)
            }
        }
        confirmed.removeAll(accepted)

        val test = snapshot.test
        if (test != null && test.id != seenTestId) {
            seenTestId = test.id
            val mark = seen[RingKeys.TEST]
            val sentAt = test.sentAt
            if ((mark == null || sentAt == null || sentAt > mark) && RingKeys.TEST !in entries) {
                val since = sentAt ?: snapshotTime
                entries[RingKeys.TEST] = Entry(
                    RingItem(RingKeys.TEST, null, TEST_TITLE, "", "", since, null, true),
                    since,
                )
            }
        }
        prune(serverNow(localNow))
    }

    fun onPush(message: PushMessage, localNow: Long): PushEffect {
        if (!message.ring) return PushEffect(false)
        val isTest = message.isTest
        val id = if (isTest) null else message.incidentId
        val key = when {
            isTest -> RingKeys.TEST
            id != null -> RingKeys.incident(id)
            else -> "push:" + message.kind
        }
        val sentAt = message.sentAt
        val mark = seen[key]
        if (sentAt != null && mark != null && mark >= sentAt) return PushEffect(false)

        val at = sentAt ?: serverNow(localNow)
        val existing = entries[key]
        if (existing == null) {
            val title = message.title.ifEmpty { if (isTest) TEST_TITLE else DEFAULT_TITLE }
            entries[key] = Entry(
                RingItem(key, id, title, message.zone, message.severity, at, null, isTest),
                at,
            )
        } else if (at >= existing.alertedAt) {
            existing.item = merged(existing.item, message.title, message.zone, message.severity, null)
            existing.alertedAt = at
        }
        if (id != null) {
            quiet.remove(id)
            silent.remove(id)
            confirmed.remove(id)
        }
        return PushEffect(true, id)
    }

    /**
     * « J'ai vu ». Renvoie les incidents à acquitter au PSIM : ni les essais, ni ce qui est déjà pris en charge
     * (ceux-là ne sont pas non plus tus pour le sondage : une réouverture doit sonner).
     */
    fun acknowledge(keys: Collection<String>, localNow: Long): List<String> {
        val acks = ArrayList<String>()
        for (key in keys.toList()) {
            val entry = entries.remove(key) ?: continue
            if (key == RingKeys.LOCAL_TEST) continue
            // Sans décalage connu, l'horloge du téléphone n'est pas fiable : une montre en avance ferait taire les
            // push suivants. On se limite alors à l'heure serveur de l'alerte vue.
            val mark = if (offsetKnown) maxOf(serverNow(localNow), entry.alertedAt) else entry.alertedAt
            val previous = seen.remove(key) ?: 0L
            seen[key] = maxOf(previous, mark)
            val id = entry.item.incidentId
            if (!entry.item.isTest && id != null && entry.item.handledBy == null) {
                quiet.add(id)
                silent.remove(id)
                confirmed.remove(id)
                acks.add(id)
            }
        }
        prune(serverNow(localNow))
        return acks
    }

    /** Le « J'ai vu » n'a pas pris au PSIM : le prochain sondage qui donne l'incident à sonner le fait sonner. */
    fun unmute(incidentId: String) {
        quiet.remove(incidentId)
    }

    /** Le PSIM a accepté le « J'ai vu » (ou dit l'alarme close) : un ring=true demandé après ce point est une nouvelle alerte (R9). */
    fun confirm(incidentId: String) {
        confirmed.add(incidentId)
    }

    fun startLocalTest(localNow: Long) {
        if (RingKeys.LOCAL_TEST in entries) return
        val now = serverNow(localNow)
        entries[RingKeys.LOCAL_TEST] = Entry(
            RingItem(RingKeys.LOCAL_TEST, null, TEST_TITLE, "", "", now, null, true),
            now,
        )
    }

    private fun merged(item: RingItem, title: String, zone: String, severity: String, handledBy: String?): RingItem =
        item.copy(
            title = title.ifEmpty { item.title },
            zone = zone.ifEmpty { item.zone },
            severity = severity.ifEmpty { item.severity },
            handledBy = handledBy,
        )

    private fun prune(serverNow: Long) {
        if (offsetKnown) seen.entries.removeAll { it.value < serverNow - SEEN_RETENTION_MS }
        while (seen.size > MAX_MEMORY) seen.remove(seen.keys.first())
        while (quiet.size > MAX_MEMORY) quiet.remove(quiet.first())
        while (silent.size > MAX_MEMORY) silent.remove(silent.first())
        while (confirmed.size > MAX_MEMORY) confirmed.remove(confirmed.first())
    }

    fun toJson(): String {
        val items = JSONArray()
        for (entry in entries.values) {
            val item = entry.item
            items.put(
                JSONObject()
                    .put("key", item.key)
                    .put("incidentId", item.incidentId ?: JSONObject.NULL)
                    .put("title", item.title)
                    .put("zone", item.zone)
                    .put("severity", item.severity)
                    .put("since", item.since)
                    .put("handledBy", item.handledBy ?: JSONObject.NULL)
                    .put("test", item.isTest)
                    .put("alertedAt", entry.alertedAt),
            )
        }
        val quietArray = JSONArray()
        for (id in quiet) quietArray.put(id)
        val silentArray = JSONArray()
        for (id in silent) silentArray.put(id)
        val confirmedArray = JSONArray()
        for (id in confirmed) confirmedArray.put(id)
        val seenObject = JSONObject()
        for ((key, at) in seen) seenObject.put(key, at)
        return JSONObject()
            .put("items", items)
            .put("quiet", quietArray)
            .put("silent", silentArray)
            .put("confirmed", confirmedArray)
            .put("seen", seenObject)
            .put("seenTestId", seenTestId ?: JSONObject.NULL)
            .put("offset", clockOffset)
            .put("offsetKnown", offsetKnown)
            .toString()
    }

    companion object {
        private const val DEFAULT_TITLE = "Alarme"
        private const val TEST_TITLE = "Essai de sonnerie"
        private const val OFFSET_TOLERANCE_MS = 2_000L
        private const val SEEN_RETENTION_MS = 48L * 60 * 60 * 1000
        private const val MAX_MEMORY = 500

        /** État enregistré ; vide si la sauvegarde est absente ou illisible. */
        fun fromJson(json: String?): RingState {
            val state = RingState()
            if (json.isNullOrBlank()) return state
            try {
                val root = JSONObject(json)
                val items = root.optJSONArray("items") ?: JSONArray()
                for (index in 0 until items.length()) {
                    val saved = items.optJSONObject(index) ?: continue
                    val key = saved.text("key") ?: continue
                    val since = saved.long("since") ?: 0L
                    val item = RingItem(
                        key = key,
                        incidentId = saved.text("incidentId"),
                        title = saved.text("title").orEmpty(),
                        zone = saved.text("zone").orEmpty(),
                        severity = saved.text("severity").orEmpty(),
                        since = since,
                        handledBy = saved.text("handledBy"),
                        isTest = saved.bool("test") ?: false,
                    )
                    state.entries[key] = Entry(item, saved.long("alertedAt") ?: since)
                }
                readIds(root, "quiet", state.quiet)
                readIds(root, "silent", state.silent)
                readIds(root, "confirmed", state.confirmed)
                val seen = root.optJSONObject("seen") ?: JSONObject()
                val keys = seen.keys()
                while (keys.hasNext()) {
                    val key = keys.next() as String
                    state.seen[key] = seen.long(key) ?: continue
                }
                state.seenTestId = root.text("seenTestId")
                state.clockOffset = root.long("offset") ?: 0L
                state.offsetKnown = root.bool("offsetKnown") ?: false
            } catch (e: Exception) {
                // Sauvegarde abîmée : on garde ce qui a pu être relu.
            }
            return state
        }

        private fun readIds(root: JSONObject, name: String, into: MutableSet<String>) {
            val array = root.optJSONArray(name) ?: return
            for (index in 0 until array.length()) into.add(array.opt(index) as? String ?: continue)
        }
    }
}
