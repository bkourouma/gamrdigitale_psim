package ci.gamr.psimalerte.data

import android.content.Context
import android.content.SharedPreferences
import ci.gamr.psimalerte.core.PushConfig

/**
 * Persistance (SharedPreferences). Ce qui doit survivre à un arrêt brutal du processus (appairage, sonnerie, file
 * d'acquittement, suspension) est écrit avec commit() ; le reste avec apply().
 */
internal class Store(context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("psim_alerte", Context.MODE_PRIVATE)

    val baseUrl: String? get() = prefs.getString(BASE_URL, null)
    val encryptedKey: String? get() = prefs.getString(KEY, null)
    val siteName: String? get() = prefs.getString(SITE_NAME, null)
    val label: String? get() = prefs.getString(LABEL, null)
    val deviceId: String? get() = prefs.getString(DEVICE_ID, null)
    val relayUrl: String? get() = prefs.getString(RELAY_URL, null)
    val relaySiteId: String? get() = prefs.getString(RELAY_SITE_ID, null)
    val encryptedRelayToken: String? get() = prefs.getString(RELAY_TOKEN, null)
    val ackReportJson: String? get() = prefs.getString(ACK_REPORT, null)
    val ringJson: String? get() = prefs.getString(RING, null)
    val acksJson: String? get() = prefs.getString(ACKS, null)

    /** Le PSIM a répondu 401 : appareil suspendu ou retiré, jusqu'à sa prochaine réponse réussie. */
    var suspended: Boolean
        get() = prefs.getBoolean(SUSPENDED, false)
        set(value) {
            prefs.edit().putBoolean(SUSPENDED, value).commit()
        }

    /** 0 : jamais. */
    var lastContactAt: Long
        get() = prefs.getLong(LAST_CONTACT, 0L)
        set(value) {
            prefs.edit().putLong(LAST_CONTACT, value).apply()
        }

    var pushToken: String?
        get() = prefs.getString(PUSH_TOKEN, null)
        set(value) {
            prefs.edit().putString(PUSH_TOKEN, value).apply()
        }

    /** Dernier jeton que le PSIM a accepté. */
    var sentPushToken: String?
        get() = prefs.getString(SENT_TOKEN, null)
        set(value) {
            prefs.edit().putString(SENT_TOKEN, value).apply()
        }

    val pushConfig: PushConfig?
        get() {
            val projectId = prefs.getString(PROJECT_ID, null) ?: return null
            val appId = prefs.getString(APP_ID, null) ?: return null
            val apiKey = prefs.getString(API_KEY, null) ?: return null
            val senderId = prefs.getString(SENDER_ID, null) ?: return null
            return PushConfig(projectId, appId, apiKey, senderId)
        }

    fun savePushConfig(config: PushConfig?) {
        prefs.edit()
            .putString(PROJECT_ID, config?.projectId)
            .putString(APP_ID, config?.appId)
            .putString(API_KEY, config?.apiKey)
            .putString(SENDER_ID, config?.senderId)
            .commit()
    }

    /** Tout à null efface le relais. */
    fun saveRelay(url: String?, siteId: String?, encryptedToken: String?) {
        prefs.edit()
            .putString(RELAY_URL, url)
            .putString(RELAY_SITE_ID, siteId)
            .putString(RELAY_TOKEN, encryptedToken)
            .commit()
    }

    /** Nouvel appairage : efface tout l'ancien état en une seule écriture. */
    fun savePairing(baseUrl: String, encryptedKey: String, deviceId: String, label: String, siteName: String, now: Long) {
        prefs.edit()
            .clear()
            .putString(BASE_URL, baseUrl)
            .putString(KEY, encryptedKey)
            .putString(DEVICE_ID, deviceId)
            .putString(LABEL, label)
            .putString(SITE_NAME, siteName)
            .putLong(LAST_CONTACT, now)
            .commit()
    }

    fun saveDevice(deviceId: String, label: String, level: String, siteName: String) {
        prefs.edit()
            .putString(DEVICE_ID, deviceId)
            .putString(LABEL, label)
            .putString(LEVEL, level)
            .putString(SITE_NAME, siteName)
            .apply()
    }

    fun saveAlerts(ringJson: String, acksJson: String, ackReportJson: String?) {
        prefs.edit()
            .putString(RING, ringJson)
            .putString(ACKS, acksJson)
            .putString(ACK_REPORT, ackReportJson)
            .commit()
    }

    fun clear() {
        prefs.edit().clear().commit()
    }

    private companion object {
        const val BASE_URL = "baseUrl"
        const val KEY = "deviceKeyEncrypted"
        const val DEVICE_ID = "deviceId"
        const val LABEL = "label"
        const val SITE_NAME = "siteName"
        const val LEVEL = "level"
        const val PROJECT_ID = "pushProjectId"
        const val APP_ID = "pushAppId"
        const val API_KEY = "pushApiKey"
        const val SENDER_ID = "pushSenderId"
        const val PUSH_TOKEN = "pushToken"
        const val SENT_TOKEN = "sentPushToken"
        const val RING = "ringState"
        const val ACKS = "ackQueue"
        const val LAST_CONTACT = "lastContactAt"
        // Nom enregistré d'origine, gardé pour relire l'état des téléphones déjà installés.
        const val SUSPENDED = "revoked"
        const val RELAY_URL = "relayUrl"
        const val RELAY_SITE_ID = "relaySiteId"
        const val RELAY_TOKEN = "relayTokenEncrypted"
        const val ACK_REPORT = "ackReport"
    }
}
