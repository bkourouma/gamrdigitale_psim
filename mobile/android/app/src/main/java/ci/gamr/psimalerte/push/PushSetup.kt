package ci.gamr.psimalerte.push

import android.content.Context
import ci.gamr.psimalerte.core.PushConfig
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Firebase initialisé à l'exécution avec la configuration donnée par le PSIM (aucun google-services.json).
 * Rien n'est fait sans configuration ; aucune erreur (téléphone sans services Google) ne remonte à l'appelant.
 * [requestToken] et [reset] passent par un même thread : ils s'exécutent dans l'ordre des appels.
 */
internal object PushSetup {
    private val lock = Any()
    private val worker = Executors.newSingleThreadExecutor()

    /** Rapide et sans réseau : appelable depuis Application.onCreate. */
    fun init(context: Context, config: PushConfig): Boolean {
        val app = context.applicationContext
        return synchronized(lock) {
            try {
                val existing = defaultApp(app)
                if (existing == null || !matches(existing.options, config)) {
                    existing?.delete()
                    FirebaseApp.initializeApp(app, options(config))
                }
                true
            } catch (e: Throwable) {
                false
            }
        }
    }

    /** [onResult] reçoit le jeton FCM, ou null si le push est indisponible. */
    fun requestToken(context: Context, config: PushConfig, onResult: (String?) -> Unit) {
        val app = context.applicationContext
        worker.execute {
            try {
                if (!init(app, config)) {
                    onResult(null)
                } else {
                    FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                        onResult(if (task.isSuccessful) task.result else null)
                    }
                }
            } catch (e: Throwable) {
                onResult(null)
            }
        }
    }

    /** Invalide le jeton et supprime l'application Firebase (désappairage, nouvel appairage). */
    fun reset(context: Context) {
        val app = context.applicationContext
        worker.execute {
            try {
                if (defaultApp(app) != null) {
                    try {
                        Tasks.await(FirebaseMessaging.getInstance().deleteToken(), 10L, TimeUnit.SECONDS)
                    } catch (e: Exception) {
                        // Hors ligne : le jeton reste connu de Google, mais l'application n'est plus configurée.
                    }
                    synchronized(lock) { defaultApp(app)?.delete() }
                }
            } catch (e: Throwable) {
                // Le push est un confort : le sondage reste la voie principale.
            }
        }
    }

    private fun defaultApp(context: Context): FirebaseApp? =
        FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }

    private fun matches(options: FirebaseOptions, config: PushConfig): Boolean =
        options.projectId == config.projectId &&
            options.applicationId == config.appId &&
            options.apiKey == config.apiKey &&
            options.gcmSenderId == config.senderId

    private fun options(config: PushConfig): FirebaseOptions = FirebaseOptions.Builder()
        .setProjectId(config.projectId)
        .setApplicationId(config.appId)
        .setApiKey(config.apiKey)
        .setGcmSenderId(config.senderId)
        .build()
}
