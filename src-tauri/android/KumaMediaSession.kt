package org.kumaplayer.mobile

import android.app.Notification
import android.app.PendingIntent
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.drawable.Icon
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import androidx.media3.common.Player
import androidx.core.content.IntentCompat
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Future
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

// PlaybackState exposes Rust's navigation plan. Never hand Android the source
// URI or register a second queue which could advance separately from Rust.
internal class KumaMediaSession(
    private val owner: KumaAudioService,
    private val audio: KumaAudio
) {
    private val main = Handler(Looper.getMainLooper())
    private val session = MediaSession(owner, "Kuma Player")
    private val launch = PendingIntent.getActivity(
        owner, 0, Intent(owner, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
    )
    private var track: AudioTrack? = null
    private var duration = 0L
    private var artwork: Bitmap? = null
    private var artworkUrl: String? = null
    private var artworkGroup = 0L
    private var artworkTask: Future<*>? = null
    private val covers = ThreadPoolExecutor(
        0, 1, 10, TimeUnit.SECONDS, ArrayBlockingQueue(1), ThreadPoolExecutor.DiscardOldestPolicy()
    )

    init {
        session.setSessionActivity(launch)
    }

    fun load(item: AudioTrack): Boolean {
        track = item
        duration = 0
        val id = item.id
        session.setCallback(object : MediaSession.Callback() {
            override fun onMediaButtonEvent(mediaButtonIntent: Intent): Boolean {
                val key = IntentCompat.getParcelableExtra(mediaButtonIntent, Intent.EXTRA_KEY_EVENT, KeyEvent::class.java)
                // The physical toggle can arrive twice before the next state
                // update. Rust applies each press to its current transport.
                if (key?.keyCode == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE) {
                    if (key.action == KeyEvent.ACTION_DOWN && key.repeatCount == 0) audio.remote(id, "toggle")
                    return true
                }
                return super.onMediaButtonEvent(mediaButtonIntent)
            }

            override fun onPlay() = audio.remote(id, "play")
            override fun onPause() = audio.remote(id, "pause")
            override fun onStop() = audio.remote(id, "stop")
            override fun onSkipToNext() = audio.remote(id, "next")
            override fun onSkipToPrevious() = audio.remote(id, "previous")
            override fun onSeekTo(pos: Long) = audio.remote(id, "seek", pos)
        }, main)
        prepareArtwork(item)
        metadata(item)
        session.isActive = true
        update(item, null, false)
        return promote()
    }

    fun promote(): Boolean = track?.let { owner.show(notification(it), true) } ?: false

    fun update(item: AudioTrack, player: Player?, notify: Boolean): Boolean {
        if (track !== item) return true
        val length = player?.duration ?: 0
        if (length > 0 && length != duration) {
            duration = length
            metadata(item)
        }
        val state = when (item.phase) {
            "playing" -> PlaybackState.STATE_PLAYING
            "paused", "ended" -> PlaybackState.STATE_PAUSED
            else -> PlaybackState.STATE_BUFFERING
        }
        var actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or
            PlaybackState.ACTION_PLAY_PAUSE or PlaybackState.ACTION_STOP
        if (player?.isCurrentMediaItemSeekable == true) actions = actions or PlaybackState.ACTION_SEEK_TO
        if (item.canNext) actions = actions or PlaybackState.ACTION_SKIP_TO_NEXT
        if (item.canPrevious) actions = actions or PlaybackState.ACTION_SKIP_TO_PREVIOUS
        session.setPlaybackState(PlaybackState.Builder()
            .setActions(actions)
            .setBufferedPosition(player?.bufferedPosition?.coerceAtLeast(0) ?: 0)
            .setState(state, player?.currentPosition ?: item.position,
                if (state == PlaybackState.STATE_PLAYING) 1f else 0f, SystemClock.elapsedRealtime())
            .build())
        return !notify || owner.show(notification(item), state != PlaybackState.STATE_PAUSED)
    }

    private fun metadata(item: AudioTrack) {
        val data = MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, item.title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, item.artist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM, item.album)
        if (duration > 0) data.putLong(MediaMetadata.METADATA_KEY_DURATION, duration)
        artwork?.let { data.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it) }
        session.setMetadata(data.build())
    }

    @Suppress("DEPRECATION")
    private fun notification(item: AudioTrack): Notification {
        val builder = if (Build.VERSION.SDK_INT >= 26) Notification.Builder(owner, owner.channel)
            else Notification.Builder(owner)
        val active = item.playing && item.phase != "paused"
        fun request(action: String): PendingIntent {
            val command = Intent(owner, KumaAudioService::class.java)
                .setAction(action).putExtra("id", item.id)
            return PendingIntent.getService(owner, item.id.hashCode(), command, PendingIntent.FLAG_IMMUTABLE)
        }
        var count = 0
        fun button(action: String, label: String, icon: Int) {
            builder.addAction(Notification.Action.Builder(
                Icon.createWithResource(owner, icon), label, request(action)
            ).build())
            count++
        }
        if (item.canPrevious) button("previous", "上一首", android.R.drawable.ic_media_previous)
        if (active) button("toggle", "暂停", android.R.drawable.ic_media_pause)
        else button("toggle", "播放", android.R.drawable.ic_media_play)
        if (item.canNext) button("next", "下一首", android.R.drawable.ic_media_next)
        if (Build.VERSION.SDK_INT >= 31) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        artwork?.let { builder.setLargeIcon(it) }
        return builder.setSmallIcon(R.drawable.kuma_audio).setContentTitle(item.title)
            .setContentText(item.artist.ifBlank { item.album })
            .setStyle(Notification.MediaStyle().setMediaSession(session.sessionToken)
                .setShowActionsInCompactView(*IntArray(count) { it }))
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setContentIntent(launch).setDeleteIntent(request("stop"))
            .setOnlyAlertOnce(true).setShowWhen(false).setOngoing(active).build()
    }

    private fun prepareArtwork(item: AudioTrack) {
        cancelArtwork()
        val prefix = item.url.substringBeforeLast('/').substringBeforeLast('/') + "/"
        val path = item.artwork.removePrefix(prefix)
        val url = if (path != item.artwork && coverPath.matches(path)) {
            prefix + path.substringBefore('/') + "/preview.jpg"
        } else null
        artworkUrl = url
        if (url == null || item.artworkGroup <= 0 || item.artworkGroup != artworkGroup) artwork = null
        artworkGroup = item.artworkGroup
    }

    fun loadArtwork(item: AudioTrack) {
        val url = artworkUrl ?: return
        if (track !== item || artwork != null) return
        artworkTask = covers.submit {
            val bitmap = runCatching { thumbnail(url) }.getOrNull() ?: return@submit
            main.post {
                if (track === item && artworkUrl == url) {
                    artwork = bitmap
                    metadata(item)
                    owner.show(notification(item), false)
                }
            }
        }
    }

    private fun cancelArtwork() {
        artworkTask?.cancel(true)
        artworkTask = null
        covers.queue.clear()
    }

    fun clearArtwork() {
        cancelArtwork()
        artworkUrl = null
        artworkGroup = 0L
        if (artwork == null) return
        artwork = null
        track?.let {
            metadata(it)
            owner.show(notification(it), false)
        }
    }

    fun release() {
        track = null
        artwork = null
        artworkUrl = null
        cancelArtwork()
        covers.shutdownNow()
        session.isActive = false
        session.setCallback(null)
        session.release()
    }

    companion object {
        private const val MAX_COVER_BYTES = 512 * 1024
        private val coverPath = Regex("""image[a-f0-9]{64}/file\.[A-Za-z0-9]{1,10}""")

        // Decode only one small gateway preview at a time. Some sources return
        // the full cover for a preview request, so bound bytes and dimensions.
        private fun thumbnail(url: String): Bitmap? {
            val deadline = SystemClock.elapsedRealtime() + 10_000
            fun cancelled() = Thread.currentThread().isInterrupted || SystemClock.elapsedRealtime() >= deadline
            val connection = URL(url).openConnection() as HttpURLConnection
            connection.connectTimeout = 2_000
            connection.readTimeout = 3_000
            connection.instanceFollowRedirects = false
            connection.useCaches = false
            try {
                if (connection.responseCode != 200 || cancelled()) return null
                // The gateway passes WebP and chunked images through without
                // a Content-Length. Grow only as needed and bound actual bytes.
                val length = connection.contentLengthLong
                if (length != -1L && length !in 1L..MAX_COVER_BYTES.toLong()) return null
                val limit = if (length < 0) MAX_COVER_BYTES else length.toInt()
                var data = ByteArray(if (length < 0) 32 * 1024 else limit)
                var size = 0
                connection.inputStream.use { stream ->
                    while (size < limit) {
                        if (cancelled()) return null
                        if (size == data.size) data = data.copyOf(minOf(limit, size * 2))
                        val count = stream.read(data, size, data.size - size)
                        if (count < 0) break
                        if (count == 0) return null
                        size += count
                    }
                    if (size == 0 || cancelled()) return null
                    if (length >= 0 && size != limit) return null
                    if (length < 0 && size == limit && stream.read() != -1) return null
                }
                val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(data, 0, size, opts)
                if (cancelled() || opts.outWidth !in 1..8192 || opts.outHeight !in 1..8192) return null
                opts.inJustDecodeBounds = false
                opts.inSampleSize = 1
                while (maxOf(opts.outWidth, opts.outHeight) > 256 * opts.inSampleSize) opts.inSampleSize *= 2
                return BitmapFactory.decodeByteArray(data, 0, size, opts)
            } finally {
                connection.disconnect()
            }
        }
    }
}
