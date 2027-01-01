package ci.gamr.psimalerte.ui

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.View
import android.view.WindowInsetsController
import android.widget.TextView
import android.widget.Toast
import ci.gamr.psimalerte.R

/** Android 15 dessine sous les barres système : icônes sombres sur notre fond clair. */
internal fun Activity.adaptSystemBars() {
    if (Build.VERSION.SDK_INT >= 35) {
        val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
            WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
        window.insetsController?.setSystemBarsAppearance(light, light)
    }
}

/** N'écrit que si le texte change : le lecteur d'écran n'a pas à le répéter à chaque rafraîchissement. */
internal fun TextView.show(value: CharSequence) {
    if (text.toString() != value.toString()) text = value
    visibility = View.VISIBLE
}

internal fun TextView.startIcon(icon: Int) {
    setCompoundDrawablesRelativeWithIntrinsicBounds(icon, 0, 0, 0)
}

/** Faux si aucun écran du téléphone ne sait répondre à la demande. */
internal fun Activity.tryStart(intent: Intent): Boolean = try {
    startActivity(intent)
    true
} catch (e: RuntimeException) {
    // ActivityNotFoundException ou SecurityException : certaines marques retirent des écrans de réglages.
    false
}

internal fun Activity.appDetailsIntent(): Intent =
    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null))

/** Ouvre le réglage demandé, sinon la fiche de l'application. */
internal fun Activity.openSettings(intent: Intent) {
    if (tryStart(intent)) return
    if (tryStart(appDetailsIntent())) return
    Toast.makeText(this, R.string.ui_settings_failed, Toast.LENGTH_LONG).show()
}
