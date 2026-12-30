package org.kumaplayer.mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock

// The service gives playback an Android lifecycle independent of the WebView.
// It never receives a URL, credentials, or a replacement queue in an Intent.
class KumaAudioService : Service() {
    private val audio get() = (application as KumaApplication).audio
    private val notificationId = 404
    private var promoted = false
    val channel = "kuma.audio"
    private val main = Handler(Looper.getMainLooper())
    private var nextUpdate = 0L
    private var pending: Notification? = null
    private val publish = Runnable {
        val latest = pending ?: return@Runnable
        pending = null
        nextUpdate = SystemClock.uptimeMillis() + 300
        getSystemService(NotificationManager::class.java)?.notify(notificationId, latest)
    }

    override fun onBind(intent: Intent): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(
                NotificationChannel(channel, "音频播放", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action == null) {
            // Even if Rust already cancelled this load, Android requires every
            // startForegroundService request to promote before stopSelf.
            if (Build.VERSION.SDK_INT >= 26 && !promoted) {
                val started = show(Notification.Builder(this, channel)
                    .setSmallIcon(R.drawable.kuma_audio)
                    .setContentTitle("Kuma Player")
                    .setOnlyAlertOnce(true).setShowWhen(false).build(), true)
                if (!started) {
                    audio.promotionDenied(this)
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
            }
            audio.attached(this)
        } else if (audio.owns(this)) {
            audio.remote(intent.getLongExtra("id", 0), action)
        } else {
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    fun show(notification: Notification, foreground: Boolean): Boolean {
        main.removeCallbacks(publish)
        pending = null
        if (foreground && !promoted) {
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    startForeground(notificationId, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
                } else {
                    startForeground(notificationId, notification)
                }
            } catch (_: IllegalStateException) {
                // Includes ForegroundServiceStartNotAllowedException on API 31+.
                // Never continue playback or mark the service promoted on denial.
                return false
            } catch (_: SecurityException) {
                return false
            }
            promoted = true
        } else {
            // Android drops excessive notification updates. Coalesce cover,
            // playback and track changes while MediaSession stays real-time.
            pending = notification
            main.postAtTime(publish, maxOf(SystemClock.uptimeMillis(), nextUpdate))
        }
        return true
    }

    fun demote() {
        if (promoted) {
            stopForeground(STOP_FOREGROUND_DETACH)
            promoted = false
        }
    }

    fun finish() {
        main.removeCallbacks(publish)
        pending = null
        if (promoted) stopForeground(STOP_FOREGROUND_REMOVE)
        promoted = false
        getSystemService(NotificationManager::class.java)?.cancel(notificationId)
        stopSelf()
    }

    override fun onDestroy() {
        main.removeCallbacks(publish)
        pending = null
        if (audio.owns(this)) getSystemService(NotificationManager::class.java)?.cancel(notificationId)
        audio.detached(this)
        super.onDestroy()
    }
}
