package ci.gamr.psimalerte.ring

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import ci.gamr.psimalerte.data.AlertCenter
import ci.gamr.psimalerte.data.Reachability

/**
 * Service au premier plan : interroge le PSIM en boucle et fait sonner. Il reste tant que le téléphone est appairé
 * ou que quelque chose sonne. Le PSIM tient l'appareil pour injoignable après 60 s : ne jamais dépasser ce délai.
 */
class AlertService : Service() {

    private lateinit var center: AlertCenter
    private lateinit var thread: HandlerThread
    private lateinit var loop: Handler
    private val main = Handler(Looper.getMainLooper())

    // Tout ce qui suit n'est touché que sur le thread principal.
    private var lastStartId = 0
    private var stopping = false
    private var shownContent: ServiceContent? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    private val listener = object : AlertCenter.Listener {
        override fun onAlertChanged() {
            update()
        }
    }

    private val poll = object : Runnable {
        override fun run() {
            val started = SystemClock.elapsedRealtime()
            var interval = SLOW_MS
            try {
                // Appareil retiré : plus aucun sondage, mais la sonnerie est toujours entretenue.
                if (!center.status().revoked) center.sync()
                val status = center.status()
                val reachable = status.reachability == Reachability.OK || status.reachability == Reachability.UNKNOWN
                if (reachable && !status.revoked) interval = FAST_MS
            } catch (e: Exception) {
                Log.w(TAG, "Sondage interrompu", e)
            }
            main.post { update() }
            // Un seul sondage en attente, quel que soit le nombre de démarrages.
            loop.removeCallbacks(this)
            val spent = SystemClock.elapsedRealtime() - started
            loop.postDelayed(this, (interval - spent).coerceAtLeast(MIN_GAP_MS))
        }
    }

    override fun onCreate() {
        super.onCreate()
        center = AlertCenter.get(this)
        Notifications.ensureChannels(this)
        thread = HandlerThread("psim-surveillance")
        thread.start()
        loop = Handler(thread.looper)
        center.addListener(listener)
        instance = this
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        // Toujours en premier : Android tue l'application si un démarrage n'est pas suivi de startForeground.
        if (!goForeground()) {
            Ringer.refresh(this)
            stopping = true
            stopSelf(startId)
            return START_NOT_STICKY
        }
        if (stopRequested && center.ringing().isEmpty()) {
            stopping = true
            stopSelf(startId)
            return START_NOT_STICKY
        }
        stopRequested = false
        stopping = false
        if (intent?.action == ACTION_REPOST) Ringer.repost(this)
        update()
        if (!stopping) {
            loop.removeCallbacks(poll)
            loop.post(poll)
        }
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        stopping = true
        if (instance === this) instance = null
        center.removeListener(listener)
        loop.removeCallbacksAndMessages(null)
        main.removeCallbacksAndMessages(null)
        thread.quitSafely()
        releaseLocks()
        // Ce qui sonne ne dépend pas du service.
        Ringer.refresh(this)
        super.onDestroy()
    }

    private fun goForeground(): Boolean = try {
        val status = center.status()
        val content = Notifications.serviceContent(this, status, center.ringing().isNotEmpty())
        val notification = Notifications.service(this, content)
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(Notifications.SERVICE_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        } else {
            startForeground(Notifications.SERVICE_ID, notification)
        }
        shownContent = content
        true
    } catch (e: Exception) {
        Log.w(TAG, "Premier plan refusé", e)
        false
    }

    private fun update() {
        if (stopping) return
        Ringer.refresh(this)
        val status = center.status()
        val ringing = center.ringing().isNotEmpty()
        // baseUrl et non paired : un raté passager du coffre de clés ne doit pas arrêter la surveillance.
        if (status.baseUrl == null && !ringing) {
            stopping = true
            stopSelf(lastStartId)
            return
        }
        if (!status.revoked || ringing) holdLocks() else releaseLocks()
        val content = Notifications.serviceContent(this, status, ringing)
        if (content != shownContent) {
            shownContent = content
            Notifications.updateService(this, content)
        }
    }

    private fun stopIfQuiet() {
        if (!stopRequested || center.ringing().isNotEmpty()) return
        stopping = true
        stopSelf(lastStartId)
    }

    private fun holdLocks() {
        try {
            val wake = wakeLock ?: getSystemService(PowerManager::class.java)
                ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "psimalerte:surveillance")
                ?.also { it.setReferenceCounted(false) }
            wakeLock = wake
            // Échéance repoussée à chaque sondage.
            wake?.acquire(WAKE_MS)

            val wifi = wifiLock ?: (applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager)
                ?.let { manager ->
                    @Suppress("DEPRECATION")
                    manager.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "psimalerte:wifi")
                }
                ?.also { it.setReferenceCounted(false) }
            wifiLock = wifi
            if (wifi != null && !wifi.isHeld) wifi.acquire()
        } catch (e: Exception) {
            Log.w(TAG, "Verrou de veille refusé", e)
        }
    }

    private fun releaseLocks() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
            wifiLock?.let { if (it.isHeld) it.release() }
        } catch (e: Exception) {
            Log.w(TAG, "Verrou de veille non libéré", e)
        }
    }

    companion object {
        internal const val ACTION_REPOST = "ci.gamr.psimalerte.ring.REPOST"

        private const val TAG = "PsimSonnerie"
        private const val FAST_MS = 5_000L
        private const val SLOW_MS = 15_000L
        private const val MIN_GAP_MS = 1_000L
        private const val WAKE_MS = 10 * 60_000L

        @Volatile
        private var instance: AlertService? = null

        @Volatile
        private var stopRequested = false

        /** Sans danger de n'importe où, autant de fois qu'on veut. Refusé par Android : sonne quand même. */
        fun start(context: Context) {
            val app = context.applicationContext
            stopRequested = false
            try {
                app.startForegroundService(Intent(app, AlertService::class.java))
            } catch (e: Exception) {
                Log.w(TAG, "Démarrage du service refusé", e)
                Ringer.refresh(app)
            }
        }

        /**
         * Sans effet tant que quelque chose sonne. Pas de stopService() : appelé avant le startForeground() d'un
         * démarrage en cours, il ferait planter l'application.
         */
        fun stop(context: Context) {
            stopRequested = true
            Handler(context.applicationContext.mainLooper).post { instance?.stopIfQuiet() }
        }
    }
}
