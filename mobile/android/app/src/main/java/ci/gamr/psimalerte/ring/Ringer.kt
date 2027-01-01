package ci.gamr.psimalerte.ring

import android.content.Context
import android.os.PowerManager
import android.util.Log
import ci.gamr.psimalerte.core.RingItem
import ci.gamr.psimalerte.data.AlertCenter

/**
 * Met la sirène, la vibration et la notification d'alarme en accord avec AlertCenter.ringing(). Unique pour le
 * processus et indépendant du service : il fait sonner même si Android a refusé de démarrer celui-ci, et se tait
 * dès que l'alarme est acquittée, d'où que vienne le « J'ai vu ».
 */
internal object Ringer {
    private const val TAG = "PsimSonnerie"
    private const val WAKE_MS = 10 * 60_000L

    private val lock = Any()
    private var listener: AlertCenter.Listener? = null
    private var wakeLock: PowerManager.WakeLock? = null

    // Ce que montre la notification publiée.
    private var shownKeys: Set<String> = emptySet()
    private var unhandledKeys: Set<String> = emptySet()
    private var signature: String? = null
    private var silenced = false

    /** Appelable de tout thread, aussi souvent qu'on veut. */
    fun refresh(context: Context) {
        val app = context.applicationContext
        synchronized(lock) {
            try {
                val center = AlertCenter.get(app)
                observe(app, center)
                val items = center.ringing()
                if (items.isEmpty()) silence(app) else ring(app, items)
            } catch (e: Exception) {
                Log.w(TAG, "Sonnerie non mise à jour", e)
            }
        }
    }

    /** Appelé par le chien de garde de la sirène : le processeur doit rester éveillé, même sans service. */
    fun sustain(context: Context) {
        synchronized(lock) {
            if (silenced) return
            try {
                keepAwake(context.applicationContext)
            } catch (e: Exception) {
                Log.w(TAG, "Verrou de veille refusé", e)
            }
        }
    }

    /** La notification d'alarme a été balayée : la remettre. */
    fun repost(context: Context) {
        synchronized(lock) { signature = null }
        refresh(context)
    }

    private fun observe(app: Context, center: AlertCenter) {
        if (listener != null) return
        val created = object : AlertCenter.Listener {
            override fun onAlertChanged() {
                refresh(app)
            }
        }
        center.addListener(created)
        listener = created
    }

    private fun ring(app: Context, items: List<RingItem>) {
        silenced = false
        keepAwake(app)
        Siren.start(app)
        val keys = items.map { it.key }.toSet()
        val unhandled = items.filter { it.handledBy == null }.map { it.key }.toSet()
        // Alarme nouvelle, ou de nouveau à traiter.
        val realert = !shownKeys.containsAll(keys) || !unhandledKeys.containsAll(unhandled)
        val next = items.joinToString("\n") { "${it.key}|${it.title}|${it.zone}|${it.severity}|${it.handledBy}" }
        if (realert || next != signature || !Notifications.isAlarmShown(app)) {
            Notifications.showAlarm(app, items, realert)
        }
        shownKeys = keys
        unhandledKeys = unhandled
        signature = next
    }

    private fun silence(app: Context) {
        Siren.stop(app)
        wakeLock?.let { if (it.isHeld) it.release() }
        // Une seule fois, y compris au premier passage : une notification a pu survivre à l'ancien processus.
        if (!silenced) Notifications.cancelAlarm(app)
        silenced = true
        shownKeys = emptySet()
        unhandledKeys = emptySet()
        signature = null
    }

    private fun keepAwake(app: Context) {
        val held = wakeLock ?: app.getSystemService(PowerManager::class.java)
            ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "psimalerte:sonnerie")
            ?.also { it.setReferenceCounted(false) }
        wakeLock = held
        // Chaque appel repousse l'échéance.
        held?.acquire(WAKE_MS)
    }
}
