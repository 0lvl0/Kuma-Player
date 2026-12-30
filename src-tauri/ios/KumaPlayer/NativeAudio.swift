import AVFoundation
import AudioToolbox
import UIKit

private extension CMTime {
    var audioMilliseconds: Int64? {
        guard isNumeric, value >= 0 else { return nil }
        let time = convertScale(1000, method: .roundHalfAwayFromZero)
        return time.isNumeric ? time.value : nil
    }
}

// State and AVPlayer mutations are confined to the main queue. The order of
// commands and the identity of the decoder item guard different kinds of races.
final class NativeAudio {
    static let shared = NativeAudio()
    private init() {}

    private lazy var player = AVPlayer()
    private var lockScreen: NativeNowPlaying?
    private var observations: [NSKeyValueObservation] = []
    private var notifications: [NSObjectProtocol] = []
    private var current: NativeAudioCommand?
    private var serial: UInt64 = 0
    private var ready = false
    private var wantsPlay = false
    private var sessionActive = false
    private var resumeID: UInt64?
    private var pendingSeek: (serial: UInt64, ms: Int64)?
    private var state: NativeAudioEvent.Kind?
    private var clock: DispatchSourceTimer?
    private var idleRelease: Timer?
    private var outputRetry: Timer?
    private var retriedOutput = false
    private var lastProgress: TimeInterval = 0
    private var lastPosition: Int64 = 0
    private var suspendedDuration: Int64?

    private var position: Int64 {
        if player.currentItem == nil { return lastPosition }
        return pendingSeek?.ms ?? player.currentTime().audioMilliseconds ?? lastPosition
    }
    private var duration: Int64? {
        guard let ms = player.currentItem?.duration.audioMilliseconds, ms > 0 else { return suspendedDuration }
        return ms
    }

    func receive(_ command: NativeAudioCommand) {
        guard command.serial > serial, command.op == .load || command.id == current?.id else { return }
        serial = command.serial
        switch command.op {
        case .load:
            load(command)
        case .play:
            resumeID = nil
            resumePlayback()
        case .pause:
            pause()
        case .seek:
            guard let target = command.positionMs else { return }
            if player.currentItem == nil {
                // A paused seek after a memory warning must not reopen the
                // network stream. Restore this position on the next play.
                lastPosition = max(0, min(target, duration ?? target))
                emit(.seeked)
                updateLockScreen()
                return
            }
            pendingSeek = (serial, max(0, target))
            startClock()
            if wantsPlay { transition(.waiting) }
            if ready { seek() }
        case .volume:
            if let volume = command.volume {
                player.volume = min(1, max(0, volume))
                current?.volume = player.volume
            }
        case .controls:
            current?.canNext = command.canNext
            current?.canPrevious = command.canPrevious
            lockScreen?.controls(command)
        case .stop:
            detach()
        }
    }

    private func load(_ command: NativeAudioCommand, restorePaused: Int64? = nil) {
        detach(replacing: true)
        retriedOutput = false
        current = command
        lastPosition = max(0, restorePaused ?? command.positionMs ?? 0)
        if lastPosition > 0 { pendingSeek = (serial, lastPosition) }
        guard let url = NativeAudioURL.audio(command.url) else { fail(.permission); return }
        guard ["wav", "mp3", "m4a", "flac", "ogg", "aac", "opus", "aif", "aiff", "alac", "caf", "bin"]
            .contains(url.pathExtension.lowercased()) else { fail(.unsupported); return }
        wantsPlay = restorePaused == nil && command.autoplay == true
        player.volume = min(1, max(0, command.volume ?? 1))
        installItem(url)
        if lockScreen == nil { lockScreen = NativeNowPlaying() }
        lockScreen?.load(command, audio: url) { [weak self] action, target in
            // Rust sees every toggle in order, even if two arrive before
            // the first playback command has made its way back to Swift.
            self?.emit(.remote, action: action, target: target)
        }
        startClock()
        if wantsPlay { transition(.waiting) }
        else { transition(.paused) }
    }

    private func installItem(_ url: URL) {
        let asset = AVURLAsset(url: url, options: [
            AVURLAssetReferenceRestrictionsKey: AVAssetReferenceRestrictions.forbidAll.rawValue,
        ])
        let item = AVPlayerItem(asset: asset)
        item.preferredForwardBufferDuration = 12
        player.replaceCurrentItem(with: item)
        observe(item)
    }

    private func observe(_ item: AVPlayerItem) {
        let changed = { [weak self, weak item] in
            DispatchQueue.main.async { [weak self, weak item] in
                guard let self, let item, self.player.currentItem === item else { return }
                self.updateStatus(item)
            }
        }
        observations = [
            item.observe(\.status, options: [.initial, .new]) { _, _ in changed() },
            player.observe(\.status, options: [.initial, .new]) { _, _ in changed() },
            player.observe(\.timeControlStatus, options: [.new]) { _, _ in changed() },
        ]
        let center = NotificationCenter.default
        notifications = [
            center.addObserver(forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main) {
                [weak self, weak item] _ in
                guard let self, let item, self.player.currentItem === item, self.wantsPlay,
                      self.pendingSeek == nil else { return }
                self.wantsPlay = false
                self.transition(.ended)
                self.settleIdle()
            },
            center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: item, queue: .main) {
                [weak self, weak item] note in
                guard let self, let item, self.player.currentItem === item else { return }
                let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error
                self.itemFailure(error, item: item)
            },
        ]
    }

    private func updateStatus(_ item: AVPlayerItem) {
        if item.status == .failed || player.status == .failed {
            itemFailure(item.error ?? player.error, item: item)
            return
        }
        guard item.status == .readyToPlay else { return }
        if !ready {
            ready = true
            emit(.ready)
            updateLockScreen()
            lockScreen?.loadArtwork { [weak self] in self?.updateLockScreen(passive: true) }
            if pendingSeek != nil { seek() }
            else if wantsPlay { playIfReady() }
            else { settleIdle() }
            return
        }
        guard wantsPlay, pendingSeek == nil else { return }
        switch player.timeControlStatus {
        case .playing: transition(.playing)
        case .waitingToPlayAtSpecifiedRate: transition(.waiting)
        // AVPlayer pauses *before* posting its end notification. Reporting
        // this as a user pause would suppress Rust's background advance.
        case .paused: break
        @unknown default: break
        }
    }

    private func resumePlayback() {
        cancelOutputRetry()
        guard let current else { return }
        wantsPlay = true
        if player.currentItem == nil {
            guard let url = NativeAudioURL.audio(current.url) else { fail(.permission); return }
            if lastPosition > 0 { pendingSeek = (serial, lastPosition) }
            installItem(url)
        }
        startClock()
        playIfReady()
    }

    private func cancelOutputRetry() {
        outputRetry?.invalidate()
        outputRetry = nil
    }

    // AVFoundation wraps audio output startup failures in an unknown AVError.
    // Only the underlying audio queue status qualifies for a local rebuild.
    private static func outputStartFailed(_ error: Error?) -> Bool {
        var cause = error as NSError?
        for _ in 0..<6 {
            guard let current = cause else { break }
            if current.domain == NSOSStatusErrorDomain &&
                (current.code == Int(kAudioQueueErr_CannotStart) ||
                 current.code == Int(kAudioQueueErr_CannotStartYet)) { return true }
            cause = current.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return false
    }

    private func itemFailure(_ error: Error?, item: AVPlayerItem) {
        let code = NativeAudioError.classify(error, item: item, opening: !ready)
        guard code == .other, Self.outputStartFailed(error ?? item.error),
              let id = current?.id, wantsPlay, ready, resumeID == nil,
              pendingSeek == nil, !retriedOutput else { fail(code); return }
        retriedOutput = true
        lastPosition = max(position, lastPosition)
        suspendedDuration = duration
        removeItem()
        player = AVPlayer()
        player.volume = current?.volume ?? 1
        transition(.waiting)
        // Let the output route settle. A pause, unplug, stop or newer load
        // cancels this retry. Keep Rust's existing grant, revision and clock.
        outputRetry = Timer.scheduledTimer(withTimeInterval: 0.45, repeats: false) { [weak self] timer in
            guard let self, self.outputRetry === timer, self.current?.id == id, self.wantsPlay else { return }
            self.sessionActive = false
            self.resumePlayback()
        }
    }

    private func playIfReady() {
        guard wantsPlay else { return }
        guard ready, pendingSeek == nil else { transition(.waiting); return }
        if !sessionActive {
            do {
                let session = AVAudioSession.sharedInstance()
                if session.category != .playback { try session.setCategory(.playback, mode: .default) }
                try session.setActive(true)
                sessionActive = true
            } catch {
                // Another app still owns the audio session. Do not launch a
                // second decoder or retry a denied interruption automatically.
                state = nil
                pause()
                return
            }
        }
        player.play()
        transition(player.timeControlStatus == .playing ? .playing : .waiting)
    }

    private func seek() {
        guard let item = player.currentItem, let request = pendingSeek else { return }
        let ms = min(request.ms, duration ?? request.ms)
        player.pause()
        item.cancelPendingSeeks()
        player.seek(to: CMTime(value: ms, timescale: 1000), toleranceBefore: .zero, toleranceAfter: .zero) {
            [weak self, weak item] finished in
            DispatchQueue.main.async { [weak self, weak item] in
                guard let self, let item, self.player.currentItem === item,
                      self.pendingSeek?.serial == request.serial else { return }
                guard finished else { self.fail(.classify(item.error, item: item)); return }
                self.pendingSeek = nil
                self.lastPosition = ms
                self.emit(.seeked)
                self.updateLockScreen()
                if self.wantsPlay { self.playIfReady() }
                else { self.settleIdle() }
            }
        }
    }

    func pause() {
        cancelOutputRetry()
        resumeID = nil
        guard current != nil else { return }
        wantsPlay = false
        player.pause()
        transition(.paused)
        if ready && pendingSeek == nil { settleIdle() }
    }

    func interrupt() {
        sessionActive = false
        guard wantsPlay else { return }
        pause()
        resumeID = current?.id
        cancelIdleRelease()
    }

    func endInterruption(allowed: Bool) {
        let resume = resumeID
        resumeID = nil
        guard let resume, current?.id == resume else { return }
        guard allowed else {
            if ready && pendingSeek == nil { settleIdle() }
            return
        }
        resumePlayback()
    }

    func resetSession() {
        sessionActive = false
        guard let command = current else { return }
        if player.currentItem == nil {
            // The clock and command already describe a suspended decoder.
            // A media-services reset must not reopen a paused network stream.
            player = AVPlayer()
            player.volume = command.volume ?? 1
            updateLockScreen()
            return
        }
        let ms = position
        detach()
        player = AVPlayer()
        load(command, restorePaused: ms)
    }

    func memoryWarning() {
        lockScreen?.dropArtwork()
        releaseIdleItem()
        updateLockScreen(passive: true)
    }

    private func cancelIdleRelease() {
        idleRelease?.invalidate()
        idleRelease = nil
    }

    // Keep short pauses instant. An interrupted item may still be resumed by
    // the system, so only schedule after an explicit pause or denied resume.
    private func settleIdle() {
        stopClock()
        guard idleRelease == nil, resumeID == nil, let item = player.currentItem else { return }
        idleRelease = Timer.scheduledTimer(withTimeInterval: 60, repeats: false) { [weak self, weak item] timer in
            guard let self, self.idleRelease === timer else { return }
            self.idleRelease = nil
            guard let item, self.player.currentItem === item else { return }
            self.releaseIdleItem()
        }
    }

    private func releaseIdleItem() {
        guard !wantsPlay, ready, state == .paused || state == .ended,
              pendingSeek == nil, resumeID == nil else { return }
        lastPosition = position
        suspendedDuration = duration
        removeItem()
    }

    // Sample the media clock, not wall time. One timer also detects a frozen
    // decoder even if AVPlayer still reports "playing". Idle items have none.
    func updateCadence(refreshPosition: Bool = false) {
        guard let clock else { return }
        let background = UIApplication.shared.applicationState == .background
        let interval = DispatchTimeInterval.milliseconds(background ? 1000 : 250)
        clock.schedule(deadline: .now() + interval, repeating: interval, leeway: .milliseconds(background ? 100 : 20))
        if refreshPosition && ready && wantsPlay && pendingSeek == nil {
            // The audio clock can have advanced while the UI was suspended.
            // Publish the measured position before waiting for the next tick.
            sampleClock()
            updateLockScreen()
        }
    }

    private func startClock() {
        cancelIdleRelease()
        lastProgress = ProcessInfo.processInfo.systemUptime
        guard clock == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.setEventHandler { [weak self, weak item = player.currentItem] in
            guard let self, let item, self.player.currentItem === item else { return }
            self.sampleClock()
        }
        clock = timer
        updateCadence()
        timer.resume()
    }

    private func sampleClock() {
        let now = ProcessInfo.processInfo.systemUptime
        let ms = position
        if ready && wantsPlay && pendingSeek == nil && ms != lastPosition {
            lastPosition = ms
            lastProgress = now
            if player.timeControlStatus == .playing { transition(.playing) }
            emit(.time)
        } else if now - lastProgress >= 20 {
            fail(.network)
        } else if wantsPlay && now - lastProgress >= 3 {
            transition(.waiting)
        }
    }

    private func stopClock() {
        clock?.cancel()
        clock = nil
    }

    private func transition(_ next: NativeAudioEvent.Kind) {
        guard state != next else { return }
        state = next
        emit(next)
        updateLockScreen()
    }

    private func updateLockScreen(passive: Bool = false) {
        // Artwork and pressure callbacks can arrive after WebKit takes over
        // but before the queued audio stop. Only real audio playback can reclaim it.
        if lockScreen?.videoHasControl == true && (passive || state != .playing) { return }
        lockScreen?.update(positionMs: position, durationMs: duration, playing: state == .playing)
    }

    private func emit(_ kind: NativeAudioEvent.Kind, code: NativeAudioError? = nil,
                      action: NativeAudioEvent.Action? = nil, target: Int64? = nil) {
        guard let current else { return }
        let ms = target ?? position
        var buffered: Int64?
        for value in player.currentItem?.loadedTimeRanges ?? [] {
            let range = value.timeRangeValue
            if let start = range.start.audioMilliseconds, let end = range.end.audioMilliseconds,
               start <= ms, ms <= end {
                buffered = end
                break
            }
        }
        NativeAudioEvent(event: kind, id: current.id, serial: serial, positionMs: ms,
                         durationMs: duration, bufferedMs: buffered, code: code, action: action).send()
    }

    private func fail(_ code: NativeAudioError) {
        player.pause()
        emit(.error, code: code)
        detach()
    }

    private func removeItem() {
        cancelIdleRelease()
        ready = false
        stopClock()
        observations.forEach { $0.invalidate() }
        observations.removeAll()
        notifications.forEach { NotificationCenter.default.removeObserver($0) }
        notifications.removeAll()
        player.pause()
        player.currentItem?.cancelPendingSeeks()
        player.replaceCurrentItem(with: nil)
    }

    private func detach(replacing: Bool = false) {
        cancelOutputRetry()
        current = nil
        wantsPlay = false
        pendingSeek = nil
        resumeID = nil
        state = nil
        suspendedDuration = nil
        removeItem()
        if !replacing || player.status == .failed {
            // A late stop must not deactivate the audio session under a
            // video that has already claimed the default media center.
            if lockScreen?.videoHasControl == true { sessionActive = false }
            lockScreen?.clear()
            lockScreen = nil
            if player.status == .failed { player = AVPlayer() }
        }
        if sessionActive && !replacing {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            sessionActive = false
        }
    }
}
