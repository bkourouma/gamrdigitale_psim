package ci.gamr.psimalerte.data

import android.os.NetworkOnMainThreadException
import ci.gamr.psimalerte.core.ResponseParser
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.HttpRetryException
import java.net.HttpURLConnection
import java.net.URL
import java.security.cert.CertificateException
import javax.net.ssl.SSLHandshakeException
import javax.net.ssl.SSLPeerUnverifiedException

/**
 * Client HTTP minimal, bloquant. Les redirections ne sont jamais suivies : la clé ne part qu'au PSIM appairé, le
 * jeton qu'au relais donné par lui.
 */
internal object PsimHttp {
    private const val TIMEOUT_MS = 8_000
    private const val MAX_BODY_BYTES = 1024 * 1024

    fun <T : Any> request(
        method: String,
        url: String,
        bearer: String?,
        body: String?,
        headers: Map<String, String> = emptyMap(),
        parse: (String) -> T?,
    ): ApiResult<T> {
        var connection: HttpURLConnection? = null
        return try {
            val opened = URL(url).openConnection() as HttpURLConnection
            connection = opened
            opened.requestMethod = method
            opened.connectTimeout = TIMEOUT_MS
            opened.readTimeout = TIMEOUT_MS
            opened.instanceFollowRedirects = false
            opened.useCaches = false
            opened.setRequestProperty("Accept", "application/json")
            if (bearer != null) opened.setRequestProperty("Authorization", "Bearer $bearer")
            for ((name, value) in headers) opened.setRequestProperty(name, value)
            if (body != null) {
                val bytes = body.toByteArray(Charsets.UTF_8)
                opened.doOutput = true
                opened.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                // Pas de renvoi silencieux : le code d'appairage est à usage unique.
                opened.setFixedLengthStreamingMode(bytes.size)
                opened.outputStream.use { it.write(bytes) }
            }
            val code = opened.responseCode
            if (code in 200..299) {
                val text = opened.inputStream.use { readLimited(it) }
                val value = if (text == null) null else parse(text)
                if (value == null) ApiResult.Unreadable else ApiResult.Ok(value)
            } else {
                val text = opened.errorStream?.use { readLimited(it) }
                ApiResult.HttpError(code, text?.let { ResponseParser.errorMessage(it) })
            }
        } catch (e: NetworkOnMainThreadException) {
            // Erreur de programmation : ne pas la déguiser en « PSIM injoignable ».
            throw e
        } catch (e: HttpRetryException) {
            connection?.disconnect()
            ApiResult.HttpError(e.responseCode(), null)
        } catch (e: Exception) {
            connection?.disconnect()
            if (isCertificateProblem(e)) ApiResult.BadCertificate else ApiResult.Unreachable
        }
    }

    private fun readLimited(stream: InputStream): String? {
        val out = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        while (true) {
            val read = stream.read(buffer)
            if (read < 0) break
            if (out.size() + read > MAX_BODY_BYTES) return null
            out.write(buffer, 0, read)
        }
        return out.toString("UTF-8")
    }

    private fun isCertificateProblem(error: Throwable): Boolean {
        var cause: Throwable? = error
        var depth = 0
        while (cause != null && depth < 10) {
            if (cause is SSLHandshakeException || cause is SSLPeerUnverifiedException || cause is CertificateException) {
                return true
            }
            cause = cause.cause
            depth++
        }
        return false
    }
}
