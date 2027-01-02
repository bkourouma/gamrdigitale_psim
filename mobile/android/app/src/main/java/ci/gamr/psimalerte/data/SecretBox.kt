package ci.gamr.psimalerte.data

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Chiffre la clé d'appareil avec une clé AES/GCM qui ne sort pas du AndroidKeyStore. */
internal object SecretBox {
    private const val PROVIDER = "AndroidKeyStore"
    private const val ALIAS = "psimalerte.device-key"
    private const val TRANSFORMATION = "AES/GCM/NoPadding"
    private const val TAG_BITS = 128

    /** « iv:données » en base64, ou null si le téléphone ne peut pas chiffrer. */
    @Synchronized
    fun encrypt(plain: String): String? = try {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, existingKey() ?: createKey())
        val data = cipher.doFinal(plain.toByteArray(Charsets.UTF_8))
        encode(cipher.iv) + ":" + encode(data)
    } catch (e: Exception) {
        null
    }

    /** null si le déchiffrement échoue (clé perdue, donnée abîmée). */
    @Synchronized
    fun decrypt(blob: String): String? = try {
        val parts = blob.split(':')
        val key = existingKey()
        if (parts.size != 2 || key == null) {
            null
        } else {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, decode(parts[0])))
            String(cipher.doFinal(decode(parts[1])), Charsets.UTF_8)
        }
    } catch (e: Exception) {
        null
    }

    /** Détruit la clé de chiffrement (désappairage). */
    @Synchronized
    fun forget() {
        try {
            keyStore().deleteEntry(ALIAS)
        } catch (e: Exception) {
            // Rien à faire : la donnée chiffrée est de toute façon effacée.
        }
    }

    private fun keyStore(): KeyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }

    private fun existingKey(): SecretKey? = keyStore().getKey(ALIAS, null) as? SecretKey

    private fun createKey(): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        val spec = KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    private fun encode(bytes: ByteArray): String = Base64.encodeToString(bytes, Base64.NO_WRAP)

    private fun decode(text: String): ByteArray = Base64.decode(text, Base64.NO_WRAP)
}
