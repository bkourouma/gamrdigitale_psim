package ci.gamr.psimalerte.core

import org.json.JSONObject

// Lecture tolérante du JSON et des textes reçus. Attention : optString() d'org.json renvoie la chaîne "null"
// pour une valeur JSON null ; on passe toujours par isNull().

private val SAFE_ID = Regex("[A-Za-z0-9._:-]{1,128}")

/** Identifiant utilisable dans une adresse : jamais de « / », d'espace ni de « .. » venant d'un message hostile. */
internal fun safeId(value: String?): String? {
    val id = value?.trim() ?: return null
    return id.takeIf { SAFE_ID.matches(it) && it != "." && it != ".." && it != "null" }
}

/** Texte affichable : caractères de contrôle remplacés, longueur bornée. */
internal fun cleanText(value: String?, max: Int = 300): String {
    if (value == null) return ""
    val flat = StringBuilder()
    for (c in value) flat.append(if (c.isISOControl()) ' ' else c)
    return flat.toString().trim().take(max)
}

/** Chaîne, nombre ou booléen en texte ; null si absent, null JSON, objet ou tableau. */
internal fun JSONObject.text(name: String): String? {
    if (isNull(name)) return null
    return when (val value = opt(name)) {
        is String -> value
        is Boolean -> value.toString()
        is Int, is Long -> value.toString()
        is Number -> {
            val d = value.toDouble()
            if (d % 1.0 == 0.0 && Math.abs(d) < 1e15) d.toLong().toString() else value.toString()
        }
        else -> null
    }
}

internal fun JSONObject.clean(name: String): String = cleanText(text(name))

internal fun JSONObject.long(name: String): Long? {
    if (isNull(name)) return null
    return when (val value = opt(name)) {
        is Number -> value.toLong()
        is String -> value.trim().toLongOrNull()
        else -> null
    }
}

internal fun JSONObject.bool(name: String): Boolean? {
    if (isNull(name)) return null
    return when (val value = opt(name)) {
        is Boolean -> value
        is Number -> value.toInt() != 0
        is String -> when (value.trim().lowercase()) {
            "1", "true" -> true
            "0", "false" -> false
            else -> null
        }
        else -> null
    }
}
