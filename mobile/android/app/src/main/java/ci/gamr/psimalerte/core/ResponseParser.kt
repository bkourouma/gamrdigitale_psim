package ci.gamr.psimalerte.core

import org.json.JSONObject

/** Analyse des réponses du PSIM. Chaque fonction renvoie null pour une réponse illisible, sans jamais planter. */
object ResponseParser {
    // Caractères ASCII visibles seulement : la clé part dans un en-tête HTTP.
    private val DEVICE_KEY = Regex("[!-~]{1,512}")
    private val RELAY_TOKEN = Regex("[0-9A-Fa-f]{1,512}")

    fun pair(body: String): PairResponse? = guarded {
        val root = JSONObject(body)
        val key = root.text("deviceKey")?.takeIf { DEVICE_KEY.matches(it) } ?: return@guarded null
        PairResponse(key, root.clean("deviceId"), root.clean("label"), root.clean("siteName"))
    }

    fun me(body: String): MeInfo? = guarded {
        val root = JSONObject(body)
        val deviceId = root.text("deviceId") ?: return@guarded null
        MeInfo(
            deviceId = cleanText(deviceId),
            label = root.clean("label"),
            level = root.clean("level"),
            siteName = root.clean("siteName"),
            push = root.optJSONObject("push")?.let { pushConfig(it) },
            relay = root.optJSONObject("relay")?.let { relayConfig(it) },
        )
    }

    /** Réponse à un « J'ai vu » : {alarm:{…}}. Autre chose (portail captif) : le PSIM n'a pas répondu. */
    fun ackReply(body: String): Unit? = guarded {
        if (JSONObject(body).optJSONObject("alarm") == null) null else Unit
    }

    /** Réponse du relais : {status:"queued"}. */
    fun relayQueued(body: String): Unit? = guarded {
        if (JSONObject(body).text("status") == "queued") Unit else null
    }

    /**
     * Sans tableau « alarms » la réponse est illisible : la prendre pour « aucune alarme » ferait oublier des
     * éléments. Une entrée sans identifiant utilisable est ignorée, les autres sont gardées.
     */
    fun alarms(body: String): AlarmsSnapshot? = guarded {
        val root = JSONObject(body)
        val array = root.optJSONArray("alarms") ?: return@guarded null
        val alarms = ArrayList<Alarm>()
        for (index in 0 until array.length()) {
            val entry = array.optJSONObject(index) ?: continue
            alarms.add(alarm(entry) ?: continue)
        }
        val test = root.optJSONObject("test")?.let { t ->
            val id = cleanText(t.text("id"), 128)
            if (id.isEmpty()) null else TestAlert(id, t.long("sentAt"))
        }
        AlarmsSnapshot(root.long("serverTime"), alarms, test)
    }

    /** Message d'une réponse d'erreur {error:"…"}, ou null. */
    fun errorMessage(body: String): String? = guarded {
        JSONObject(body).clean("error").takeIf { it.isNotEmpty() }
    }

    private fun alarm(entry: JSONObject): Alarm? {
        val id = safeId(entry.text("id")) ?: return null
        val status = entry.clean("status")
        return Alarm(
            id = id,
            severity = entry.clean("severity"),
            title = entry.clean("title"),
            zone = entry.clean("zone"),
            floor = entry.clean("floor"),
            category = entry.clean("category"),
            openedAt = entry.long("openedAt"),
            status = status,
            ackedAt = entry.long("ackedAt"),
            ackedBy = entry.text("ackedBy")?.let { cleanText(it) },
            ring = entry.bool("ring") ?: (status.isEmpty() || status == "open"),
        )
    }

    private fun pushConfig(push: JSONObject): PushConfig? {
        val projectId = push.clean("projectId")
        val appId = push.clean("appId")
        val apiKey = push.clean("apiKey")
        val senderId = push.clean("senderId")
        if (projectId.isEmpty() || appId.isEmpty() || apiKey.isEmpty() || senderId.isEmpty()) return null
        return PushConfig(projectId, appId, apiKey, senderId)
    }

    // siteId entre tel quel dans la signature : il est refusé s'il faudrait le retoucher.
    private fun relayConfig(relay: JSONObject): RelayConfig? {
        val url = RelayAddress.normalize(relay.text("url")) ?: return null
        val siteId = relay.text("siteId")?.takeIf { safeId(it) == it } ?: return null
        val token = relay.text("token")?.takeIf { RELAY_TOKEN.matches(it) } ?: return null
        return RelayConfig(url, siteId, token)
    }

    // StackOverflowError : un JSON démesurément imbriqué ne doit pas faire tomber l'application.
    private inline fun <T> guarded(block: () -> T?): T? = try {
        block()
    } catch (e: Exception) {
        null
    } catch (e: StackOverflowError) {
        null
    }
}
