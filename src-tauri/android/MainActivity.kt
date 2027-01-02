package org.kumaplayer.mobile

import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.WebView
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.enableEdgeToEdge
import androidx.annotation.Keep
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.util.concurrent.CompletableFuture

// Keep in sync with the Chrome target in vite.tauri.config.ts.
private const val MIN_WEBVIEW_MAJOR = 105

class MainActivity : TauriActivity() {
    private var previousBarBehavior: Int? = null

    @Keep
    fun setVideoStatusBarHidden(hidden: Boolean) {
        val bars = WindowCompat.getInsetsController(window, window.decorView)
        val status = WindowInsetsCompat.Type.statusBars()
        if (hidden) {
            if (previousBarBehavior == null) previousBarBehavior = bars.systemBarsBehavior
            bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            bars.hide(status)
        } else {
            val previous = previousBarBehavior ?: return
            bars.show(status)
            bars.systemBarsBehavior = previous
            previousBarBehavior = null
        }
    }

    // Keep our callback separate from the file picker's permission listener.
    private var networkResult: CompletableFuture<Boolean>? = null
    private val networkPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        networkResult?.complete(it)
        networkResult = null
    }

    fun requestNetworkAccess(permission: String, reply: CompletableFuture<Boolean>) {
        if (isFinishing || isDestroyed || networkResult != null || reply.isDone) {
            reply.complete(false)
            return
        }
        networkResult = reply
        try {
            networkPermission.launch(permission)
        } catch (_: RuntimeException) {
            networkResult = null
            reply.complete(false)
        }
    }

    private var comicResult: CompletableFuture<Uri?>? = null
    private val comicFolder = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri ->
        comicResult?.complete(uri)
        comicResult = null
    }

    fun requestComicFolder(reply: CompletableFuture<Uri?>) {
        if (isFinishing || isDestroyed || comicResult != null) {
            reply.completeExceptionally(IllegalStateException("Folder picker unavailable"))
            return
        }
        comicResult = reply
        try {
            comicFolder.launch(null)
        } catch (error: RuntimeException) {
            comicResult = null
            reply.completeExceptionally(error)
        }
    }

    override fun onDestroy() {
        comicResult?.complete(null)
        comicResult = null
        networkResult?.complete(false)
        networkResult = null
        super.onDestroy()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        // WebView versions differ in how they expose CSS safe-area-inset-*.
        // Apply and consume insets at the parent once, also covering older
        // WebViews on devices with three-button navigation.
        window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        val content = findViewById<View>(android.R.id.content)
        ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.setPadding(safe.left, safe.top, safe.right, safe.bottom)
            WindowInsetsCompat.CONSUMED
        }
        ViewCompat.requestApplyInsets(content)
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        // Vendor package versions may not track the underlying Chromium version.
        // An unrecognised user agent alone is not grounds to block startup.
        val major = webView.settings.userAgentString
            .substringAfter("Chrome/", "").substringBefore('.').toIntOrNull()
        if (major != null && major in 1 until MIN_WEBVIEW_MAJOR) {
            // Wry sets this WebView as the content view after this callback.
            // Disable the incompatible renderer and show native UI on attachment.
            webView.settings.javaScriptEnabled = false
            webView.visibility = View.GONE
            webView.post {
                if (isFinishing || isDestroyed) return@post
                webView.stopLoading()
                setContentView(R.layout.kuma_requirements)
                findViewById<TextView>(R.id.webview_reason).text = "当前 WebView 版本过低（$major）"
                findViewById<TextView>(R.id.requirements).text =
                    "Android 7.0 及以上\n64 位 ARM 处理器\nWebView $MIN_WEBVIEW_MAJOR 及以上"
                findViewById<View>(R.id.close_app).setOnClickListener { finish() }
            }
            return
        }
        // Route hardware Back and the system edge gesture through the same
        // dismiss/navigation handler as the mobile player. At the root, defer
        // to Android's default back behavior.
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val dispatch = "window.dispatchEvent(new Event('kuma:android-back',{cancelable:true}))"
                webView.evaluateJavascript(dispatch) { unhandled ->
                    if (unhandled != "false" && !isFinishing && !isDestroyed) {
                        isEnabled = false
                        try {
                            onBackPressedDispatcher.onBackPressed()
                        } finally {
                            isEnabled = true
                        }
                    }
                }
            }
        })
    }

    override fun onResume() {
        super.onResume()
        (application as KumaApplication).foreground = this
    }

    override fun onPause() {
        val app = application as KumaApplication
        if (app.foreground === this) app.foreground = null
        super.onPause()
    }
}
