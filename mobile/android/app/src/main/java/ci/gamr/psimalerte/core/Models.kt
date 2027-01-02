package ci.gamr.psimalerte.core

// Modèles du contrat d'alerte du PSIM. Kotlin pur : aucun import android.*, tout est testable sur la JVM.

/** Une alarme non close, telle que renvoyée par GET /api/alert/alarms. Les champs absents valent "" ou null. */
data class Alarm(
    val id: String,
    val severity: String,
    val title: String,
    val zone: String,
    val floor: String,
    val category: String,
    val openedAt: Long?,
    val status: String,
    val ackedAt: Long?,
    val ackedBy: String?,
    val ring: Boolean,
) {
    /** Ouverte au PSIM (un statut absent vaut « open »). [ring] faux ne dit pas qu'elle est acquittée. */
    val isOpen: Boolean get() = status.isEmpty() || status == "open"

    val isAcknowledged: Boolean get() = status == "acknowledged"
}

/** Essai de sonnerie demandé depuis le PSIM (présent 60 s dans le sondage). */
data class TestAlert(val id: String, val sentAt: Long?)

data class AlarmsSnapshot(val serverTime: Long?, val alarms: List<Alarm>, val test: TestAlert?)

/** Configuration Firebase donnée par le PSIM (aucune n'est compilée dans l'application). */
data class PushConfig(val projectId: String, val appId: String, val apiKey: String, val senderId: String)

data class MeInfo(
    val deviceId: String,
    val label: String,
    val level: String,
    val siteName: String,
    val push: PushConfig?,
    /** Relais Internet des « J'ai vu » ; null si le PSIM n'en propose pas. */
    val relay: RelayConfig? = null,
)

data class PairResponse(val deviceKey: String, val deviceId: String, val label: String, val siteName: String) {
    // La clé d'appareil ne doit jamais se retrouver dans un journal.
    override fun toString(): String = "PairResponse(deviceId=$deviceId, label=$label, siteName=$siteName)"
}

/** Un élément qui sonne tant que l'utilisateur n'a pas touché « J'ai vu ». */
data class RingItem(
    val key: String,
    val incidentId: String?,
    val title: String,
    val zone: String,
    /** « critical », « warning », ou "" si le PSIM ne le dit pas (essais). */
    val severity: String,
    /** Heure du serveur (ms epoch) du début de l'alarme. */
    val since: Long,
    /** null : à prendre en charge ; sinon pris en charge au PSIM (nom de la personne, ou "" si inconnu). */
    val handledBy: String?,
    val isTest: Boolean,
)

object RingKeys {
    /** Essai demandé par le PSIM (push et sondage confondus). */
    const val TEST = "test"

    /** Essai lancé sur le téléphone (« Tester la sonnerie »). */
    const val LOCAL_TEST = "local-test"

    fun incident(incidentId: String): String = "incident:$incidentId"
}
