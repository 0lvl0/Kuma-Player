package org.kumaplayer.mobile

import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import androidx.annotation.Keep
import androidx.core.content.ContextCompat
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Called by Rust from its blocking workers. No methods are exposed to JavaScript.
@Keep
class KumaApplication : Application() {
    @Volatile var foreground: MainActivity? = null
    private val permissionLock = Any()
    private var permissionRequest: CompletableFuture<Boolean>? = null

    private val main = Handler(Looper.getMainLooper())
    internal val audio = KumaAudio(this, ::audioEvent)
    private external fun audioEvent(payload: String)

    // Calling back into Rust while it is issuing a command would re-enter its
    // player lock. Always enqueue, even if JNI was called from the main thread.
    fun audioCommand(payload: String) {
        main.post { audio.command(payload) }
    }

    @Volatile private var nativeReady = false
    private external fun memoryPressure()
    private external fun networkChanged()
    private external fun prefetchChanged(allowed: Boolean)

    private fun NetworkCapabilities.allowsPrefetch() =
        hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) &&
            !hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)

    // Rust installs these once per process, after the native library is loaded.
    // Keep the hot playback path free of JNI/Binder calls. The callbacks and
    // data-saver broadcasts below serialize updates on the same main looper.
    fun monitorPlaybackResources() {
        // Memory callbacks also work when network observation is unavailable.
        nativeReady = true
        val manager = getSystemService(ConnectivityManager::class.java) ?: return
        var current: Network? = null
        var unmetered = false
        var blocked = true
        fun publish() {
            val enabled = current != null && unmetered && !blocked && runCatching {
                manager.restrictBackgroundStatus == ConnectivityManager.RESTRICT_BACKGROUND_STATUS_DISABLED &&
                    !manager.isActiveNetworkMetered
            }.getOrDefault(false)
            prefetchChanged(enabled)
        }
        ContextCompat.registerReceiver(this, object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                publish()
            }
        }, IntentFilter(ConnectivityManager.ACTION_RESTRICT_BACKGROUND_CHANGED),
            ContextCompat.RECEIVER_NOT_EXPORTED)
        manager.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                main.post {
                    current = network
                    networkChanged()
                    unmetered = false
                    blocked = false
                    publish()
                }
            }
            override fun onLost(network: Network) {
                main.post {
                    if (network == current) {
                        current = null
                        networkChanged()
                        publish()
                    }
                }
            }
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                main.post {
                    if (network == current) {
                        unmetered = capabilities.allowsPrefetch()
                        publish()
                    }
                }
            }
            override fun onBlockedStatusChanged(network: Network, isBlocked: Boolean) {
                main.post {
                    if (network == current) {
                        blocked = isBlocked
                        publish()
                    }
                }
            }
        })
    }

    @Suppress("DEPRECATION")
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= TRIM_MEMORY_RUNNING_LOW && level != TRIM_MEMORY_UI_HIDDEN) {
            audio.trimMemory()
            if (nativeReady) memoryPressure()
        }
    }

    // Invoked from a Rust blocking worker, never on the main looper. A separate
    // lock keeps the permission prompt independent of vault reads.
    fun localNetworkAllowed(): Boolean = Build.VERSION.SDK_INT < 37 ||
        checkSelfPermission("android.permission.ACCESS_LOCAL_NETWORK") == PackageManager.PERMISSION_GRANTED

    fun allowLocalNetwork(): Boolean {
        val permission = "android.permission.ACCESS_LOCAL_NETWORK"
        if (localNetworkAllowed()) return true
        val activity = foreground ?: return false
        val result = synchronized(permissionLock) {
            permissionRequest?.takeUnless { it.isDone } ?: CompletableFuture<Boolean>().also { reply ->
                permissionRequest = reply
                main.post {
                    if (foreground !== activity || activity.isFinishing || activity.isDestroyed) {
                        reply.complete(false)
                    } else {
                        activity.requestNetworkAccess(permission, reply)
                    }
                }
            }
        }
        return try {
            result.get(60, TimeUnit.SECONDS)
        } catch (_: java.util.concurrent.TimeoutException) {
            result.complete(false)
            false
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            false
        } finally {
            synchronized(permissionLock) {
                if (permissionRequest === result && result.isDone) permissionRequest = null
            }
        }
    }

    @Synchronized
    fun playerKey(): ByteArray {
        val alias = "kuma.library.wrap.v1"
        val provider = "AndroidKeyStore"
        val vault = KeyStore.getInstance(provider).apply { load(null) }
        val file = AtomicFile(File(noBackupFilesDir, "library-key-v1"))
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        val existing = vault.getKey(alias, null) as? SecretKey
        if (file.baseFile.exists()) {
            // Never regenerate the key if Android denied access or the record is corrupt.
            val bytes = file.readFully()
            require(bytes.size == 12 + 32 + 16)
            cipher.init(Cipher.DECRYPT_MODE, requireNotNull(existing), GCMParameterSpec(128, bytes, 0, 12))
            return cipher.doFinal(bytes, 12, bytes.size - 12)
        }
        val wrapping = existing ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, provider).run {
            init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build())
            generateKey()
        }
        val clear = ByteArray(32).also { SecureRandom().nextBytes(it) }
        cipher.init(Cipher.ENCRYPT_MODE, wrapping)
        val record = cipher.iv + cipher.doFinal(clear)
        val output = file.startWrite()
        try {
            output.write(record)
            file.finishWrite(output)
        } catch (e: Exception) {
            file.failWrite(output)
            throw e
        }
        check(file.readFully().contentEquals(record))
        return clear
    }

    fun documentName(value: String): String {
        val uri = Uri.parse(value)
        return contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
            if (it.moveToFirst()) it.getString(0) else null
        } ?: error("No display name")
    }

    fun openDocument(value: String): Int = requireNotNull(
        contentResolver.openFileDescriptor(Uri.parse(value), "r")
    ).use { it.detachFd() }
}
