package ci.gamr.psimalerte.data

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import ci.gamr.psimalerte.core.AccessPolicy
import ci.gamr.psimalerte.core.AckDecision
import ci.gamr.psimalerte.core.AckPolicy
import ci.gamr.psimalerte.core.AckQueue
import ci.gamr.psimalerte.core.AckReport
import ci.gamr.psimalerte.core.AckRequest
import ci.gamr.psimalerte.core.Alarm
import ci.gamr.psimalerte.core.AlertFlow
import ci.gamr.psimalerte.core.PairCode
import ci.gamr.psimalerte.core.PairResponse
import ci.gamr.psimalerte.core.PendingAck
import ci.gamr.psimalerte.core.PushConfig
import ci.gamr.psimalerte.core.PushMessage
import ci.gamr.psimalerte.core.RelayConfig
import ci.gamr.psimalerte.core.RelayDecision
import ci.gamr.psimalerte.core.RelayPolicy
import ci.gamr.psimalerte.core.RelayRequest
import ci.gamr.psimalerte.core.ResponseParser
import ci.gamr.psimalerte.core.RingItem
import ci.gamr.psimalerte.core.RingState
import ci.gamr.psimalerte.core.ServerAddress
import ci.gamr.psimalerte.push.PushSetup
import ci.gamr.psimalerte.ring.Notifications
import ci.gamr.psimalerte.ring.WatchdogReceiver
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.Executors

/**
 * Seule porte d'entrée de ring/ et ui/ vers l'état d'alerte. Sûre entre threads : [lock] protège l'état et le
 * stockage ; aucun appel réseau n'est fait en le tenant. [generation] change à chaque appairage ou désappairage :
 * la réponse d'une requête partie avant est alors jetée.
 */
class AlertCenter private constructor(private val appContext: Context) {

    interface Listener {
        /** Appelé sur le thread principal dès que la sonnerie ou l'état a pu changer. */
        fun onAlertChanged()
    }

    private class Session(val generation: Int, val baseUrl: String, val key: String)

    private val lock = Any()
    private val ackLock = Any()
    private val syncLock = Any()
    private val store = Store(appContext)
    private val listeners = CopyOnWriteArraySet<Listener>()
    private val main = Handler(Looper.getMainLooper())
    private val io = Executors.newSingleThreadExecutor()

    // Tout ce qui suit est protégé par `lock`.
    private var flow = AlertFlow(
        RingState.fromJson(store.ringJson),
        AckQueue.fromJson(store.acksJson),
        AckReport.fromJson(store.ackReportJson),
    )
    private var cachedRelay: RelayConfig? = null
    private var generation = 0
    private var cachedKey: String? = null
    private var reachability = Reachability.UNKNOWN
    private var nextMeAt = 0L

    // Le jeton est renvoyé une fois par vie du processus : le PSIM a pu l'oublier entre-temps.
    private var tokenSentThisProcess: String? = null

    val isPaired: Boolean
        get() = synchronized(lock) { store.baseUrl != null && deviceKeyLocked() != null }

    fun status(): CenterStatus = synchronized(lock) {
        CenterStatus(
            paired = store.baseUrl != null && deviceKeyLocked() != null,
            suspended = store.suspended,
            baseUrl = store.baseUrl,
            siteName = store.siteName,
            label = store.label,
            reachability = reachability,
            lastContactAt = store.lastContactAt.takeIf { it > 0 },
            pendingAcks = flow.acks.untransmittedCount,
            pushState = pushStateLocked(),
            lastAck = flow.lastAck,
            keyUnreadable = hasStoredPairingLocked() && deviceKeyLocked() == null,
        )
    }

    fun ringing(): List<RingItem> = synchronized(lock) { flow.ring.ringing() }

    /** Alarmes ouvertes qui ne sonnent pas, d'après le dernier sondage réussi. */
    fun watching(): List<Alarm> = synchronized(lock) {
        if (store.suspended || store.baseUrl == null) emptyList() else flow.watching()
    }

    /** Heure du serveur estimée, à comparer à [RingItem.since]. */
    fun serverNow(): Long = synchronized(lock) { flow.ring.serverNow(System.currentTimeMillis()) }

    /** Bloquant : jamais sur le thread principal. Un échec laisse l'appairage précédent intact. */
    fun pair(baseUrl: String, code: String): PairOutcome {
        val url = ServerAddress.normalize(baseUrl) ?: return PairOutcome.InvalidAddress
        val cleanCode = PairCode.normalize(code) ?: return PairOutcome.InvalidCode
        // Le code est à usage unique : vérifier avant de l'envoyer que ce téléphone saura protéger la clé.
        if (SecretBox.encrypt("essai") == null) return PairOutcome.ServerError(KEYSTORE_FAILURE)
        val body = JSONObject().put("code", cleanCode).put("platform", "android").toString()
        val result = PsimHttp.request("POST", "$url/api/alert/pair", null, body) { ResponseParser.pair(it) }
        return when (result) {
            is ApiResult.Ok -> adopt(url, result.value)
            is ApiResult.HttpError -> when {
                result.code == 429 -> PairOutcome.TooManyAttempts
                result.code in 400..499 -> PairOutcome.Refused(result.message)
                else -> PairOutcome.ServerError(result.message ?: "HTTP ${result.code}")
            }
            ApiResult.Unreachable -> PairOutcome.Unreachable
            ApiResult.BadCertificate -> PairOutcome.CertificateNotTrusted
            ApiResult.Unreadable -> PairOutcome.ServerError(null)
        }
    }

    fun unpair() {
        synchronized(lock) {
            resetMemoryLocked()
            store.clear()
            SecretBox.forget()
        }
        // Plus d'appairage : plus rien à relancer ni à signaler comme arrêté.
        WatchdogReceiver.cancel(appContext)
        Notifications.cancelStopped(appContext)
        PushSetup.reset(appContext)
        notifyChanged()
    }

    /** Bloquant : appelé en boucle par le service d'alerte. */
    fun sync() {
        synchronized(syncLock) {
            flushAcks()
            // Déjà confiés au relais : envoi direct seulement après un sondage, qui dit s'ils ont encore un sens.
            if (pollAlarms()) flushAcks(relayedOnly = true)
            refreshMeIfDue()
            sendPushTokenIfNeeded()
        }
        notifyChanged()
    }

    /**
     * Non bloquant : la sonnerie s'arrête tout de suite, l'envoi au PSIM, ou à défaut au relais Internet, suit (et est
     * réessayé par [sync]).
     */
    fun acknowledge(keys: Collection<String>) {
        val wanted = keys.toList()
        synchronized(lock) {
            flow.acknowledge(wanted, System.currentTimeMillis())
            saveAlertsLocked()
        }
        notifyChanged()
        io.execute {
            flushAcks()
            notifyChanged()
        }
    }

    fun handlePush(data: Map<String, String>): PushOutcome {
        val message = PushMessage.parse(data) ?: return PushOutcome.Ignored
        synchronized(lock) {
            // On ne regarde pas le déchiffrement : un raté passager du coffre de clés ne doit pas taire une alarme.
            // Un appareil suspendu sonne quand même : le PSIM a pu le réactiver entre-temps.
            if (!hasStoredPairingLocked()) return PushOutcome.Ignored
            if (!message.ring) return PushOutcome.Info(message.title.ifEmpty { "Alerte PSIM" }, message.body)
            if (!flow.push(message, System.currentTimeMillis()).rings) return PushOutcome.Ignored
            saveAlertsLocked()
        }
        notifyChanged()
        return PushOutcome.Ring
    }

    fun onNewPushToken(token: String) {
        acceptToken(token, null)
    }

    /** « Tester la sonnerie ». */
    fun startSoundTest() {
        synchronized(lock) {
            flow.ring.startLocalTest(System.currentTimeMillis())
            saveAlertsLocked()
        }
        notifyChanged()
    }

    fun addListener(listener: Listener) {
        listeners.add(listener)
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    /** Au démarrage du processus (y compris réveillé par FCM) : réapplique la configuration Firebase mémorisée. */
    internal fun restorePush() {
        val config = synchronized(lock) {
            if (hasStoredPairingLocked()) store.pushConfig else null
        } ?: return
        PushSetup.init(appContext, config)
    }

    private fun adopt(url: String, response: PairResponse): PairOutcome {
        val encrypted = SecretBox.encrypt(response.deviceKey) ?: return PairOutcome.ServerError(KEYSTORE_FAILURE)
        synchronized(lock) {
            resetMemoryLocked()
            cachedKey = response.deviceKey
            reachability = Reachability.OK
            store.savePairing(
                url, encrypted, response.deviceId, response.label, response.siteName, System.currentTimeMillis(),
            )
        }
        // Supprime le jeton de l'ancien appairage : l'ancien PSIM ne doit plus pouvoir faire sonner.
        PushSetup.reset(appContext)
        notifyChanged()
        return PairOutcome.Success
    }

    private fun resetMemoryLocked() {
        generation++
        flow = AlertFlow()
        cachedKey = null
        cachedRelay = null
        reachability = Reachability.UNKNOWN
        nextMeAt = 0L
        tokenSentThisProcess = null
    }

    private fun deviceKeyLocked(): String? {
        val cached = cachedKey
        if (cached != null) return cached
        val encrypted = store.encryptedKey ?: return null
        val key = SecretBox.decrypt(encrypted)
        cachedKey = key
        return key
    }

    private fun relayLocked(): RelayConfig? {
        val cached = cachedRelay
        if (cached != null) return cached
        val url = store.relayUrl ?: return null
        val siteId = store.relaySiteId ?: return null
        val token = SecretBox.decrypt(store.encryptedRelayToken ?: return null) ?: return null
        val relay = RelayConfig(url, siteId, token)
        cachedRelay = relay
        return relay
    }

    private fun saveRelayLocked(relay: RelayConfig?) {
        if (relay != null && relay == relayLocked()) return
        // Jeton impossible à chiffrer : mieux vaut pas de relais que l'ancien.
        val encrypted = relay?.let { SecretBox.encrypt(it.token) }
        if (relay == null || encrypted == null) {
            cachedRelay = null
            store.saveRelay(null, null, null)
        } else {
            cachedRelay = relay
            store.saveRelay(relay.url, relay.siteId, encrypted)
        }
    }

    private fun hasStoredPairingLocked(): Boolean = store.baseUrl != null && store.encryptedKey != null

    private fun pushStateLocked(): PushState = when {
        store.pushConfig == null -> PushState.NOT_CONFIGURED
        store.sentPushToken != null -> PushState.READY
        else -> PushState.UNAVAILABLE
    }

    private fun saveAlertsLocked() {
        store.saveAlerts(flow.ring.toJson(), flow.acks.toJson(), flow.lastAck?.toJson())
    }

    /** Tient « suspendu ou retiré » à jour d'après une réponse du PSIM à un appel authentifié (jamais du relais). */
    private fun noteAccessLocked(result: ApiResult<*>) {
        val before = store.suspended
        val after = AccessPolicy.suspendedAfter(before, statusOf(result))
        if (after == before) return
        store.suspended = after
        // Réactivé : le PSIM a pu oublier le jeton push et changer la configuration pendant la suspension.
        if (!after) {
            tokenSentThisProcess = null
            nextMeAt = 0L
        }
    }

    /** null si non appairé ou clé illisible. Un appareil suspendu continue d'appeler : c'est ainsi qu'il reprend. */
    private fun session(): Session? {
        return synchronized(lock) {
            val url = store.baseUrl ?: return null
            val key = deviceKeyLocked() ?: return null
            Session(generation, url, key)
        }
    }

    /**
     * PSIM d'abord, relais Internet si le PSIM est injoignable ou en panne. [relayedOnly] : uniquement l'envoi direct
     * de ceux que le relais a déjà acceptés.
     */
    private fun flushAcks(relayedOnly: Boolean = false) {
        synchronized(ackLock) {
            val session = session() ?: return
            val pending = synchronized(lock) {
                if (flow.expire(System.currentTimeMillis())) saveAlertsLocked()
                flow.acks.pending().filter { (it.relayedAt != null) == relayedOnly }
            }
            var psimSilent = false
            var relaySilent = false
            for (ack in pending) {
                val wanted = synchronized(lock) { session.generation == generation && flow.acks.contains(ack) }
                if (!wanted) continue
                var status: Int? = null
                // Inutile d'attendre le PSIM pour les suivants s'il ne répond pas ; le relais, lui, reste à essayer.
                if (!psimSilent) {
                    val url = session.baseUrl + "/api/alert/alarms/" +
                        URLEncoder.encode(ack.incidentId, "UTF-8") + "/ack"
                    val result = PsimHttp.request("POST", url, session.key, AckRequest.body(ack)) {
                        ResponseParser.ackReply(it)
                    }
                    status = statusOf(result)
                    settleDirect(session, ack, result)
                    // Accès refusé : inutile d'essayer les suivants, tous restent en file.
                    if (AckPolicy.decide(status) == AckDecision.UNAUTHORIZED) break
                    psimSilent = result is ApiResult.Unreachable || result is ApiResult.BadCertificate
                }
                if (AckPolicy.mayRelay(status) && !relayedOnly && !relaySilent) {
                    relaySilent = !sendToRelay(session, ack)
                }
            }
        }
    }

    /** Applique la réponse du PSIM à [ack]. */
    private fun settleDirect(session: Session, ack: PendingAck, result: ApiResult<*>) {
        synchronized(lock) {
            if (session.generation != generation) return
            noteAccessLocked(result)
            if (!flow.directReply(ack, statusOf(result), System.currentTimeMillis())) return
            saveAlertsLocked()
        }
        notifyChanged()
    }

    /**
     * Dépose [ack] au relais, s'il y en a un et que l'entrée s'y prête. Faux : le relais ne répond pas, inutile
     * d'essayer les suivants cette fois. Ses réponses ne disent rien de l'appareil : l'accès n'est pas touché ici.
     */
    private fun sendToRelay(session: Session, ack: PendingAck): Boolean {
        val (relay, deviceId, sentAt) = synchronized(lock) {
            if (session.generation != generation) return false
            val config = relayLocked() ?: return false
            val id = store.deviceId?.takeIf { it.isNotEmpty() } ?: return false
            val now = flow.ring.serverNow(System.currentTimeMillis())
            if (!flow.acks.canRelay(ack, now)) return true
            Triple(config, id, now)
        }
        val body = RelayRequest.body(session.key, relay.siteId, deviceId, ack.incidentId, ack.ackedAt)
        val headers = mapOf(RelayRequest.TOKEN_HEADER to relay.token)
        // Pas d'en-tête Authorization : la clé d'appareil ne part qu'au PSIM.
        val result = PsimHttp.request("POST", relay.url + RelayRequest.PATH, null, body, headers) {
            ResponseParser.relayQueued(it)
        }
        val decision = RelayPolicy.decide(statusOf(result))
        synchronized(lock) {
            if (session.generation != generation) return false
            if (!flow.relayReply(ack, decision, sentAt, System.currentTimeMillis())) {
                return decision != RelayDecision.RETRY
            }
            saveAlertsLocked()
        }
        notifyChanged()
        return true
    }

    private fun statusOf(result: ApiResult<*>): Int? = when (result) {
        is ApiResult.Ok -> 200
        is ApiResult.HttpError -> result.code
        else -> null
    }

    /** Vrai si le PSIM a donné ses alarmes. */
    private fun pollAlarms(): Boolean {
        val session = session() ?: return false
        val before = synchronized(lock) { flow.beginPoll() }
        val start = System.currentTimeMillis()
        val result = PsimHttp.request("GET", session.baseUrl + "/api/alert/alarms", session.key, null) {
            ResponseParser.alarms(it)
        }
        val end = System.currentTimeMillis()
        synchronized(lock) {
            if (session.generation != generation) return false
            noteAccessLocked(result)
            if (result !is ApiResult.Ok) {
                noteFailureLocked(result)
                return false
            }
            reachability = Reachability.OK
            flow.poll(before, result.value, start + (end - start) / 2)
            store.lastContactAt = end
            saveAlertsLocked()
        }
        return true
    }

    private fun noteFailureLocked(result: ApiResult<*>) {
        reachability = when (result) {
            is ApiResult.Ok -> Reachability.OK
            // 401 et 429 : le PSIM répond bien. Autre erreur : les alarmes n'arrivent pas.
            is ApiResult.HttpError ->
                if (result.code == 401 || result.code == 429) Reachability.OK else Reachability.UNREACHABLE
            ApiResult.BadCertificate -> Reachability.BAD_CERTIFICATE
            ApiResult.Unreachable -> Reachability.UNREACHABLE
            ApiResult.Unreadable -> Reachability.UNREACHABLE
        }
    }

    private fun refreshMeIfDue() {
        val session = session() ?: return
        val now = SystemClock.elapsedRealtime()
        synchronized(lock) {
            if (now < nextMeAt) return
            nextMeAt = now + ME_RETRY_MS
        }
        val result = PsimHttp.request("GET", session.baseUrl + "/api/alert/me", session.key, null) {
            ResponseParser.me(it)
        }
        var wanted: PushConfig? = null
        var removed = false
        synchronized(lock) {
            if (session.generation != generation) return
            noteAccessLocked(result)
            if (result !is ApiResult.Ok) return
            nextMeAt = now + ME_PERIOD_MS
            val me = result.value
            store.saveDevice(me.deviceId, me.label, me.level, me.siteName)
            saveRelayLocked(me.relay)
            val previous = store.pushConfig
            if (me.push != previous) {
                store.savePushConfig(me.push)
                store.pushToken = null
                store.sentPushToken = null
                tokenSentThisProcess = null
            }
            wanted = me.push
            removed = me.push == null && previous != null
        }
        if (removed) PushSetup.reset(appContext)
        // Redemandé à chaque passage : couvre un premier échec et le renouvellement du jeton.
        wanted?.let { requestPushToken(session.generation, it) }
    }

    private fun requestPushToken(expected: Int, config: PushConfig) {
        PushSetup.requestToken(appContext, config) { token ->
            if (token != null) acceptToken(token, expected)
        }
    }

    private fun acceptToken(token: String, expected: Int?) {
        synchronized(lock) {
            if (expected != null && expected != generation) return
            if (token.isBlank() || !hasStoredPairingLocked()) return
            store.pushToken = token
        }
        io.execute {
            sendPushTokenIfNeeded()
            notifyChanged()
        }
    }

    private fun sendPushTokenIfNeeded() {
        val session = session() ?: return
        val token = synchronized(lock) {
            if (store.pushConfig == null) null else store.pushToken?.takeIf { it != tokenSentThisProcess }
        } ?: return
        val body = JSONObject().put("pushToken", token).toString()
        val result = PsimHttp.request("PUT", session.baseUrl + "/api/alert/push-token", session.key, body) { Unit }
        synchronized(lock) {
            if (session.generation != generation) return
            noteAccessLocked(result)
            if (result is ApiResult.Ok) {
                tokenSentThisProcess = token
                store.sentPushToken = token
            }
        }
    }

    private fun notifyChanged() {
        main.post {
            for (listener in listeners) listener.onAlertChanged()
        }
    }

    companion object {
        private const val ME_PERIOD_MS = 5 * 60_000L
        private const val ME_RETRY_MS = 30_000L
        private const val KEYSTORE_FAILURE = "Ce téléphone ne peut pas protéger la clé d'appareil."

        @Volatile
        private var instance: AlertCenter? = null

        fun get(context: Context): AlertCenter = instance ?: synchronized(this) {
            instance ?: AlertCenter(context.applicationContext).also { instance = it }
        }
    }
}
