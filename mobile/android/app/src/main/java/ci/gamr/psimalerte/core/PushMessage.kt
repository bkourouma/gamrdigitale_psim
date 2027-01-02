package ci.gamr.psimalerte.core

/** Message FCM « data » du PSIM (tous les champs arrivent en chaînes). */
data class PushMessage(
    val kind: String,
    val incidentId: String?,
    val ring: Boolean,
    val severity: String,
    val title: String,
    val body: String,
    val zone: String,
    val sentAt: Long?,
) {
    val isTest: Boolean get() = kind == "test"

    companion object {
        /**
         * null : message qui ne vient pas du PSIM. La valeur de « v » n'est pas contrôlée au-delà de sa présence :
         * une version future avec ring=1 doit tout de même faire sonner.
         */
        fun parse(data: Map<String, String>): PushMessage? {
            val kind = cleanText(data["kind"], 32)
            val ring = data["ring"]?.trim()
            if (data["v"] == null || (kind.isEmpty() && ring == null)) return null
            return PushMessage(
                kind = kind,
                incidentId = safeId(data["incidentId"]),
                ring = ring == "1",
                severity = cleanText(data["severity"], 32),
                title = cleanText(data["title"]),
                body = cleanText(data["body"], 1000),
                zone = cleanText(data["zone"]),
                sentAt = data["sentAt"]?.trim()?.toLongOrNull()?.takeIf { it > 0 },
            )
        }
    }
}
