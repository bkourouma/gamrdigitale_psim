package ci.gamr.psimalerte.ring

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.util.Log
import ci.gamr.psimalerte.data.AlertCenter

/**
 * Chien de garde : relance la surveillance si Android a tué le service. L'échéance est repoussée à chaque sondage :
 * elle n'est donc atteinte que si plus rien ne sonde.
 */
class WatchdogReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        try {
            // Clé illisible et suspension comprises : seule la dissociation arrête le chien de garde.
            if (AlertCenter.get(context).status().baseUrl == null) return
            // Réarmer d'abord : un démarrage qui échoue sera retenté.
            arm(context)
            AlertService.start(context)
        } catch (e: Exception) {
            Log.w(TAG, "Relance de la surveillance impossible", e)
        }
    }

    companion object {
        private const val TAG = "PsimSonnerie"
        private const val DELAY_MS = 3 * 60_000L
        private const val REQUEST = 6

        /** Remplace l'échéance précédente. */
        internal fun arm(context: Context) {
            try {
                val app = context.applicationContext
                app.getSystemService(AlarmManager::class.java)?.setAndAllowWhileIdle(
                    AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    SystemClock.elapsedRealtime() + DELAY_MS,
                    pending(app),
                )
            } catch (e: Exception) {
                Log.w(TAG, "Chien de garde non armé", e)
            }
        }

        internal fun cancel(context: Context) {
            try {
                val app = context.applicationContext
                app.getSystemService(AlarmManager::class.java)?.cancel(pending(app))
            } catch (e: Exception) {
                Log.w(TAG, "Chien de garde non annulé", e)
            }
        }

        private fun pending(context: Context): PendingIntent = PendingIntent.getBroadcast(
            context,
            REQUEST,
            Intent(context, WatchdogReceiver::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }
}
