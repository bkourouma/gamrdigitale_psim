package ci.gamr.psimalerte

import android.app.Application
import ci.gamr.psimalerte.data.AlertCenter

class PsimApp : Application() {
    override fun onCreate() {
        super.onCreate()
        // Avant tout message FCM : un processus réveillé par le push doit retrouver sa configuration Firebase.
        AlertCenter.get(this).restorePush()
    }
}
