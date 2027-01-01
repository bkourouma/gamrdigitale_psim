package ci.gamr.psimalerte.ui

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.widget.EditText
import android.widget.Toast
import ci.gamr.psimalerte.R
import ci.gamr.psimalerte.core.ServerAddress
import ci.gamr.psimalerte.data.AlertCenter

/** Aide à l'installation du certificat du site. L'application ne télécharge rien : le navigateur s'en charge. */
class CertHelpActivity : Activity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_cert_help)
        adaptSystemBars()

        val address = findViewById<EditText>(R.id.ui_cert_address)
        if (savedInstanceState == null) {
            val known = intent.getStringExtra(EXTRA_ADDRESS)?.takeIf { it.isNotBlank() }
                ?: AlertCenter.get(this).status().baseUrl
            address.setText(known.orEmpty())
        }

        findViewById<View>(R.id.ui_back).setOnClickListener { finish() }
        findViewById<View>(R.id.ui_cert_download).setOnClickListener { download(address) }
        findViewById<View>(R.id.ui_cert_security).setOnClickListener {
            if (!tryStart(Intent(Settings.ACTION_SECURITY_SETTINGS))) openSettings(Intent(Settings.ACTION_SETTINGS))
        }
        findViewById<View>(R.id.ui_cert_pair).setOnClickListener {
            // Revient à l'écran d'association déjà ouvert, avec ce qui y était saisi.
            startActivity(
                Intent(this, PairActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP),
            )
            finish()
        }
    }

    private fun download(address: EditText) {
        // normalize refuse tout ce qui n'est pas https.
        val url = ServerAddress.normalize(address.text.toString())
        if (url == null) {
            address.error = getString(R.string.ui_cert_bad_address)
            address.requestFocus()
            return
        }
        val view = Intent(Intent.ACTION_VIEW, Uri.parse("$url/api/agent-cert"))
            .addCategory(Intent.CATEGORY_BROWSABLE)
        if (!tryStart(view)) Toast.makeText(this, R.string.ui_cert_no_browser, Toast.LENGTH_LONG).show()
    }

    companion object {
        const val EXTRA_ADDRESS = "address"
    }
}
