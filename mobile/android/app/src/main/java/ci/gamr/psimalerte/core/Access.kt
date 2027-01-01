package ci.gamr.psimalerte.core

// Accès de l'appareil au PSIM. Kotlin pur : aucun import android.*.

/**
 * Un 401 n'est pas définitif : le PSIM le répond aussi à un appareil seulement suspendu, qu'un administrateur peut
 * réactiver. Le drapeau ne sert qu'à l'affichage et à la cadence ; il n'écarte ni push ni appel.
 */
object AccessPolicy {
    /**
     * Nouvel état après une réponse du PSIM à un appel authentifié. [status] : code HTTP, ou null sans réponse
     * exploitable (réseau, certificat, réponse illisible). Seul un succès lève la suspension.
     */
    fun suspendedAfter(suspended: Boolean, status: Int?): Boolean = when (status) {
        401 -> true
        in 200..299 -> false
        else -> suspended
    }
}

/** Cadence du sondage. Le PSIM tient l'appareil pour injoignable après 60 s : rester nettement en dessous. */
object PollPolicy {
    const val FAST_MS = 5_000L
    const val SLOW_MS = 15_000L
    const val SUSPENDED_MS = 30_000L

    fun interval(suspended: Boolean, reachable: Boolean): Long = when {
        suspended -> SUSPENDED_MS
        reachable -> FAST_MS
        else -> SLOW_MS
    }
}
