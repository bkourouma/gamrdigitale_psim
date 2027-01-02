package ci.gamr.psimalerte.core

import org.json.JSONObject

/** Où en est le dernier « J'ai vu » : pas encore transmis, reçu par le PSIM, ou déposé au relais Internet. */
enum class AckChannel { PENDING, PSIM, INTERNET }

/** [at] : heure du téléphone (ms epoch) de ce dernier changement. */
data class AckReport(val channel: AckChannel, val at: Long) {
    fun toJson(): String = JSONObject().put("channel", channel.name).put("at", at).toString()

    companion object {
        /** Après un envoi réussi par [channel] : « en attente » tant qu'un autre acquittement n'est pas transmis. */
        fun sent(previous: AckReport?, channel: AckChannel, untransmitted: Int, now: Long): AckReport = when {
            untransmitted == 0 -> AckReport(channel, now)
            previous != null && previous.channel == AckChannel.PENDING -> previous
            else -> AckReport(AckChannel.PENDING, now)
        }

        /** Après un abandon sans envoi : ne pas rester « en attente » quand plus rien n'attend, ni dire « transmis ». */
        fun dropped(previous: AckReport?, untransmitted: Int): AckReport? =
            if (previous?.channel == AckChannel.PENDING && untransmitted == 0) null else previous

        fun fromJson(json: String?): AckReport? {
            if (json.isNullOrBlank()) return null
            return try {
                val root = JSONObject(json)
                val name = root.text("channel")
                val channel = AckChannel.values().firstOrNull { it.name == name }
                val at = root.long("at")
                if (channel == null || at == null) null else AckReport(channel, at)
            } catch (e: Exception) {
                null
            }
        }
    }
}
