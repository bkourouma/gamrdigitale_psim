package ci.gamr.psimalerte.core

import org.json.JSONObject
import java.security.MessageDigest
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

// Relais Internet des « J'ai vu » : quand le PSIM est injoignable, le téléphone dépose une confirmation signée que le
// PSIM vient chercher. La clé d'appareil ne part jamais vers le relais : seulement une signature qui en dérive.

/** Donné par GET /api/alert/me. [token] prouve au relais que l'appareil appartient au site. */
data class RelayConfig(val url: String, val siteId: String, val token: String) {
    // Le jeton ne doit jamais se retrouver dans un journal.
    override fun toString(): String = "RelayConfig(url=$url, siteId=$siteId)"
}

object RelayAddress {
    private const val HTTPS = "https://"
    private const val MAX_LENGTH = 2048
    private val PATH = Regex("[A-Za-z0-9._~%!\$&'()*+,;=:@/-]*")

    /** « https://hôte[:port][/préfixe] » sans « / » final ; null sans https explicite, avec « ? », « # » ou « @ ». */
    fun normalize(input: String?): String? {
        val text = input?.trim() ?: return null
        if (text.length > MAX_LENGTH || !text.startsWith(HTTPS, ignoreCase = true)) return null
        val rest = text.substring(HTTPS.length)
        val slash = rest.indexOf('/')
        val authority = if (slash < 0) rest else rest.substring(0, slash)
        val path = if (slash < 0) "" else rest.substring(slash)
        if (authority.contains('?') || authority.contains('#') || !PATH.matches(path)) return null
        val origin = ServerAddress.normalize(HTTPS + authority) ?: return null
        return origin + path.trimEnd('/')
    }
}

object RelaySignature {
    private const val HMAC = "HmacSHA256"
    private const val DIGITS = "0123456789abcdef"

    /** SHA-256 de la clé d'appareil en hexadécimal minuscule : c'est ce que le PSIM garde. */
    fun deviceKeyHash(deviceKey: String): String =
        hex(MessageDigest.getInstance("SHA-256").digest(deviceKey.toByteArray(Charsets.UTF_8)))

    /** La clé HMAC est le texte de l'empreinte (64 caractères ASCII), pas les 32 octets décodés. */
    fun sign(deviceKey: String, siteId: String, deviceId: String, incidentId: String, ts: Long): String {
        val mac = Mac.getInstance(HMAC)
        mac.init(SecretKeySpec(deviceKeyHash(deviceKey).toByteArray(Charsets.US_ASCII), HMAC))
        return hex(mac.doFinal("ack\n$siteId\n$deviceId\n$incidentId\n$ts".toByteArray(Charsets.UTF_8)))
    }

    // À la main : aucune dépendance à la langue du téléphone.
    private fun hex(bytes: ByteArray): String {
        val out = StringBuilder(bytes.size * 2)
        for (byte in bytes) {
            val value = byte.toInt() and 0xff
            out.append(DIGITS[value shr 4]).append(DIGITS[value and 0x0f])
        }
        return out.toString()
    }
}

object RelayRequest {
    const val PATH = "/api/relay/ack"
    const val TOKEN_HEADER = "X-Relay-Token"

    fun body(
        deviceKey: String,
        siteId: String,
        deviceId: String,
        incidentId: String,
        ts: Long,
    ): String = JSONObject()
        .put("siteId", siteId)
        .put("deviceId", jsonId(deviceId))
        .put("incidentId", jsonId(incidentId))
        .put("ts", ts)
        .put("sig", RelaySignature.sign(deviceKey, siteId, deviceId, incidentId, ts))
        .toString()

    /** Nombre JSON pour un identifiant entier (FCM le transporte en chaîne), tant que son écriture ne change pas. */
    private fun jsonId(id: String): Any {
        val number = id.toLongOrNull()
        return if (number != null && number >= 0 && number.toString() == id) number else id
    }
}

/** Que faire après la réponse du relais. */
enum class RelayDecision { QUEUED, RETRY, GIVE_UP }

object RelayPolicy {
    /** [status] : code HTTP, ou null sans réponse exploitable (un 2xx n'arrive ici qu'avec « queued »). */
    fun decide(status: Int?): RelayDecision = when (status) {
        null -> RelayDecision.RETRY
        429 -> RelayDecision.RETRY
        in 200..299 -> RelayDecision.QUEUED
        in 400..499 -> RelayDecision.GIVE_UP
        else -> RelayDecision.RETRY
    }
}
