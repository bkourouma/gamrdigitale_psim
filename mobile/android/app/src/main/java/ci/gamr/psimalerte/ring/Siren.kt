package ci.gamr.psimalerte.ring

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationAttributes
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import kotlin.math.PI
import kotlin.math.sin

/**
 * Sirène et vibration. La sirène est calculée ici (aucun fichier son) et jouée sur le flux ALARME : elle s'entend
 * même quand le téléphone est en silencieux. Unique pour tout le processus ; [start] et [stop] sont idempotents et
 * aucune panne audio ne remonte à l'appelant. Tant qu'elle doit sonner, un chien de garde vérifie la lecture toutes
 * les [WATCHDOG_MS] : ce qui a été arrêté de l'extérieur repart sans attendre le prochain sondage.
 */
internal object Siren {
    private const val TAG = "PsimSonnerie"
    private const val RATE = 44_100
    private const val LOW_HZ = 700.0
    private const val HIGH_HZ = 1_600.0
    private const val VIBRATION_RENEW_MS = 10_000L
    private const val WATCHDOG_MS = 2_000L
    private const val PREFS = "psim_sonnerie"
    private const val SAVED_VOLUME = "volumeAlarmeAvant"

    private var track: AudioTrack? = null
    private var focus: AudioFocusRequest? = null

    /** 0 : pas de vibration en cours. */
    private var vibratingSince = 0L

    /** Contexte d'application tant que la sirène doit sonner, null sinon : le chien de garde tourne tant qu'il est là. */
    private var sounding: Context? = null

    /** Position de lecture au tick précédent ; null si la piste a été recréée depuis. */
    private var lastHead: Int? = null

    private val main = Handler(Looper.getMainLooper())
    private val watchdog = Runnable { watch() }

    @Volatile
    private var focusLost = false

    // Ne coupe jamais le son : la priorité sera redemandée au prochain tick.
    private val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
        if (change < 0) focusLost = true
    }

    private val samples: ShortArray by lazy { buildSamples() }

    private val attributes: AudioAttributes by lazy {
        AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
    }

    /** Appelé aussi pendant que ça sonne : remet le volume au maximum et relance ce qui se serait arrêté. */
    @Synchronized
    fun start(context: Context) {
        val app = context.applicationContext
        // Pas de nouvelle programmation si le chien de garde tourne : des appels rapprochés le repousseraient sans fin.
        if (sounding == null) main.postDelayed(watchdog, WATCHDOG_MS)
        sounding = app
        raiseVolume(app)
        vibrate(app)
        try {
            if (track?.playState == AudioTrack.PLAYSTATE_PLAYING) return
            restart(app)
        } catch (e: Exception) {
            Log.w(TAG, "Sirène impossible", e)
            releaseTrack()
        }
    }

    @Synchronized
    fun stop(context: Context) {
        val app = context.applicationContext
        sounding = null
        main.removeCallbacks(watchdog)
        releaseTrack()
        abandonFocus(app)
        if (vibratingSince != 0L) {
            try {
                vibrator(app)?.cancel()
            } catch (e: Exception) {
                Log.w(TAG, "Arrêt de la vibration impossible", e)
            }
            vibratingSince = 0L
        }
        restoreVolume(app)
    }

    /** Un tick du chien de garde. La veille est entretenue hors du verrou : Ringer prend le sien avant celui-ci. */
    private fun watch() {
        val app = tick() ?: return
        Ringer.sustain(app)
    }

    @Synchronized
    private fun tick(): Context? {
        val app = sounding ?: return null
        main.removeCallbacks(watchdog)
        main.postDelayed(watchdog, WATCHDOG_MS)
        raiseVolume(app)
        vibrate(app)
        try {
            val current = track
            val head = if (current != null &&
                current.state == AudioTrack.STATE_INITIALIZED &&
                current.playState == AudioTrack.PLAYSTATE_PLAYING
            ) {
                current.playbackHeadPosition
            } else {
                null
            }
            // La boucle dure 1,2 s et le tick 2 s : une lecture en cours ne retombe pas sur la même position.
            val stuck = head == null || head == lastHead || focusLost
            lastHead = head
            // restart() remet lastHead à null : la nouvelle piste n'est comparée qu'à partir du tick suivant.
            if (stuck) restart(app)
        } catch (e: Exception) {
            Log.w(TAG, "Sirène non relancée", e)
            releaseTrack()
        }
        return app
    }

    private fun restart(context: Context) {
        releaseTrack()
        requestFocus(context)
        play()
    }

    private fun play() {
        val data = samples
        val created = AudioTrack.Builder()
            .setAudioAttributes(attributes)
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                    .build(),
            )
            .setTransferMode(AudioTrack.MODE_STATIC)
            .setBufferSizeInBytes(data.size * 2)
            .build()
        track = created
        created.write(data, 0, data.size)
        // Mono : une trame par échantillon. -1 : en boucle jusqu'à l'arrêt.
        created.setLoopPoints(0, data.size, -1)
        created.play()
    }

    private fun releaseTrack() {
        lastHead = null
        val current = track ?: return
        track = null
        try {
            current.pause()
        } catch (e: Exception) {
            Log.w(TAG, "Pause de la sirène impossible", e)
        }
        try {
            current.release()
        } catch (e: Exception) {
            Log.w(TAG, "Libération de la sirène impossible", e)
        }
    }

    /** Balayage montant puis descendant, en 1,2 s, écrêté pour porter plus loin. */
    private fun buildSamples(): ShortArray {
        val count = RATE * 12 / 10
        val half = count / 2
        val frequencies = DoubleArray(count) { i ->
            val position = if (i < half) i.toDouble() / half else (count - i).toDouble() / half
            LOW_HZ + (HIGH_HZ - LOW_HZ) * position
        }
        // Nombre entier de périodes : la boucle se raccorde sans claquement.
        val cycles = frequencies.sum() / RATE
        val scale = Math.round(cycles) / cycles
        var phase = 0.0
        return ShortArray(count) { i ->
            val value = (1.8 * sin(phase)).coerceIn(-1.0, 1.0)
            phase += 2.0 * PI * frequencies[i] * scale / RATE
            (value * 32_000).toInt().toShort()
        }
    }

    private fun requestFocus(context: Context) {
        focusLost = false
        try {
            val audio = context.getSystemService(AudioManager::class.java) ?: return
            abandonFocus(context)
            val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                .setAudioAttributes(attributes)
                .setOnAudioFocusChangeListener(focusListener, main)
                .build()
            focus = request
            // Refusé ou non, on sonne.
            audio.requestAudioFocus(request)
        } catch (e: Exception) {
            Log.w(TAG, "Priorité audio refusée", e)
        }
    }

    private fun abandonFocus(context: Context) {
        val request = focus ?: return
        focus = null
        try {
            context.getSystemService(AudioManager::class.java)?.abandonAudioFocusRequest(request)
        } catch (e: Exception) {
            Log.w(TAG, "Priorité audio non rendue", e)
        }
    }

    private fun raiseVolume(context: Context) {
        try {
            val audio = context.getSystemService(AudioManager::class.java) ?: return
            val current = audio.getStreamVolume(AudioManager.STREAM_ALARM)
            val max = audio.getStreamMaxVolume(AudioManager.STREAM_ALARM)
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            // Le volume d'origine n'est noté qu'une fois, même si le processus redémarre pendant la sonnerie.
            if (!prefs.contains(SAVED_VOLUME)) prefs.edit().putInt(SAVED_VOLUME, current).commit()
            if (current < max) audio.setStreamVolume(AudioManager.STREAM_ALARM, max, 0)
        } catch (e: Exception) {
            // SecurityException : « Ne pas déranger » interdit de toucher au volume.
            Log.w(TAG, "Volume d'alarme inchangé", e)
        }
    }

    private fun restoreVolume(context: Context) {
        try {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            if (!prefs.contains(SAVED_VOLUME)) return
            val saved = prefs.getInt(SAVED_VOLUME, -1)
            prefs.edit().remove(SAVED_VOLUME).commit()
            if (saved >= 0) {
                context.getSystemService(AudioManager::class.java)
                    ?.setStreamVolume(AudioManager.STREAM_ALARM, saved, 0)
            }
        } catch (e: Exception) {
            Log.w(TAG, "Volume d'alarme non restauré", e)
        }
    }

    private fun vibrate(context: Context) {
        val now = SystemClock.elapsedRealtime()
        // Certains téléphones coupent la vibration (bouton marche) : elle est relancée de temps en temps.
        if (vibratingSince != 0L && now - vibratingSince < VIBRATION_RENEW_MS) return
        try {
            val vibrator = vibrator(context) ?: return
            if (!vibrator.hasVibrator()) return
            val effect = VibrationEffect.createWaveform(longArrayOf(0L, 800L, 400L), 0)
            if (Build.VERSION.SDK_INT >= 33) {
                vibrator.vibrate(effect, VibrationAttributes.createForUsage(VibrationAttributes.USAGE_ALARM))
            } else {
                @Suppress("DEPRECATION")
                vibrator.vibrate(effect, attributes)
            }
            vibratingSince = now
        } catch (e: Exception) {
            Log.w(TAG, "Vibration impossible", e)
        }
    }

    private fun vibrator(context: Context): Vibrator? =
        if (Build.VERSION.SDK_INT >= 31) {
            context.getSystemService(VibratorManager::class.java)?.defaultVibrator
        } else {
            @Suppress("DEPRECATION")
            (context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator)
        }
}
