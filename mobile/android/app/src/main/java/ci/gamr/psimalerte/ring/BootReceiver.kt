package ci.gamr.psimalerte.ring

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import ci.gamr.psimalerte.data.AlertCenter

/** Reprend la surveillance après un redémarrage du téléphone ou une mise à jour de l'application. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        // Récepteur exporté : on ne répond qu'aux deux annonces du système.
        val action = intent.action
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        try {
            val center = AlertCenter.get(context)
            if (center.status().baseUrl != null || center.ringing().isNotEmpty()) AlertService.start(context)
        } catch (e: Exception) {
            Log.w("PsimSonnerie", "Reprise au démarrage impossible", e)
        }
    }
}
