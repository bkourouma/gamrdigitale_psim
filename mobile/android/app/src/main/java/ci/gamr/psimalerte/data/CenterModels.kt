package ci.gamr.psimalerte.data

import ci.gamr.psimalerte.core.AckReport

// Résultats typés de AlertCenter : les écrans font les libellés.

/** Dernier état connu de la liaison avec le PSIM. */
enum class Reachability { UNKNOWN, OK, UNREACHABLE, BAD_CERTIFICATE }

/** READY : le PSIM a reçu le jeton push. UNAVAILABLE : configuré mais pas (encore) en service. */
enum class PushState { NOT_CONFIGURED, READY, UNAVAILABLE }

data class CenterStatus(
    val paired: Boolean,
    /** Le PSIM refuse l'appareil (401) : suspendu ou retiré. La surveillance continue au ralenti. */
    val suspended: Boolean,
    val baseUrl: String?,
    val siteName: String?,
    val label: String?,
    val reachability: Reachability,
    /** Heure du téléphone (ms epoch) du dernier sondage réussi ; null si jamais. */
    val lastContactAt: Long?,
    /** « J'ai vu » qui ne sont partis ni au PSIM ni au relais Internet. */
    val pendingAcks: Int,
    val pushState: PushState,
    /** Sort du dernier « J'ai vu » ; null avant le premier. */
    val lastAck: AckReport? = null,
    /** Appairage enregistré mais clé d'appareil illisible (coffre Android) : plus aucun sondage possible. */
    val keyUnreadable: Boolean = false,
)

sealed class PairOutcome {
    object Success : PairOutcome()
    object InvalidAddress : PairOutcome()
    object InvalidCode : PairOutcome()

    /** Refus du PSIM (code inconnu, expiré, déjà utilisé) ; [message] : son texte, s'il en donne un. */
    data class Refused(val message: String?) : PairOutcome()
    object TooManyAttempts : PairOutcome()
    object CertificateNotTrusted : PairOutcome()
    object Unreachable : PairOutcome()
    data class ServerError(val message: String?) : PairOutcome()
}

sealed class PushOutcome {
    /** Quelque chose sonne : lancer la sonnerie (AlertCenter.ringing() dit quoi). */
    object Ring : PushOutcome()

    /** Simple notification. */
    data class Info(val title: String, val body: String) : PushOutcome()
    object Ignored : PushOutcome()
}
