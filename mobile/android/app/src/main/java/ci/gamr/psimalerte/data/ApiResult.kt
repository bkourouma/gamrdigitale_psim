package ci.gamr.psimalerte.data

/** Résultat d'un appel au PSIM. */
internal sealed class ApiResult<out T> {
    data class Ok<T>(val value: T) : ApiResult<T>()

    /** Le PSIM a répondu par une erreur ; [message] vient de {error:"…"}. */
    data class HttpError(val code: Int, val message: String?) : ApiResult<Nothing>()

    object Unreachable : ApiResult<Nothing>()

    object BadCertificate : ApiResult<Nothing>()

    object Unreadable : ApiResult<Nothing>()
}
