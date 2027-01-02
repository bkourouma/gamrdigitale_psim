package ci.gamr.psimalerte.ring

import android.app.Activity
import android.content.Intent
import android.content.res.ColorStateList
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import ci.gamr.psimalerte.R
import ci.gamr.psimalerte.core.AckChannel
import ci.gamr.psimalerte.core.RingItem
import ci.gamr.psimalerte.data.AlertCenter

/**
 * Écran d'alarme, au-dessus de l'écran verrouillé : ce qui sonne, un très gros « J'ai vu », puis ce qu'est devenue
 * la confirmation. Le quitter (retour, accueil) ne coupe pas la sonnerie.
 */
class AlarmActivity : Activity() {

    private enum class Kind { TEST, ALREADY_HANDLED, ALARM }

    private lateinit var center: AlertCenter
    private var shownKeys: List<String> = emptyList()
    private var signature: String? = null

    /** Ce qui vient d'être acquitté ; null tant qu'aucun « J'ai vu » n'a été touché ici. */
    private var done: Kind? = null

    private val listener = object : AlertCenter.Listener {
        override fun onAlertChanged() {
            render()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        showOverLockScreen()
        setContentView(R.layout.activity_alarm)
        center = AlertCenter.get(this)
        findViewById<Button>(R.id.ring_ack).setOnClickListener { acknowledge(shownKeys) }
        findViewById<Button>(R.id.ring_close).setOnClickListener { finish() }
        if (savedInstanceState == null) {
            handle(intent)
        } else {
            // Écran recréé (rotation, mémoire) : ne pas rejouer l'intention, elle acquitterait une alarme plus récente.
            val saved = savedInstanceState.getString(STATE_KIND)
            done = Kind.values().firstOrNull { it.name == saved }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handle(intent)
        render()
    }

    override fun onStart() {
        super.onStart()
        center.addListener(listener)
        // L'application est visible : Android accepte le service, même s'il l'avait refusé en arrière-plan.
        if (center.ringing().isNotEmpty()) AlertService.start(this)
        render()
    }

    override fun onStop() {
        center.removeListener(listener)
        super.onStop()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        done?.let { outState.putString(STATE_KIND, it.name) }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val volume = event.keyCode == KeyEvent.KEYCODE_VOLUME_UP ||
            event.keyCode == KeyEvent.KEYCODE_VOLUME_DOWN ||
            event.keyCode == KeyEvent.KEYCODE_VOLUME_MUTE
        if (volume && center.ringing().isNotEmpty()) return true
        return super.dispatchKeyEvent(event)
    }

    private fun handle(intent: Intent?) {
        if (intent?.action != ACTION_ACK) return
        val keys = intent.getStringArrayExtra(EXTRA_KEYS) ?: return
        acknowledge(keys.toList())
    }

    private fun acknowledge(keys: List<String>) {
        val items = center.ringing().filter { it.key in keys }
        if (items.isEmpty()) return
        done = when {
            items.all { it.isTest } -> Kind.TEST
            items.any { !it.isTest && it.handledBy == null } -> Kind.ALARM
            else -> Kind.ALREADY_HANDLED
        }
        center.acknowledge(keys)
        // Le son se coupe tout de suite, sans attendre la notification de changement.
        Ringer.refresh(this)
        render()
    }

    private fun render() {
        if (isFinishing) return
        val items = center.ringing()
        val finished = done
        if (items.isNotEmpty()) {
            done = null
            showRinging(items)
        } else if (finished != null) {
            showDone(finished)
        } else {
            finish()
        }
    }

    private fun showRinging(items: List<RingItem>) {
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        findViewById<View>(R.id.ring_done_panel).visibility = View.GONE
        findViewById<View>(R.id.ring_alarm_panel).visibility = View.VISIBLE
        shownKeys = items.map { it.key }

        val next = items.joinToString("\n") {
            "${it.key}|${it.title}|${it.zone}|${it.severity}|${it.since}|${it.handledBy}"
        }
        // Reconstruire à chaque sondage ferait sauter la liste sous le doigt.
        if (next == signature) return
        signature = next

        val onlyTests = items.all { it.isTest }
        findViewById<View>(R.id.ring_header).setBackgroundColor(
            getColor(if (onlyTests) R.color.brand else R.color.alarm),
        )
        findViewById<TextView>(R.id.ring_header_title).text = if (onlyTests) {
            getString(R.string.ring_header_test)
        } else if (items.size == 1) {
            getString(R.string.ring_header_alarm)
        } else {
            resources.getQuantityString(R.plurals.ring_alarm_count, items.size, items.size)
        }

        val list = findViewById<LinearLayout>(R.id.ring_list)
        list.removeAllViews()
        for (item in items) list.addView(row(list, item))
    }

    private fun row(list: LinearLayout, item: RingItem): View {
        val row = layoutInflater.inflate(R.layout.ring_item, list, false)
        val level: Int
        val icon: Int
        val color: Int
        when {
            item.isTest -> {
                level = R.string.ring_level_test
                icon = R.drawable.ic_ring_bell
                color = R.color.brand
            }
            item.severity == "critical" -> {
                level = R.string.ring_level_critical
                icon = R.drawable.ic_ring_warning
                color = R.color.alarm_ink
            }
            item.severity == "warning" -> {
                level = R.string.ring_level_warning
                icon = R.drawable.ic_ring_warning
                color = R.color.warning_ink
            }
            else -> {
                level = R.string.ring_level_alarm
                icon = R.drawable.ic_ring_bell
                color = R.color.alarm_ink
            }
        }
        val image = row.findViewById<ImageView>(R.id.ring_item_icon)
        image.setImageResource(icon)
        image.imageTintList = ColorStateList.valueOf(getColor(color))
        val word = row.findViewById<TextView>(R.id.ring_item_level)
        word.setText(level)
        word.setTextColor(getColor(color))

        row.findViewById<TextView>(R.id.ring_item_title).text = item.title
        val zone = row.findViewById<TextView>(R.id.ring_item_zone)
        zone.text = item.zone
        zone.visibility = if (item.zone.isBlank()) View.GONE else View.VISIBLE
        row.findViewById<TextView>(R.id.ring_item_since).text =
            getString(R.string.ring_since, Notifications.since(this, item.since))
        val handled = Notifications.handledLabel(this, item)
        val handledView = row.findViewById<TextView>(R.id.ring_item_handled)
        handledView.text = handled.orEmpty()
        handledView.visibility = if (handled == null) View.GONE else View.VISIBLE
        return row
    }

    private fun showDone(finished: Kind) {
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        findViewById<View>(R.id.ring_alarm_panel).visibility = View.GONE
        findViewById<View>(R.id.ring_done_panel).visibility = View.VISIBLE
        shownKeys = emptyList()
        signature = null

        var icon = R.drawable.ic_ring_check
        var color = R.color.ok_ink
        val message: Int? = when (finished) {
            Kind.TEST -> null
            Kind.ALREADY_HANDLED -> R.string.ring_done_handled_elsewhere
            Kind.ALARM -> {
                // acknowledge() met lastAck « en attente » aussitôt ; il évolue ensuite au fil des envois.
                val status = center.status()
                val channel = status.lastAck?.channel
                val sent = status.pendingAcks == 0
                when {
                    sent && channel == AckChannel.PSIM -> R.string.ring_done_psim
                    sent && channel == AckChannel.INTERNET -> R.string.ring_done_internet
                    // Abandonné sans envoi : le PSIM a répondu que c'était déjà fait.
                    sent && channel == null -> R.string.ring_done_already_handled
                    status.suspended -> {
                        icon = R.drawable.ic_ring_warning
                        color = R.color.alarm_ink
                        R.string.ring_done_suspended
                    }
                    else -> {
                        icon = R.drawable.ic_ring_clock
                        color = R.color.warning_ink
                        R.string.ring_done_pending
                    }
                }
            }
        }

        val image = findViewById<ImageView>(R.id.ring_done_icon)
        image.setImageResource(icon)
        image.imageTintList = ColorStateList.valueOf(getColor(color))
        findViewById<TextView>(R.id.ring_done_title).setText(
            if (finished == Kind.TEST) R.string.ring_done_test_title else R.string.ring_done_title,
        )
        val text = findViewById<TextView>(R.id.ring_done_message)
        text.visibility = if (message == null) View.GONE else View.VISIBLE
        if (message != null) text.setText(message)
    }

    private fun showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true)
            setTurnScreenOn(true)
        } else {
            @Suppress("DEPRECATION")
            window.addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON,
            )
        }
    }

    companion object {
        /** « J'ai vu » de la notification : acquitte les clés de [EXTRA_KEYS] puis montre le résultat. */
        internal const val ACTION_ACK = "ci.gamr.psimalerte.ring.ACK"
        internal const val EXTRA_KEYS = "ci.gamr.psimalerte.ring.KEYS"

        private const val STATE_KIND = "ring_done_kind"
    }
}
