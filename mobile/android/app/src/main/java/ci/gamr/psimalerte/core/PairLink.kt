package ci.gamr.psimalerte.core

import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder
import java.util.Locale

/** Demande d'appairage déjà normalisée : l'adresse est en https, le code fait 10 caractères. */
data class PairRequest(val baseUrl: String, val code: String)

object ServerAddress {
    private const val MAX_LENGTH = 2048
    private val SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*)://")
    private val HOSTNAME = Regex("[A-Za-z0-9_]([A-Za-z0-9_.-]{0,251}[A-Za-z0-9_.])?")
    private val IPV6 = Regex("\\[[0-9A-Fa-f:.]{2,45}\\]")
    private val PORT = Regex("[0-9]{1,5}")

    /**
     * « 192.168.1.10:4000/x?y » donne « https://192.168.1.10:4000 ». null si l'adresse est inutilisable ou en http://.
     * Les adresses avec « utilisateur@ » ou « \ » sont refusées : elles servent à tromper sur la destination.
     */
    fun normalize(input: String): String? {
        val text = input.trim()
        if (text.isEmpty() || text.length > MAX_LENGTH) return null
        if (text.any { it == '\\' || it.isWhitespace() || it.isISOControl() }) return null

        val scheme = SCHEME.find(text)
        val rest = if (scheme == null) {
            text
        } else {
            if (!scheme.groupValues[1].equals("https", ignoreCase = true)) return null
            text.substring(scheme.value.length)
        }
        val authority = rest.takeWhile { it != '/' && it != '?' && it != '#' }.toString()
        if (authority.isEmpty() || authority.contains('@')) return null

        val host: String
        val portText: String?
        if (authority.startsWith("[")) {
            val end = authority.indexOf(']')
            if (end < 0) return null
            host = authority.substring(0, end + 1)
            val tail = authority.substring(end + 1)
            if (tail.isNotEmpty() && !tail.startsWith(":")) return null
            portText = if (tail.isEmpty()) null else tail.substring(1)
            if (!IPV6.matches(host)) return null
        } else {
            val colon = authority.indexOf(':')
            host = if (colon < 0) authority else authority.substring(0, colon)
            portText = if (colon < 0) null else authority.substring(colon + 1)
            if (!HOSTNAME.matches(host)) return null
        }

        var port: Int? = null
        if (portText != null) {
            if (!PORT.matches(portText)) return null
            port = portText.toInt()
            if (port < 1 || port > 65535) return null
        }
        val suffix = if (port == null) "" else ":$port"
        return "https://" + host.lowercase(Locale.ROOT) + suffix
    }
}

object PairCode {
    private val FORMAT = Regex("[A-Z0-9]{10}")

    /** Majuscules, sans espaces ni tirets ; null si le résultat n'a pas exactement 10 caractères [A-Z0-9]. */
    fun normalize(input: String): String? {
        if (input.length > 64) return null
        val code = input
            .filterNot { it.isWhitespace() || Character.isSpaceChar(it) || it == '-' }
            .toString()
            .uppercase(Locale.ROOT)
        return code.takeIf { FORMAT.matches(it) }
    }
}

object PairLink {
    /** Lit « psimalerte://pair?url=…&code=… ». null pour tout autre lien, paramètre manquant, répété ou invalide. */
    fun parse(uri: String): PairRequest? {
        val text = uri.trim()
        if (text.length > 4096) return null
        val parsed = try {
            URI(text)
        } catch (e: URISyntaxException) {
            return null
        }
        if (!"psimalerte".equals(parsed.scheme, ignoreCase = true)) return null
        if (!"pair".equals(parsed.authority, ignoreCase = true)) return null
        val path = parsed.path
        if (!path.isNullOrEmpty() && path != "/") return null
        val query = parsed.rawQuery ?: return null

        var url: String? = null
        var code: String? = null
        for (part in query.split('&')) {
            val separator = part.indexOf('=')
            if (separator <= 0) continue
            val value = decode(part.substring(separator + 1)) ?: return null
            when (part.substring(0, separator)) {
                "url" -> {
                    if (url != null) return null
                    url = value
                }
                "code" -> {
                    if (code != null) return null
                    code = value
                }
            }
        }
        val baseUrl = ServerAddress.normalize(url ?: return null) ?: return null
        val cleanCode = PairCode.normalize(code ?: return null) ?: return null
        return PairRequest(baseUrl, cleanCode)
    }

    private fun decode(value: String): String? = try {
        URLDecoder.decode(value, "UTF-8")
    } catch (e: IllegalArgumentException) {
        null
    }
}
