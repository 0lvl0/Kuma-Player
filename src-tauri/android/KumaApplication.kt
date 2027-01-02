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
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.OpenableColumns
import android.provider.Settings
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import androidx.annotation.Keep
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONArray

// Called by Rust from its blocking workers. No methods are exposed to JavaScript.
@Keep
class KumaApplication : Application() {
    @Volatile var foreground: MainActivity? = null
    private val permissionLock = Any()
    private var permissionRequest: CompletableFuture<Boolean>? = null

    private val main = Handler(Looper.getMainLooper())

    override fun onCreate() {
        super.onCreate()
        // A successful upgrade or process kill can bypass Rust's TempPath cleanup.
        File(cacheDir, "apk-updates").listFiles()?.forEach {
            if (it.name.startsWith("kuma-") && it.extension == "apk") it.delete()
        }
    }

    // Only Rust passes a verified private file. Inspect it off the main thread,
    // then require a foreground activity and a user-confirmed system install.
    @Suppress("DEPRECATION")
    fun installUpdate(path: String, version: String): String {
        val apk = File(path).canonicalFile
        require(apk.parentFile == File(cacheDir, "apk-updates").canonicalFile && apk.extension == "apk")
        val flags = if (Build.VERSION.SDK_INT >= 28) PackageManager.GET_SIGNING_CERTIFICATES
            else PackageManager.GET_SIGNATURES
        val candidate = packageManager.getPackageArchiveInfo(apk.path, flags) ?: return "invalid"
        val current = packageManager.getPackageInfo(packageName, flags)
        if (candidate.packageName != packageName || candidate.versionName != version) return "invalid"
        if (PackageInfoCompat.getLongVersionCode(candidate) <= PackageInfoCompat.getLongVersionCode(current))
            return "old"
        fun android.content.pm.PackageInfo.signers() = if (Build.VERSION.SDK_INT >= 28)
            signingInfo?.apkContentsSigners?.toSet() else signatures?.toSet()
        val signers = candidate.signers()
        if (signers.isNullOrEmpty() || signers != current.signers()) return "signature"

        val result = CompletableFuture<String>()
        check(main.post {
            try {
                val activity = checkNotNull(foreground)
                check(!activity.isFinishing && !activity.isDestroyed)
                if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
                    activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.fromParts("package", packageName, null)))
                    result.complete("permission")
                } else {
                    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", apk)
                    activity.startActivity(Intent(Intent.ACTION_VIEW)
                        .setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
                    result.complete("opened")
                }
            } catch (error: RuntimeException) {
                result.completeExceptionally(error)
            }
        })
        return result.get()
    }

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

    // Only the picker runs on the main thread. Keep the temporary tree grant
    // for this copy only, without persisting permissions or editing originals.
    fun pickComicFolder(): String? {
        check(Looper.myLooper() != Looper.getMainLooper())
        val reply = CompletableFuture<Uri?>()
        check(main.post {
            val activity = foreground
            if (activity == null) reply.completeExceptionally(IllegalStateException("No activity"))
            else activity.requestComicFolder(reply)
        })
        val tree = reply.get() ?: return null
        require(tree.scheme == "content" && DocumentsContract.isTreeUri(tree))
        return DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree)).toString()
    }

    fun comicChildren(value: String): String {
        val parent = Uri.parse(value)
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(parent, DocumentsContract.getDocumentId(parent))
        val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_FLAGS)
        return requireNotNull(contentResolver.query(children, columns, null, null, null)).use { cursor ->
            // Cloud providers may give a partial cursor while fetching more rows.
            check(!cursor.extras.getBoolean(DocumentsContract.EXTRA_LOADING))
            check(cursor.extras.getString(DocumentsContract.EXTRA_ERROR).isNullOrEmpty())
            val count = cursor.count
            check(count in 0..20_000)
            val idColumn = cursor.getColumnIndexOrThrow(Document.COLUMN_DOCUMENT_ID)
            val nameColumn = cursor.getColumnIndexOrThrow(Document.COLUMN_DISPLAY_NAME)
            val typeColumn = cursor.getColumnIndexOrThrow(Document.COLUMN_MIME_TYPE)
            val sizeColumn = cursor.getColumnIndex(Document.COLUMN_SIZE)
            val flagsColumn = cursor.getColumnIndex(Document.COLUMN_FLAGS)
            val rows = JSONArray()
            while (cursor.moveToNext()) {
                check(rows.length() < count)
                val id = requireNotNull(cursor.getString(idColumn))
                val name = requireNotNull(cursor.getString(nameColumn))
                val directory = requireNotNull(cursor.getString(typeColumn)) == Document.MIME_TYPE_DIR
                val size = if (sizeColumn < 0 || cursor.isNull(sizeColumn)) null
                    else cursor.getLong(sizeColumn).takeIf { it >= 0 }
                if (Build.VERSION.SDK_INT >= 29 && flagsColumn >= 0) {
                    check((cursor.getInt(flagsColumn) and Document.FLAG_PARTIAL) == 0)
                }
                val uri = DocumentsContract.buildDocumentUriUsingTree(parent, id)
                rows.put(JSONArray().put(name).put(directory).put(uri.toString()).put(size))
            }
            check(rows.length() == count)
            rows.toString()
        }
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
