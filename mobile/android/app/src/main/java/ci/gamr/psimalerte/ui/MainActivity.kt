package ci.gamr.psimalerte.ui

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.NotificationManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.format.DateUtils
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import ci.gamr.psimalerte.R
import ci.gamr.psimalerte.core.AckChannel
import ci.gamr.psimalerte.core.Alarm
import ci.gamr.psimalerte.data.AlertCenter
import ci.gamr.psimalerte.data.CenterStatus
import ci.gamr.psimalerte.data.PushState
import ci.gamr.psimalerte.data.Reachability
import ci.gamr.psimalerte.ring.AlarmActivity
import ci.gamr.psimalerte.ring.AlertService
import ci.gamr.psimalerte.ring.Notifications
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Écran d'état : la surveillance marche-t-elle, et que manque-t-il au téléphone ? */
class MainActivity : Activity(), AlertCenter.Listener {

    private lateinit var center: AlertCenter
    private val handler = Handler(Looper.getMainLooper())

    // Certaines informations (autorisations, heure du dernier contact) changent sans prévenir.
    private val tick = object : Runnable {
        override fun run() {
            refresh()
            handler.postDelayed(this, REFRESH_MS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        center = AlertCenter.get(this)
        setContentView(R.layout.activity_main)
        adaptSystemBars()

        onClick(R.id.ui_pair_button) { openPairing() }
        onClick(R.id.ui_alarm_open) { startActivity(Intent(this, AlarmActivity::class.java)) }
        onClick(R.id.ui_test_sound) {
            center.startSoundTest()
            AlertService.start(this)
        }
        onClick(R.id.ui_cert_help) { openCertificateHelp() }
        onClick(R.id.ui_unpair) { confirmUnpair() }
        onClick(R.id.ui_app_settings) { openSettings(appDetailsIntent()) }

        setUpRow(
            R.id.ui_row_notifications, R.string.ui_perm_notifications, R.string.ui_perm_notifications_text,
        ) { grantNotifications() }
        setUpRow(
            R.id.ui_row_fullscreen, R.string.ui_perm_fullscreen, R.string.ui_perm_fullscreen_text,
        ) { grantFullScreen() }
        setUpRow(
            R.id.ui_row_battery, R.string.ui_perm_battery, R.string.ui_perm_battery_text,
        ) { grantBattery() }
        setUpRow(R.id.ui_row_dnd, R.string.ui_perm_dnd, R.string.ui_perm_dnd_text) {
            openSettings(Intent(Settings.ACTION_NOTIFICATION_POLICY_ACCESS_SETTINGS))
        }
    }

    override fun onResume() {
        super.onResume()
        Notifications.ensureChannels(this)
        // Clé illisible comprise : c'est aussi le chemin de la notification « Surveillance arrêtée ».
        if (center.status().baseUrl != null) AlertService.start(this)
        center.addListener(this)
        tick.run()
    }

    override fun onPause() {
        handler.removeCallbacks(tick)
        center.removeListener(this)
        super.onPause()
    }

    override fun onAlertChanged() {
        refresh()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_NOTIFICATIONS || Build.VERSION.SDK_INT < 33) return
        val granted = grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED
        // Refus définitif : Android n'affiche plus la question, il faut passer par les réglages.
        if (!granted && !shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)) {
            openNotificationSettings()
        }
        refresh()
    }

    private fun refresh() {
        val status = center.status()
        val associated = status.paired || status.suspended || status.keyUnreadable

        visible(R.id.ui_alarm_banner, center.ringing().isNotEmpty())
        visible(R.id.ui_unpaired, !associated)
        visible(R.id.ui_state_card, associated)
        visible(R.id.ui_details, associated && !status.suspended)
        visible(R.id.ui_unpair, associated)
        showWatching(if (associated && !status.suspended) center.watching() else emptyList())

        if (associated) {
            showState(status)
            showDetails(status)
        }
        showPermissions()
    }

    private fun showState(status: CenterStatus) {
        when {
            status.keyUnreadable -> state(
                R.drawable.bg_ui_card_alarm, R.drawable.ic_state_warning,
                R.string.ui_state_key, R.string.ui_state_key_text,
                R.string.ui_pair_again,
            ) { openPairing() }
            status.suspended -> state(
                R.drawable.bg_ui_card_alarm, R.drawable.ic_state_removed,
                R.string.ui_state_suspended, R.string.ui_state_suspended_text,
                R.string.ui_pair_again,
            ) { openPairing() }
            status.reachability == Reachability.BAD_CERTIFICATE -> state(
                R.drawable.bg_ui_card_warning, R.drawable.ic_state_warning,
                R.string.ui_state_cert, R.string.ui_state_cert_text,
                R.string.ui_state_cert_button,
            ) { openCertificateHelp() }
            status.reachability == Reachability.UNREACHABLE -> state(
                R.drawable.bg_ui_card_offline, R.drawable.ic_state_unreachable,
                R.string.ui_state_unreachable, R.string.ui_state_unreachable_text,
            )
            status.reachability == Reachability.OK -> state(
                R.drawable.bg_ui_card_ok, R.drawable.ic_state_ok,
                R.string.ui_state_active, R.string.ui_state_active_text,
            )
            else -> state(
                R.drawable.bg_ui_card, R.drawable.ic_state_wait,
                R.string.ui_state_waiting, R.string.ui_state_waiting_text,
            )
        }
    }

    private fun state(
        background: Int,
        icon: Int,
        title: Int,
        text: Int,
        buttonText: Int = 0,
        action: (() -> Unit)? = null,
    ) {
        val card = findViewById<View>(R.id.ui_state_card)
        // Le tag évite de reposer le fond et l'icône à chaque rafraîchissement.
        if (card.tag != title) {
            card.tag = title
            card.setBackgroundResource(background)
            findViewById<ImageView>(R.id.ui_state_icon).setImageResource(icon)
        }
        findViewById<TextView>(R.id.ui_state_title).show(getString(title))
        findViewById<TextView>(R.id.ui_state_text).show(getString(text))
        val button = findViewById<Button>(R.id.ui_state_button)
        if (action == null) {
            button.visibility = View.GONE
        } else {
            button.show(getString(buttonText))
            button.setOnClickListener { action() }
        }
    }

    private fun showDetails(status: CenterStatus) {
        val unknown = getString(R.string.ui_unknown)
        val site = status.siteName?.takeIf { it.isNotBlank() } ?: unknown
        val label = status.label?.takeIf { it.isNotBlank() } ?: unknown
        findViewById<TextView>(R.id.ui_site).show(getString(R.string.ui_site, site))
        findViewById<TextView>(R.id.ui_device).show(getString(R.string.ui_device, label))

        val contact = status.lastContactAt?.let { moment(it) } ?: getString(R.string.ui_never)
        findViewById<TextView>(R.id.ui_last_contact).show(getString(R.string.ui_last_contact, contact))

        val push = findViewById<TextView>(R.id.ui_push)
        when (status.pushState) {
            PushState.READY -> {
                push.show(getString(R.string.ui_push_ready))
                push.startIcon(R.drawable.ic_state_ok)
            }
            PushState.NOT_CONFIGURED -> {
                push.show(getString(R.string.ui_push_not_configured))
                push.startIcon(R.drawable.ic_state_unreachable)
            }
            PushState.UNAVAILABLE -> {
                push.show(getString(R.string.ui_push_unavailable))
                push.startIcon(R.drawable.ic_state_warning)
            }
        }

        val line = findViewById<TextView>(R.id.ui_ack)
        val ack = status.lastAck
        if (ack == null) {
            line.visibility = View.GONE
        } else {
            when (ack.channel) {
                AckChannel.PSIM -> {
                    line.show(getString(R.string.ui_ack_psim, moment(ack.at)))
                    line.startIcon(R.drawable.ic_state_ok)
                }
                AckChannel.INTERNET -> {
                    line.show(getString(R.string.ui_ack_internet, moment(ack.at)))
                    line.startIcon(R.drawable.ic_state_ok)
                }
                AckChannel.PENDING -> {
                    line.show(getString(R.string.ui_ack_pending))
                    line.startIcon(R.drawable.ic_state_wait)
                }
            }
        }

        val pending = findViewById<TextView>(R.id.ui_pending)
        if (status.pendingAcks > 0) {
            pending.show(resources.getQuantityString(R.plurals.ui_pending_acks, status.pendingAcks, status.pendingAcks))
        } else {
            pending.visibility = View.GONE
        }
    }

    private fun showWatching(alarms: List<Alarm>) {
        visible(R.id.ui_watching, alarms.isNotEmpty())
        val list = findViewById<LinearLayout>(R.id.ui_watching_list)
        // Reconstruire à chaque rafraîchissement ferait répéter la liste par le lecteur d'écran.
        val signature = alarms.joinToString("\n") { "${it.id}|${it.severity}|${it.title}|${it.zone}" }
        if (list.tag == signature) return
        list.tag = signature
        list.removeAllViews()
        for (alarm in alarms) list.addView(watchingRow(list, alarm))
    }

    private fun watchingRow(list: LinearLayout, alarm: Alarm): View {
        val row = layoutInflater.inflate(R.layout.ui_watching_row, list, false)
        val word: Int
        val icon: Int
        val color: Int
        when (alarm.severity) {
            "critical" -> {
                word = R.string.ring_level_critical
                icon = R.drawable.ic_ring_warning
                color = R.color.alarm_ink
            }
            "warning" -> {
                word = R.string.ring_level_warning
                icon = R.drawable.ic_ring_warning
                color = R.color.warning_ink
            }
            else -> {
                word = R.string.ring_level_alarm
                icon = R.drawable.ic_ring_bell
                color = R.color.alarm_ink
            }
        }
        val level = row.findViewById<TextView>(R.id.ui_watching_level)
        level.setText(word)
        level.setTextColor(getColor(color))
        level.startIcon(icon)
        // Les icônes de sonnerie sont blanches : elles prennent la couleur du mot.
        level.compoundDrawableTintList = ColorStateList.valueOf(getColor(color))

        row.findViewById<TextView>(R.id.ui_watching_name).text =
            alarm.title.ifEmpty { getString(R.string.ring_level_alarm) }
        val zone = row.findViewById<TextView>(R.id.ui_watching_zone)
        zone.text = alarm.zone
        zone.visibility = if (alarm.zone.isBlank()) View.GONE else View.VISIBLE
        return row
    }

    private fun moment(at: Long): String {
        val date = Date(at)
        val time = SimpleDateFormat("HH:mm", Locale.FRANCE).format(date)
        return if (DateUtils.isToday(at)) {
            getString(R.string.ui_today_at, time)
        } else {
            getString(R.string.ui_date_at, SimpleDateFormat("d MMMM", Locale.FRANCE).format(date), time)
        }
    }

    private fun showPermissions() {
        val notifications = getSystemService(NotificationManager::class.java)
        val power = getSystemService(PowerManager::class.java)

        showRow(R.id.ui_row_notifications, notificationsGranted())
        if (Build.VERSION.SDK_INT >= 34) {
            showRow(R.id.ui_row_fullscreen, notifications.canUseFullScreenIntent())
        } else {
            visible(R.id.ui_row_fullscreen, false)
        }
        showRow(R.id.ui_row_battery, power.isIgnoringBatteryOptimizations(packageName))
        showRow(R.id.ui_row_dnd, notifications.isNotificationPolicyAccessGranted)
    }

    private fun setUpRow(id: Int, title: Int, text: Int, action: () -> Unit) {
        val row = findViewById<View>(id)
        row.findViewById<TextView>(R.id.ui_perm_title).setText(title)
        row.findViewById<TextView>(R.id.ui_perm_text).setText(text)
        val button = row.findViewById<Button>(R.id.ui_perm_button)
        button.contentDescription = getString(R.string.ui_grant_button) + " : " + getString(title)
        button.setOnClickListener { action() }
    }

    private fun showRow(id: Int, granted: Boolean) {
        val row = findViewById<View>(id)
        val state = row.findViewById<TextView>(R.id.ui_perm_state)
        state.show(getString(if (granted) R.string.ui_granted else R.string.ui_to_grant))
        state.startIcon(if (granted) R.drawable.ic_state_ok else R.drawable.ic_state_warning)
        row.findViewById<View>(R.id.ui_perm_button).visibility = if (granted) View.GONE else View.VISIBLE
    }

    private fun notificationsGranted(): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return false
        }
        return getSystemService(NotificationManager::class.java).areNotificationsEnabled()
    }

    private fun grantNotifications() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
        } else {
            openNotificationSettings()
        }
    }

    private fun openNotificationSettings() {
        openSettings(
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName),
        )
    }

    private fun grantFullScreen() {
        if (Build.VERSION.SDK_INT >= 34) {
            openSettings(Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, packageUri()))
        }
    }

    // Application de sécurité distribuée hors boutique : l'exemption est justifiée.
    @SuppressLint("BatteryLife")
    private fun grantBattery() {
        openSettings(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, packageUri()))
    }

    private fun packageUri(): Uri = Uri.fromParts("package", packageName, null)

    private fun openPairing() {
        startActivity(Intent(this, PairActivity::class.java))
    }

    private fun openCertificateHelp() {
        startActivity(Intent(this, CertHelpActivity::class.java))
    }

    private fun confirmUnpair() {
        AlertDialog.Builder(this)
            .setTitle(R.string.ui_unpair_title)
            .setMessage(R.string.ui_unpair_text)
            .setNegativeButton(R.string.ui_cancel, null)
            .setPositiveButton(R.string.ui_unpair_confirm) { _, _ ->
                center.unpair()
                AlertService.stop(this)
                refresh()
            }
            .show()
    }

    private fun onClick(id: Int, action: () -> Unit) {
        findViewById<View>(id).setOnClickListener { action() }
    }

    private fun visible(id: Int, shown: Boolean) {
        findViewById<View>(id).visibility = if (shown) View.VISIBLE else View.GONE
    }

    private companion object {
        const val REFRESH_MS = 3_000L
        const val REQUEST_NOTIFICATIONS = 1
    }
}
