package org.kumaplayer.mobile

import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.ts.AdtsExtractor
import org.json.JSONObject

// The Rust gateway issues one random handle per load for local and remote
// tracks alike. No arbitrary file paths, manifest URLs, or account tokens.
private val audioUrl = Regex(
    """http://127\.0\.0\.1:[1-9][0-9]{0,4}/kuma/[a-f0-9]{32}/[a-f0-9]{64}/file\.[A-Za-z0-9]{1,10}"""
)

internal class AudioTrack(command: JSONObject) {
    val id = command.getLong("id")
    val url = command.getString("url")
    val title = command.optString("title").take(300)
    val artist = command.optString("artist").take(300)
    val album = command.optString("album").take(300)
    val artwork = command.optString("artwork")
    val artworkGroup = command.optLong("artworkGroup", 0)
    var canNext = command.optBoolean("canNext")
    var canPrevious = command.optBoolean("canPrevious")
    var playing = command.optBoolean("autoplay")
    var volume = command.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f)
    var position = command.optLong("positionMs").coerceAtLeast(0)
    var seeking = false
    var prepared = false
    var phase = ""
}

// Owns a single decoder for the current Rust transport. All fields, including
// commands queued before the service is created, are confined to the main looper.
@androidx.annotation.OptIn(UnstableApi::class)
internal class KumaAudio(private val app: KumaApplication, private val send: (String) -> Unit) :
    Player.Listener, Runnable {
    private val main = Handler(Looper.getMainLooper())
    private var serial = 0L
    private var track: AudioTrack? = null
    private var player: ExoPlayer? = null
    private var service: KumaAudioService? = null
    private var session: KumaMediaSession? = null
    private var starting = false
    private var waitingSince = 0L
    private val demote = Runnable {
        // ExoPlayer retains audio focus and its buffers while paused. Move to
        // IDLE without clearing the media item, timeline or current position.
        val item = track ?: return@Runnable
        if (item.playing || item.seeking) return@Runnable
        player?.stop()
        if (item.phase == "paused") emit(item, "paused")
        session?.update(item, player, false)
        service?.demote()
    }
    private val expire = Runnable { close() }
    // Gateway backoff and the single transport retry both belong to Rust.
    private val mediaSource = ProgressiveMediaSource.Factory(
        DefaultHttpDataSource.Factory().setConnectTimeoutMs(5_000).setReadTimeoutMs(12_000),
        // Raw ADTS has no index. Estimate offsets only for a known size.
        DefaultExtractorsFactory().setAdtsExtractorFlags(AdtsExtractor.FLAG_ENABLE_CONSTANT_BITRATE_SEEKING)
    ).setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(0))

    private fun decoder(): ExoPlayer {
        val current = player
        if (current != null) return current
        val audio = AudioAttributes.Builder().setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH).build()
        val buffering = DefaultLoadControl.Builder()
            .setBufferDurationsMs(4_000, 16_000, 500, 1_500)
            .setTargetBufferBytes(3 * 1024 * 1024)
            .setPrioritizeTimeOverSizeThresholds(false).build()
        return ExoPlayer.Builder(app)
            .setAudioAttributes(audio, true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_LOCAL)
            .setLoadControl(buffering)
            .build().also { decoder ->
                player = decoder
                decoder.trackSelectionParameters = decoder.trackSelectionParameters.buildUpon()
                    .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, true)
                    .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).build()
                decoder.addListener(this)
            }
    }

    fun command(payload: String) {
        val command = runCatching { JSONObject(payload) }.getOrNull() ?: return
        val nextSerial = command.optLong("serial")
        val id = command.optLong("id")
        val op = command.optString("op")
        if (nextSerial <= serial || id <= 0 || (op != "load" && track?.id != id)) return
        serial = nextSerial
        try {
            if (op == "stop") return close()
            if (op == "load") {
                main.removeCallbacks(this)
                main.removeCallbacks(demote)
                main.removeCallbacks(expire)
                waitingSince = 0L
                val item = AudioTrack(command)
                track = item
                player?.stop()
                player?.clearMediaItems()
                if (!audioUrl.matches(item.url) || android.net.Uri.parse(item.url).port !in 1..65535) {
                    return fail("permission")
                }
                val owner = service
                if (owner != null) load(owner, item) else startService()
                return
            }
            val item = track ?: return
            val active = player
            when (op) {
                "play", "pause" -> {
                    item.playing = op == "play"
                    if (item.playing && service == null) return startService()
                    if (item.playing && session?.promote() != true) return fail("other")
                    active?.playWhenReady = item.playing
                }
                "seek" -> {
                    item.position = command.getLong("positionMs").coerceAtLeast(0)
                    if (service == null && !starting) {
                        // Android already reclaimed the paused service. Apply
                        // the new start position without waking the decoder.
                        emit(item, "seeked")
                        return
                    }
                    item.seeking = true
                    waitingSince = 0L
                    active?.seekTo(item.position)
                }
                "volume" -> {
                    item.volume = command.getDouble("volume").toFloat().coerceIn(0f, 1f)
                    active?.volume = item.volume
                }
                "controls" -> {
                    item.canNext = command.optBoolean("canNext")
                    item.canPrevious = command.optBoolean("canPrevious")
                    if (session?.update(item, active, true) == false) return fail("other")
                }
            }
            if (op == "play" || op == "pause" || op == "seek") {
                if (item.phase == "failed") return fail("network")
                if (active != null) {
                    if (op != "pause" && active.playbackState == Player.STATE_IDLE) active.prepare()
                    report(active, item, true)
                }
            }
        } catch (_: SecurityException) {
            fail("permission")
        } catch (_: Exception) {
            fail("other")
        }
    }

    private fun startService() {
        if (starting) return
        starting = true
        try {
            ContextCompat.startForegroundService(app, Intent(app, KumaAudioService::class.java))
        } catch (_: RuntimeException) {
            starting = false
            fail("permission")
        }
    }

    fun owns(owner: KumaAudioService) = service === owner

    fun promotionDenied(owner: KumaAudioService) {
        if (!starting && !owns(owner)) return
        starting = false
        fail("other")
    }

    fun attached(owner: KumaAudioService) {
        starting = false
        // A stop before onStartCommand must never resurrect the pending load.
        val item = track ?: return owner.finish()
        if (owns(owner)) return
        service = owner
        try {
            session = KumaMediaSession(owner, this)
            load(owner, item)
        } catch (_: SecurityException) {
            fail("permission")
        } catch (_: Exception) {
            fail("other")
        }
    }

    private fun load(owner: KumaAudioService, item: AudioTrack) {
        if (!owns(owner) || item !== track) return
        if (session?.load(item) != true) return fail("other")
        // Promote before requesting audio focus, also for background advances.
        val active = decoder()
        val media = MediaItem.Builder().setMediaId(item.id.toString()).setUri(item.url).build()
        active.volume = item.volume
        active.setMediaSource(mediaSource.createMediaSource(media), item.position)
        active.playWhenReady = item.playing
        active.prepare()
        report(active, item, true)
    }

    fun detached(owner: KumaAudioService) {
        if (!owns(owner)) return
        service = null
        val item = track
        if (item == null || item.playing || item.seeking || item.phase == "failed") return fail("other")
        // Once demoted, Android may terminate an idle service independently
        // of the app. Keep the Rust queue paused and resume on explicit play.
        item.position = player?.currentPosition?.coerceAtLeast(0) ?: item.position
        item.prepared = false
        releaseDecoder()
        session?.release()
        session = null
    }

    fun remote(id: Long, action: String, position: Long? = null) {
        val item = track ?: return
        if (id != item.id) return
        when (action) {
            "next" -> if (!item.canNext) return
            "previous" -> if (!item.canPrevious) return
            "seek" -> if (position == null || position < 0) return
            "play", "pause", "toggle", "stop" -> Unit
            else -> return
        }
        emit(item, "remote", position = position, action = action)
    }

    override fun onEvents(player: Player, events: Player.Events) {
        val item = track ?: return
        if (player !== this.player || player.currentMediaItem?.mediaId != item.id.toString()) return
        report(player, item)
    }

    // Read the final state for a batch of ExoPlayer callbacks. A transient
    // isPlaying=false during rebuffering or a natural end is not a pause.
    private fun report(active: Player, item: AudioTrack, force: Boolean = false) {
        if (item !== track || active !== player) return
        active.playerError?.let { return fail(errorCode(it)) }
        val state = active.playbackState
        if (state == Player.STATE_IDLE) return
        val prepared = state == Player.STATE_READY && !item.prepared
        if (prepared) {
            item.prepared = true
            emit(item, "ready")
            // Let the first audio range win on slow connections.
            session?.loadArtwork(item)
        }
        val seeked = item.seeking && (state == Player.STATE_READY || state == Player.STATE_ENDED)
        if (seeked) {
            item.seeking = false
            emit(item, "seeked")
        }
        val phase = when {
            state == Player.STATE_ENDED -> "ended"
            !active.playWhenReady || active.playbackSuppressionReason != Player.PLAYBACK_SUPPRESSION_REASON_NONE -> "paused"
            active.isPlaying -> "playing"
            else -> "waiting"
        }
        val changed = phase != item.phase
        item.playing = active.playWhenReady && phase != "ended"
        if (changed || seeked || (force && phase != "ended")) {
            val wasActive = item.phase == "waiting" || item.phase == "playing"
            item.phase = phase
            emit(item, phase)
            if (session?.update(item, active, wasActive != (phase == "waiting" || phase == "playing")) == false) {
                return fail("other")
            }
            main.removeCallbacks(demote)
            if (!item.playing) main.postDelayed(demote, 60_000)
        } else if (prepared) {
            session?.update(item, active, false)
        }
        if (phase == "ended" && active.playWhenReady) active.pause()
        if (phase == "waiting" || item.seeking || (!item.prepared && state == Player.STATE_BUFFERING)) {
            if (waitingSince == 0L) waitingSince = SystemClock.elapsedRealtime()
        } else {
            waitingSince = 0L
        }
        if (changed || force || seeked) schedule()
    }

    private fun schedule() {
        main.removeCallbacks(this)
        if (track?.phase == "playing" || waitingSince != 0L) {
            main.postDelayed(this, if (app.foreground == null) 1_000 else 250)
        }
    }

    override fun run() {
        val item = track ?: return
        if (waitingSince != 0L && SystemClock.elapsedRealtime() - waitingSince >= 30_000) {
            return fail("network")
        }
        if (player?.isPlaying == true && !item.seeking) emit(item, "time")
        schedule()
    }

    private fun emit(
        item: AudioTrack, event: String, code: String? = null,
        position: Long? = null, action: String? = null
    ) {
        val active = player?.takeIf { it.currentMediaItem?.mediaId == item.id.toString() }
        val payload = JSONObject().put("event", event).put("id", item.id).put("serial", serial)
            .put("positionMs", position ?: active?.currentPosition?.coerceAtLeast(0) ?: item.position)
        active?.duration?.takeIf { it > 0 }?.let { payload.put("durationMs", it) }
        active?.bufferedPosition?.takeIf { it >= 0 }?.let { payload.put("bufferedMs", it) }
        if (code != null) payload.put("code", code)
        if (action != null) payload.put("action", action)
        send(payload.toString())
    }

    private fun fail(code: String) {
        val item = track
        if (item != null) emit(item, "error", code)
        if (code == "network" && item != null && service != null) {
            // Keep the existing foreground service briefly for Rust's retry.
            // Launching a replacement while locked can be denied on Android 12+.
            item.phase = "failed"
            releaseDecoder()
            main.postDelayed(expire, 5_000)
        } else {
            close()
        }
    }

    private fun releaseDecoder() {
        waitingSince = 0L
        main.removeCallbacks(this)
        main.removeCallbacks(demote)
        main.removeCallbacks(expire)
        player?.removeListener(this)
        player?.release()
        player = null
    }

    private fun close() {
        track = null
        releaseDecoder()
        session?.release()
        session = null
        service?.finish()
        service = null
    }

    fun trimMemory() = session?.clearArtwork()

    private fun errorCode(error: PlaybackException): String {
        val status = generateSequence<Throwable>(error) { it.cause }
            .filterIsInstance<HttpDataSource.InvalidResponseCodeException>().firstOrNull()?.responseCode
        if (status == 401 || status == 403) return "permission"
        return when (error.errorCode) {
            PlaybackException.ERROR_CODE_PERMISSION_DENIED,
            PlaybackException.ERROR_CODE_IO_NO_PERMISSION,
            PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED -> "permission"
            PlaybackException.ERROR_CODE_TIMEOUT,
            PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
            PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
            PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> "network"
            PlaybackException.ERROR_CODE_NOT_SUPPORTED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
            PlaybackException.ERROR_CODE_DECODING_FORMAT_EXCEEDS_CAPABILITIES,
            PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
            PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED -> "unsupported"
            PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
            PlaybackException.ERROR_CODE_DECODING_FAILED,
            PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED -> "decode"
            else -> "other"
        }
    }
}
