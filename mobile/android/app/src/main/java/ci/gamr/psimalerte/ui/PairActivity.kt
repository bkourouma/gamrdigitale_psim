package ci.gamr.psimalerte.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import ci.gamr.psimalerte.R
import ci.gamr.psimalerte.core.PairLink
import ci.gamr.psimalerte.core.ServerAddress
import ci.gamr.psimalerte.data.AlertCenter
import ci.gamr.psimalerte.data.PairOutcome
import ci.gamr.psimalerte.ring.AlertService

/** Association au PSIM. Un lien profond remplit les champs, mais seule la personne lance l'association. */
class PairActivity : Activity() {

    private lateinit var center: AlertCenter
    private lateinit var address: EditText
    private lateinit var code: EditText
    private lateinit var submit: Button

    /** Texte du bandeau du lien : 0 = aucun lien reçu. */
    private var linkNotice = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        center = AlertCenter.get(this)
        setContentView(R.layout.activity_pair)
        adaptSystemBars()
        address = findViewById(R.id.ui_pair_address)
        code = findViewById(R.id.ui_pair_code)
        submit = findViewById(R.id.ui_pair_submit)

        address.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) = Unit
            override fun afterTextChanged(s: Editable?) {
                showDestination()
                findViewById<View>(R.id.ui_pair_certificate).visibility = View.GONE
            }
        })
        code.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_DONE) startPairing()
            false
        }
        submit.setOnClickListener { startPairing() }
        findViewById<View>(R.id.ui_back).setOnClickListener { finish() }
        findViewById<View>(R.id.ui_pair_certificate).setOnClickListener {
            startActivity(
                Intent(this, CertHelpActivity::class.java)
                    .putExtra(CertHelpActivity.EXTRA_ADDRESS, address.text.toString()),
            )
        }

        if (savedInstanceState == null) {
            // Rouvert depuis les applications récentes : le lien est ancien, on ne le rejoue pas.
            if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) applyLink(intent)
        } else {
            showLinkNotice(savedInstanceState.getInt(STATE_NOTICE))
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        applyLink(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putInt(STATE_NOTICE, linkNotice)
    }

    override fun onResume() {
        super.onResume()
        findViewById<View>(R.id.ui_pair_replace).visibility = if (center.isPaired) View.VISIBLE else View.GONE
        showDestination()
        screen = this
        showProgress()
        deliverOutcome()
    }

    override fun onPause() {
        if (screen === this) screen = null
        super.onPause()
    }

    private fun applyLink(intent: Intent) {
        if (intent.action != Intent.ACTION_VIEW) return
        val link = intent.dataString ?: return
        val request = PairLink.parse(link)
        if (request == null) {
            // Un lien illisible ne doit pas laisser à l'écran les champs d'un lien précédent.
            address.setText("")
            code.setText("")
            showLinkNotice(R.string.ui_pair_bad_link)
        } else {
            address.setText(request.baseUrl)
            code.setText(request.code)
            showLinkNotice(R.string.ui_pair_from_link)
        }
        findViewById<View>(R.id.ui_pair_message).visibility = View.GONE
    }

    private fun showLinkNotice(text: Int) {
        linkNotice = text
        val notice = findViewById<TextView>(R.id.ui_pair_link_notice)
        if (text == 0) {
            notice.visibility = View.GONE
        } else {
            notice.show(getString(text))
        }
    }

    /** L'adresse réellement contactée, telle que l'application l'a comprise. */
    private fun showDestination() {
        val view = findViewById<TextView>(R.id.ui_pair_destination)
        val url = ServerAddress.normalize(address.text.toString())
        if (url == null) {
            view.visibility = View.GONE
        } else {
            view.show(getString(R.string.ui_pair_destination, url))
        }
    }

    private fun startPairing() {
        if (running) return
        running = true
        outcome = null
        showProgress()
        val target = center
        val url = address.text.toString()
        val entered = code.text.toString()
        Thread {
            val result = try {
                target.pair(url, entered)
            } catch (e: RuntimeException) {
                PairOutcome.ServerError(e.javaClass.simpleName)
            }
            mainHandler.post {
                running = false
                outcome = result
                // L'écran a pu être recréé (rotation) : on parle à celui qui est visible.
                screen?.deliverOutcome()
            }
        }.start()
    }

    private fun showProgress() {
        submit.isEnabled = !running
        address.isEnabled = !running
        code.isEnabled = !running
        submit.setText(if (running) R.string.ui_pair_running else R.string.ui_pair_button)
        if (running) {
            findViewById<View>(R.id.ui_pair_message).visibility = View.GONE
            findViewById<View>(R.id.ui_pair_certificate).visibility = View.GONE
        }
    }

    private fun deliverOutcome() {
        showProgress()
        val result = outcome ?: return
        outcome = null
        when (result) {
            PairOutcome.Success -> succeed()
            PairOutcome.InvalidAddress -> fail(R.string.ui_pair_invalid_address)
            PairOutcome.InvalidCode -> fail(R.string.ui_pair_invalid_code)
            is PairOutcome.Refused -> fail(R.string.ui_pair_refused, result.message)
            PairOutcome.TooManyAttempts -> fail(R.string.ui_pair_too_many)
            PairOutcome.CertificateNotTrusted -> {
                fail(R.string.ui_pair_certificate)
                findViewById<View>(R.id.ui_pair_certificate).visibility = View.VISIBLE
            }
            PairOutcome.Unreachable -> fail(R.string.ui_pair_unreachable)
            is PairOutcome.ServerError -> fail(R.string.ui_pair_server_error, result.message)
        }
    }

    private fun fail(text: Int, detail: String? = null) {
        var message = getString(text)
        if (!detail.isNullOrBlank()) message += "\n" + getString(R.string.ui_pair_detail, detail)
        val view = findViewById<TextView>(R.id.ui_pair_message)
        view.show(message)
        view.startIcon(R.drawable.ic_state_warning)
        view.post { view.requestRectangleOnScreen(android.graphics.Rect(0, 0, view.width, view.height), false) }
    }

    private fun succeed() {
        AlertService.start(this)
        Toast.makeText(this, R.string.ui_pair_success, Toast.LENGTH_LONG).show()
        startActivity(
            Intent(this, MainActivity::class.java).addFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK or
                    Intent.FLAG_ACTIVITY_CLEAR_TOP or
                    Intent.FLAG_ACTIVITY_SINGLE_TOP,
            ),
        )
        finish()
    }

    // L'essai en cours survit à la recréation de l'écran ; `screen` est vidé dans onPause.
    @SuppressLint("StaticFieldLeak")
    private companion object {
        const val STATE_NOTICE = "notice"
        val mainHandler = Handler(Looper.getMainLooper())
        var running = false
        var outcome: PairOutcome? = null
        var screen: PairActivity? = null
    }
}
