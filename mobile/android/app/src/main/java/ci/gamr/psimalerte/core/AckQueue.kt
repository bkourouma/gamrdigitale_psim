package ci.gamr.psimalerte.core

import org.json.JSONArray
import org.json.JSONObject

/** Que faire d'un acquittement après la réponse du PSIM. */
enum class AckDecision { REMOVE, RETRY, UNAUTHORIZED }

object AckPolicy {
    /** [status] : code HTTP, ou null sans réponse (réseau, certificat, réponse illisible). */
    fun decide(status: Int?): AckDecision = when (status) {
        null -> AckDecision.RETRY
        // Appareil suspendu ou retiré : rien ne prouve que c'est définitif, l'entrée reste en file.
        401 -> AckDecision.UNAUTHORIZED
        // Succès, alarme close (404), ou refus (409 : déjà acquittée, ou relancée depuis « J'ai vu »).
        in 200..299, 404, 409 -> AckDecision.REMOVE
        else -> AckDecision.RETRY
    }

    /** Vrai si le PSIM a pris la confirmation, ou n'a plus rien à en faire (alarme close). Un 409 est un refus. */
    fun received(status: Int?): Boolean = status != null && (status in 200..299 || status == 404)

    /** Le PSIM a répondu, mais par une erreur qui laisse l'acquittement en attente : le délai de resonnerie court. */
    fun answeredError(status: Int?): Boolean =
        status != null && status >= 400 && decide(status) == AckDecision.RETRY

    /**
     * Le relais Internet prend le relais d'un PSIM muet ou en panne, pas d'un PSIM qui refuse la demande. Une
     * redirection (portail captif) n'est pas une réponse du PSIM.
     */
    fun mayRelay(status: Int?): Boolean =
        status == null || status == 429 || status in 300..399 || status !in 200..499
}

/** Corps de l'envoi direct d'un « J'ai vu ». */
object AckRequest {
    /** Même « ts » que celui signé pour le relais : le PSIM refuse une confirmation antérieure à une relance. */
    fun body(ack: PendingAck): String = JSONObject().put("ts", ack.ackedAt).toString()
}

/**
 * Un « J'ai vu » en file. [seq] distingue un acquittement remis en file après avoir été annulé par une nouvelle
 * alerte. [ackedAt] (heure serveur estimée du clic) est le « ts » envoyé au PSIM et signé pour le relais : il ne
 * change pas d'un essai à l'autre, pour que la même confirmation soit toujours reçue. [relayedAt] (heure serveur
 * estimée) : le relais l'a acceptée. [relayRefused] : le relais l'a refusée, seul l'envoi direct reste. [failedAt]
 * (heure serveur estimée) : première réponse en erreur du PSIM à l'envoi direct.
 */
data class PendingAck(
    val incidentId: String,
    val seq: Long,
    val ackedAt: Long = 0L,
    val relayedAt: Long? = null,
    val relayRefused: Boolean = false,
    val failedAt: Long? = null,
)

/** File des « J'ai vu » à envoyer au PSIM. Non protégée contre les accès concurrents : l'appelant synchronise. */
class AckQueue {
    private val items = LinkedHashMap<String, PendingAck>()
    private var nextSeq = 1L

    val size: Int get() = items.size

    /** Ceux qui ne sont partis ni au PSIM ni au relais. */
    val untransmittedCount: Int get() = items.values.count { it.relayedAt == null }

    fun ids(): Set<String> = LinkedHashSet(items.keys)

    fun untransmittedIds(): Set<String> =
        items.values.filter { it.relayedAt == null }.mapTo(LinkedHashSet()) { it.incidentId }

    fun pending(): List<PendingAck> = items.values.toList()

    fun contains(ack: PendingAck): Boolean = current(ack) != null

    /**
     * Ajoute sans doublon ; au-delà de [MAX], les plus anciens sont abandonnés. Un nouveau « J'ai vu » remplace une
     * entrée déjà confiée au relais (ou refusée par lui, ou par le PSIM) : il doit repartir avec sa propre heure.
     */
    fun add(incidentIds: Collection<String>, ackedAt: Long = 0L) {
        for (id in incidentIds) {
            val old = items[id]
            if (old == null || old.relayedAt != null || old.relayRefused || old.failedAt != null) {
                items.remove(id)
                items[id] = PendingAck(id, nextSeq++, ackedAt)
            }
        }
        while (items.size > MAX) items.remove(items.keys.first())
    }

    /** Annule un envoi : l'incident sonne de nouveau, il ne faut pas l'acquitter à la place de l'utilisateur. */
    fun drop(incidentId: String): Boolean = items.remove(incidentId) != null

    /** Applique la réponse reçue du PSIM pour [ack] ; vrai si la file a changé. */
    fun apply(ack: PendingAck, decision: AckDecision): Boolean {
        if (decision != AckDecision.REMOVE || !contains(ack)) return false
        items.remove(ack.incidentId)
        return true
    }

    /** Vrai s'il faut (encore) proposer [ack] au relais ; au-delà de 24 h le PSIM ne l'accepterait plus. */
    fun canRelay(ack: PendingAck, now: Long): Boolean {
        val item = current(ack) ?: return false
        return item.relayedAt == null && !item.relayRefused && now - item.ackedAt < RELAY_MAX_AGE_MS
    }

    /** Le relais a accepté [ack] ; l'entrée reste en file pour l'envoi direct. Vrai si la file a changé. */
    fun markRelayed(ack: PendingAck, now: Long): Boolean {
        val item = current(ack) ?: return false
        items[item.incidentId] = item.copy(relayedAt = now)
        return true
    }

    /** Le relais refuse [ack] : ne plus le lui proposer. Vrai si la file a changé. */
    fun refuseRelay(ack: PendingAck): Boolean {
        val item = current(ack) ?: return false
        items[item.incidentId] = item.copy(relayRefused = true)
        return true
    }

    /** Note la première réponse en erreur du PSIM à [ack]. Vrai si la file a changé. */
    fun fail(ack: PendingAck, now: Long): Boolean {
        val item = current(ack) ?: return false
        if (item.failedAt != null) return false
        items[item.incidentId] = item.copy(failedAt = now)
        return true
    }

    /** Abandonne les entrées relayées dont le « J'ai vu » a 24 h. Vrai si la file a changé. */
    fun expire(now: Long): Boolean =
        items.values.removeAll { it.relayedAt != null && now - it.ackedAt >= RELAY_MAX_AGE_MS }

    /**
     * Confronte un sondage réussi aux entrées telles qu'elles étaient quand il a été demandé ([candidates]).
     *
     * L'alarme n'est plus ouverte : une entrée relayée, ou refusée par une erreur, est retirée (le PSIM n'attend plus
     * rien) ; une entrée jamais tentée ou sans réponse reste en file pour l'envoi direct. Ouverte sans sonnerie : ce
     * n'est pas un acquittement, l'entrée reste. Elle sonne encore : une entrée relayée a [RELAY_GRACE_MS] depuis le
     * dépôt ; une entrée non transmise, quelle qu'en soit la raison, [ERROR_GRACE_MS] depuis la première erreur, ou à
     * défaut depuis le « J'ai vu ». Passé ce délai l'entrée est retirée (un envoi tardif acquitterait peut-être une
     * alerte que personne n'a vue) et l'identifiant est renvoyé, à faire sonner de nouveau. Sans sondage réussi (PSIM
     * hors d'atteinte), rien ne change.
     */
    fun reconcile(candidates: List<PendingAck>, alarms: List<Alarm>, now: Long): List<String> {
        val listed = alarms.associateBy { it.id }
        val ringAgain = ArrayList<String>()
        for (candidate in candidates) {
            val item = current(candidate) ?: continue
            val alarm = listed[item.incidentId]
            if (alarm == null || !alarm.isOpen) {
                if (candidate.relayedAt != null || candidate.failedAt != null) items.remove(item.incidentId)
                continue
            }
            if (!alarm.ring) continue
            val failedAt = item.failedAt
            val relayedAt = item.relayedAt
            val since = failedAt ?: relayedAt ?: item.ackedAt
            val grace = if (failedAt == null && relayedAt != null) RELAY_GRACE_MS else ERROR_GRACE_MS
            // Valeur absolue : l'heure serveur n'est qu'estimée, elle peut précéder de peu le repère.
            if (Math.abs(now - since) < grace) continue
            items.remove(item.incidentId)
            ringAgain.add(item.incidentId)
        }
        return ringAgain
    }

    /** Retire les entrées des incidents qui sonnent : l'ancien « J'ai vu » ne doit pas les acquitter. */
    fun dropRinging(incidentIds: Collection<String>): Boolean =
        items.values.removeAll { it.incidentId in incidentIds }

    fun toJson(): String {
        val array = JSONArray()
        for (item in items.values) {
            array.put(
                JSONObject()
                    .put("id", item.incidentId)
                    .put("at", item.ackedAt)
                    .put("relayedAt", item.relayedAt ?: JSONObject.NULL)
                    .put("refused", item.relayRefused)
                    .put("failedAt", item.failedAt ?: JSONObject.NULL),
            )
        }
        return array.toString()
    }

    private fun current(ack: PendingAck): PendingAck? = items[ack.incidentId]?.takeIf { it.seq == ack.seq }

    companion object {
        const val MAX = 200
        const val RELAY_MAX_AGE_MS = 24L * 60 * 60 * 1000

        /** Temps laissé au PSIM pour relever le relais (il le fait toutes les quelques secondes). */
        const val RELAY_GRACE_MS = 60_000L

        /** Temps laissé à un « J'ai vu » non transmis, le PSIM répondant au sondage, avant de faire sonner de nouveau. */
        const val ERROR_GRACE_MS = 2L * 60 * 1000

        fun fromJson(json: String?): AckQueue {
            val queue = AckQueue()
            if (json.isNullOrBlank()) return queue
            try {
                val array = JSONArray(json)
                for (index in 0 until array.length()) {
                    val raw = array.opt(index)
                    val saved = raw as? JSONObject
                    val id = safeId(if (saved != null) saved.text("id") else raw as? String) ?: continue
                    queue.items[id] = PendingAck(
                        incidentId = id,
                        seq = queue.nextSeq++,
                        ackedAt = saved?.long("at") ?: 0L,
                        relayedAt = saved?.long("relayedAt"),
                        relayRefused = saved?.bool("refused") ?: false,
                        failedAt = saved?.long("failedAt"),
                    )
                }
                while (queue.items.size > MAX) queue.items.remove(queue.items.keys.first())
            } catch (e: Exception) {
                // Sauvegarde abîmée : on garde ce qui a pu être relu.
            }
            return queue
        }
    }
}
