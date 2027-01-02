package ci.gamr.psimalerte.push

import android.util.Log
import ci.gamr.psimalerte.data.AlertCenter
import ci.gamr.psimalerte.data.PushOutcome
import ci.gamr.psimalerte.ring.AlertService
import ci.gamr.psimalerte.ring.Notifications
import ci.gamr.psimalerte.ring.Ringer
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/** Messages FCM « data » du PSIM : ils réveillent le téléphone quand le sondage est endormi. */
class PsimMessagingService : FirebaseMessagingService() {

    override fun onMessageReceived(message: RemoteMessage) {
        try {
            when (val outcome = AlertCenter.get(this).handlePush(message.data)) {
                is PushOutcome.Ring -> {
                    // Sonner d'abord depuis ce processus : le démarrage du service peut tarder ou être refusé.
                    Ringer.refresh(this)
                    AlertService.start(this)
                }
                is PushOutcome.Info -> Notifications.showInfo(this, outcome.title, outcome.body)
                is PushOutcome.Ignored -> Unit
            }
        } catch (e: Exception) {
            Log.w("PsimSonnerie", "Message push non traité", e)
        }
    }

    override fun onNewToken(token: String) {
        AlertCenter.get(this).onNewPushToken(token)
    }
}
