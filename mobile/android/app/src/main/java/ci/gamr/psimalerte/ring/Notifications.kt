package ci.gamr.psimalerte.ring

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.Uri
import android.os.Build
import android.text.format.DateUtils
import android.util.Log
import ci.gamr.psimalerte.R
import ci.gamr.psimalerte.core.RingItem
import ci.gamr.psimalerte.data.CenterStatus
import ci.gamr.psimalerte.data.Reachability
import ci.gamr.psimalerte.ui.MainActivity
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** Titre et texte de la notification permanente. */
internal data class ServiceContent(val title: String, val text: String)

/** Canaux et notifications : surveillance (discrète), alarme (plein écran), information simple, arrêt. */
object Notifications {
    internal const val SERVICE_ID = 1
    internal const val ALARM_ID = 2
    private const val STOPPED_ID = 3
    private const val INFO_TAG = "info"

    private const val TAG = "PsimSonnerie"
    private const val CHANNEL_SERVICE = "psim_surveillance"
    private const val CHANNEL_ALARM = "psim_alarme"
    private const val CHANNEL_ALARM_DND = "psim_alarme_npd"
    private const val CHANNEL_INFO = "psim_information"
    private const val CHANNEL_STOPPED = "psim_arret"

    private const val REQUEST_OPEN_APP = 1
    private const val REQUEST_OPEN_ALARM = 2
    private const val REQUEST_ACK = 3
    private const val REQUEST_REPOST = 4
    private const val REQUEST_RESTART = 5

    private const val IMMUTABLE = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    /**
     * Sans effet sur un canal qui existe déjà (Android fige ses réglages). Le canal qui traverse « Ne pas déranger »
     * n'est créé qu'une fois l'accès accordé : d'où un second identifiant.
     */
    fun ensureChannels(context: Context) {
        try {
            val manager = manager(context) ?: return
            val service = NotificationChannel(
                CHANNEL_SERVICE,
                context.getString(R.string.ring_channel_service),
                NotificationManager.IMPORTANCE_LOW,
            )
            service.description = context.getString(R.string.ring_channel_service_help)
            service.setShowBadge(false)
            manager.createNotificationChannel(service)

            val info = NotificationChannel(
                CHANNEL_INFO,
                context.getString(R.string.ring_channel_info),
                NotificationManager.IMPORTANCE_DEFAULT,
            )
            info.description = context.getString(R.string.ring_channel_info_help)
            manager.createNotificationChannel(info)

            val stopped = NotificationChannel(
                CHANNEL_STOPPED,
                context.getString(R.string.ring_channel_stopped),
                NotificationManager.IMPORTANCE_HIGH,
            )
            stopped.description = context.getString(R.string.ring_channel_stopped_help)
            manager.createNotificationChannel(stopped)

            manager.createNotificationChannel(
                alarmChannel(context, CHANNEL_ALARM, R.string.ring_channel_alarm, false),
            )
            if (manager.isNotificationPolicyAccessGranted) {
                manager.createNotificationChannel(
                    alarmChannel(context, CHANNEL_ALARM_DND, R.string.ring_channel_alarm_dnd, true),
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "Canaux de notification non créés", e)
        }
    }

    /** Ni son ni vibration propres : [Siren] s'en charge. */
    private fun alarmChannel(context: Context, id: String, name: Int, bypassDnd: Boolean): NotificationChannel {
        val channel = NotificationChannel(id, context.getString(name), NotificationManager.IMPORTANCE_HIGH)
        channel.description = context.getString(R.string.ring_channel_alarm_help)
        channel.setSound(null, null)
        channel.enableVibration(false)
        channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        if (bypassDnd) channel.setBypassDnd(true)
        return channel
    }

    internal fun serviceContent(context: Context, status: CenterStatus, ringing: Boolean): ServiceContent {
        val content = when {
            status.baseUrl == null && ringing -> ServiceContent(
                context.getString(R.string.ring_state_test),
                context.getString(R.string.ring_state_test_help),
            )
            status.baseUrl == null -> ServiceContent(
                context.getString(R.string.ring_state_unpaired),
                context.getString(R.string.ring_state_unpaired_help),
            )
            status.keyUnreadable -> ServiceContent(
                context.getString(R.string.ring_state_key),
                context.getString(R.string.ring_state_key_help),
            )
            status.suspended -> ServiceContent(
                context.getString(R.string.ring_state_suspended),
                context.getString(R.string.ring_state_suspended_help),
            )
            status.reachability == Reachability.BAD_CERTIFICATE -> ServiceContent(
                context.getString(R.string.ring_state_certificate),
                context.getString(R.string.ring_state_certificate_help),
            )
            status.reachability == Reachability.UNREACHABLE -> ServiceContent(
                unreachableTitle(context, status.lastContactAt),
                context.getString(R.string.ring_state_unreachable_help),
            )
            status.reachability == Reachability.OK -> ServiceContent(
                context.getString(R.string.ring_state_ok),
                status.siteName?.takeIf { it.isNotBlank() } ?: context.getString(R.string.ring_state_ok_help),
            )
            else -> ServiceContent(
                context.getString(R.string.ring_state_connecting),
                context.getString(R.string.ring_state_connecting_help),
            )
        }
        if (status.pendingAcks == 0) return content
        return content.copy(text = content.text + " " + context.getString(R.string.ring_state_pending_ack))
    }

    private fun unreachableTitle(context: Context, lastContactAt: Long?): String = when {
        lastContactAt == null -> context.getString(R.string.ring_state_unreachable)
        DateUtils.isToday(lastContactAt) ->
            context.getString(R.string.ring_state_unreachable_since, hour(lastContactAt))
        else -> context.getString(R.string.ring_state_unreachable_since_day, day(lastContactAt), hour(lastContactAt))
    }

    internal fun service(context: Context, content: ServiceContent): Notification {
        val builder = Notification.Builder(context, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_stat_alert)
            .setContentTitle(content.title)
            .setContentText(content.text)
            .setStyle(Notification.BigTextStyle().bigText(content.text))
            .setColor(context.getColor(R.color.brand))
            .setCategory(Notification.CATEGORY_SERVICE)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
        openApp(context)?.let { builder.setContentIntent(it) }
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    internal fun updateService(context: Context, content: ServiceContent) {
        post(context, null, SERVICE_ID, service(context, content))
    }

    /** [realert] : une alarme nouvelle ; la notification est republiée pour alerter de nouveau. */
    internal fun showAlarm(context: Context, items: List<RingItem>, realert: Boolean) {
        if (items.isEmpty()) return
        ensureChannels(context)
        if (realert) cancelAlarm(context)
        post(context, null, ALARM_ID, alarm(context, items))
    }

    internal fun cancelAlarm(context: Context) {
        try {
            manager(context)?.cancel(ALARM_ID)
        } catch (e: Exception) {
            Log.w(TAG, "Notification d'alarme non retirée", e)
        }
    }

    /** Faux si elle a été balayée (ou jamais publiée). */
    internal fun isAlarmShown(context: Context): Boolean = try {
        manager(context)?.activeNotifications?.any { it.id == ALARM_ID && it.tag == null } ?: true
    } catch (e: Exception) {
        true
    }

    internal fun showInfo(context: Context, title: String, body: String) {
        ensureChannels(context)
        val builder = Notification.Builder(context, CHANNEL_INFO)
            .setSmallIcon(R.drawable.ic_stat_alert)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setColor(context.getColor(R.color.brand))
            .setAutoCancel(true)
        openApp(context)?.let { builder.setContentIntent(it) }
        post(context, INFO_TAG, System.currentTimeMillis().toInt(), builder.build())
    }

    /** La surveillance n'a pas pu démarrer : toucher la notification ouvre l'application, qui la relance. */
    internal fun showStopped(context: Context) {
        try {
            ensureChannels(context)
            val intent = Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val open = PendingIntent.getActivity(context, REQUEST_RESTART, intent, IMMUTABLE)
            val text = context.getString(R.string.ring_stopped_text)
            val notification = Notification.Builder(context, CHANNEL_STOPPED)
                .setSmallIcon(R.drawable.ic_stat_alert)
                .setContentTitle(context.getString(R.string.ring_stopped_title))
                .setContentText(text)
                .setStyle(Notification.BigTextStyle().bigText(text))
                .setColor(context.getColor(R.color.alarm))
                .setCategory(Notification.CATEGORY_ERROR)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .setContentIntent(open)
                .build()
            post(context, null, STOPPED_ID, notification)
        } catch (e: Exception) {
            Log.w(TAG, "Arrêt de la surveillance non notifié", e)
        }
    }

    internal fun cancelStopped(context: Context) {
        try {
            manager(context)?.cancel(STOPPED_ID)
        } catch (e: Exception) {
            Log.w(TAG, "Notification d'arrêt non retirée", e)
        }
    }

    private fun alarm(context: Context, items: List<RingItem>): Notification {
        val single = items.size == 1
        val title = if (single) {
            items[0].title
        } else {
            context.resources.getQuantityString(R.plurals.ring_alarm_count, items.size, items.size)
        }
        val lines = items.joinToString("\n") { line(context, it, !single) }
        val open = openAlarm(context)
        // Les clés affichées voyagent avec le bouton : une alarme arrivée après n'est pas acquittée par erreur.
        val keys = items.map { it.key }.toTypedArray()
        val ackIntent = Intent(context, AlarmActivity::class.java)
            .setAction(AlarmActivity.ACTION_ACK)
            // Des clés différentes doivent donner un PendingIntent différent.
            .setData(Uri.fromParts("psimring", keys.joinToString(" "), null))
            .putExtra(AlarmActivity.EXTRA_KEYS, keys)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val ack = PendingIntent.getActivity(context, REQUEST_ACK, ackIntent, IMMUTABLE)
        val swiped = PendingIntent.getForegroundService(
            context,
            REQUEST_REPOST,
            Intent(context, AlertService::class.java).setAction(AlertService.ACTION_REPOST),
            IMMUTABLE,
        )
        val channel = if (manager(context)?.isNotificationPolicyAccessGranted == true) {
            CHANNEL_ALARM_DND
        } else {
            CHANNEL_ALARM
        }
        return Notification.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_stat_alert)
            .setContentTitle(title)
            .setContentText(lines.substringBefore('\n'))
            .setStyle(Notification.BigTextStyle().bigText(lines))
            .setColor(context.getColor(R.color.alarm))
            .setCategory(Notification.CATEGORY_ALARM)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(false)
            .setOnlyAlertOnce(true)
            .setContentIntent(open)
            .setFullScreenIntent(open, true)
            .setDeleteIntent(swiped)
            .addAction(
                Notification.Action.Builder(
                    Icon.createWithResource(context, R.drawable.ic_ring_check),
                    context.getString(R.string.ring_ack),
                    ack,
                ).build(),
            )
            .build()
    }

    /** Une ligne : titre (s'il y en a plusieurs), zone, prise en charge. */
    private fun line(context: Context, item: RingItem, withTitle: Boolean): String {
        val parts = ArrayList<String>()
        if (withTitle) parts.add(item.title)
        if (item.zone.isNotBlank()) parts.add(item.zone)
        handledLabel(context, item)?.let { parts.add(it) }
        if (parts.isEmpty()) parts.add(context.getString(R.string.ring_since, since(context, item.since)))
        return parts.joinToString(" — ")
    }

    /** null tant que personne ne s'en occupe au PSIM. */
    internal fun handledLabel(context: Context, item: RingItem): String? {
        val by = item.handledBy ?: return null
        return if (by.isBlank()) {
            context.getString(R.string.ring_handled)
        } else {
            context.getString(R.string.ring_handled_by, by)
        }
    }

    /** « 14:32 », ou « 12/03 à 14:32 » si ce n'est pas aujourd'hui. */
    internal fun since(context: Context, at: Long): String =
        if (DateUtils.isToday(at)) hour(at) else context.getString(R.string.ring_day_hour, day(at), hour(at))

    private fun hour(at: Long): String = SimpleDateFormat("HH:mm", Locale.FRANCE).format(Date(at))

    private fun day(at: Long): String = SimpleDateFormat("dd/MM", Locale.FRANCE).format(Date(at))

    private fun openAlarm(context: Context): PendingIntent {
        val intent = Intent(context, AlarmActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(context, REQUEST_OPEN_ALARM, intent, IMMUTABLE)
    }

    private fun openApp(context: Context): PendingIntent? {
        val intent = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
        return PendingIntent.getActivity(context, REQUEST_OPEN_APP, intent, IMMUTABLE)
    }

    private fun post(context: Context, tag: String?, id: Int, notification: Notification) {
        try {
            manager(context)?.notify(tag, id, notification)
        } catch (e: Exception) {
            Log.w(TAG, "Notification non publiée", e)
        }
    }

    private fun manager(context: Context): NotificationManager? =
        context.getSystemService(NotificationManager::class.java)
}
