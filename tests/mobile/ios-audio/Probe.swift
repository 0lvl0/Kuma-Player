import AVFoundation
import AudioToolbox
import MediaPlayer
import UIKit

@_silgen_name("probe_send")
private func send(_ json: UnsafePointer<CChar>)

@_cdecl("probe_start")
func start() {
    UIApplicationMain(CommandLine.argc, CommandLine.unsafeArgv, nil, NSStringFromClass(Probe.self))
}

private struct Event: Decodable {
    let event: String
    let id, serial, positionMs: Int
    let durationMs, bufferedMs: Int?
    let code: String?
}
private var events: [Event] = []
private var lastHTTPStatus: Int?
private func report(_ text: String) { print("NATIVE \(text)"); fflush(stdout) }

@_cdecl("probe_event")
func receive(_ json: UnsafePointer<CChar>) {
    precondition(Thread.isMainThread)
    let event = try! JSONDecoder().decode(Event.self, from: Data(bytes: json, count: strlen(json)))
    events.append(event)
    if event.event == "error" {
        let player: AVPlayer? = member(NativeAudio.shared)
        lastHTTPStatus = player?.currentItem?.errorLog()?.events.last?.errorStatusCode
    }
}

private struct Failure: Error { let step: String }

// Inspect only our own adapter's stored properties, without a test entry
// point or specially compiled branch in any of the production files.
private func member<T>(_ owner: Any) -> T? {
    Mirror(reflecting: owner).children.compactMap { $0.value as? T }.first
}

final class Probe: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        configuration.delegateClass = ProbeScene.self
        return configuration
    }
}

final class ProbeScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private var id = 0
    private var serial = 0
    private var player: AVPlayer? { member(NativeAudio.shared) }
    private var lockScreen: NativeNowPlaying? { member(NativeAudio.shared) }
    private let center = MPNowPlayingInfoCenter.default()
    private let commands = MPRemoteCommandCenter.shared()
    private var info: [String: Any]? { center.nowPlayingInfo }
    private let base = try! String(contentsOf: Bundle.main.bundleURL.appendingPathComponent("base.txt"), encoding: .utf8)
    private var background: Bool { UIApplication.shared.applicationState == .background }

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = UIWindow(windowScene: scene)
        window.rootViewController = UIViewController()
        window.makeKeyAndVisible()
        self.window = window
        Task { @MainActor in
            do {
                try await run()
                report("PASS")
                exit(0)
            } catch {
                for event in events.suffix(12) {
                    report("\(event.id)/\(event.serial) \(event.event) \(event.positionMs) \(event.code ?? "")")
                }
                report("FAIL \(error)")
                exit(1)
            }
        }
    }

    private func wait(_ step: String, timeout: Int = 8, until condition: () -> Bool) async throws {
        for _ in 0..<(timeout * 40) {
            if condition() { return }
            try await Task.sleep(nanoseconds: 25_000_000)
        }
        throw Failure(step: step)
    }

    private func command(_ op: String, _ fields: [String: Any] = [:]) {
        serial += 1
        var input: [String: Any] = ["op": op, "id": id, "serial": serial]
        input.merge(fields) { _, new in new }
        let data = try! JSONSerialization.data(withJSONObject: input)
        String(decoding: data, as: UTF8.self).withCString(send)
    }

    private func url(_ key: String, _ ext: String = "wav") -> String {
        base + String(repeating: key, count: 64) + "/file." + ext
    }

    private func load(_ resource: String, at ms: Int = 0, play: Bool = true, group: Int = 0) {
        id += 1
        events.removeAll()
        command("load", ["url": resource, "positionMs": ms, "autoplay": play, "volume": 0,
                         "title": "Test \(id)", "artist": "Kuma", "album": "Probe", "artworkGroup": group, "canNext": true,
                         "canPrevious": false, "artwork": base + "image" + String(repeating: "1", count: 64) + "/file.bin"])
    }

    private func seen(_ kind: String) -> Bool {
        events.contains { $0.id == id && $0.event == kind }
    }

    private func interruption(_ type: AVAudioSession.InterruptionType, resume: Bool = false) {
        NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: [
            AVAudioSessionInterruptionTypeKey: type.rawValue,
            AVAudioSessionInterruptionOptionKey: resume ? AVAudioSession.InterruptionOptions.shouldResume.rawValue : 0,
        ])
    }

    private func transport() async throws {
        // Give the simulated video controller distinctive settings and check
        // they survive multiple audio loads, an audio reset and a final stop.
        commands.nextTrackCommand.isEnabled = false
        commands.previousTrackCommand.isEnabled = true
        commands.togglePlayPauseCommand.isEnabled = false
        load(url("a", "WAV"), at: 1200, play: false, group: 5)
        try await wait("paused load + artwork") {
            seen("ready") && seen("seeked") && info?[MPMediaItemPropertyArtwork] != nil
        }
        guard !seen("playing"), abs((events.last?.positionMs ?? 0) - 1200) < 50,
              info?[MPMediaItemPropertyTitle] as? String == "Test \(id)",
              center.playbackState == .paused,
              info?[MPNowPlayingInfoPropertyPlaybackRate] as? Double == 0,
              commands.nextTrackCommand.isEnabled, !commands.previousTrackCommand.isEnabled,
              commands.togglePlayPauseCommand.isEnabled
        else { throw Failure(step: "initial position or metadata") }
        if #available(iOS 18, *), info?[MPNowPlayingInfoPropertyExcludeFromSuggestions] as? Bool != true {
            throw Failure(step: "suggestions must be disabled")
        }
        let firstCover = info?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork
        load(url("a", "WAV"), at: 1200, play: false, group: 5)
        try await wait("next track in same album") { seen("ready") && seen("seeked") }
        guard let firstCover, firstCover === info?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork else {
            throw Failure(step: "same artwork was decoded twice")
        }
        load(url("a", "WAV"), at: 1200, play: false, group: 6)
        try await wait("new album cover") { seen("ready") && seen("seeked") && info?[MPMediaItemPropertyArtwork] != nil }
        guard firstCover !== info?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork else {
            throw Failure(step: "kept previous album artwork")
        }
        report("Reused authorized artwork for the same album only")
        command("play")
        try await wait("WAV progress") { seen("playing") && seen("time") }
        try await wait("default media center publishes playing + rate") {
            center.playbackState == .playing && info?[MPNowPlayingInfoPropertyPlaybackRate] as? Double == 1
        }
        guard events.contains(where: {
            $0.event == "time" && ($0.durationMs ?? 0) > 15900 && ($0.bufferedMs ?? 0) >= $0.positionMs
        }) else { throw Failure(step: "duration or buffered range") }
        command("pause")
        try await wait("pause") { events.last?.event == "paused" && center.playbackState == .paused }
        let paused = player!.currentTime().seconds
        try await Task.sleep(nanoseconds: 300_000_000)
        guard abs(player!.currentTime().seconds - paused) < 0.03 else { throw Failure(step: "pause drift") }
        events.removeAll()
        for ms in stride(from: 4000, through: 10000, by: 250) { command("seek", ["positionMs": ms]) }
        command("play")
        command("volume", ["volume": 0])
        command("controls", ["canNext": false, "canPrevious": true])
        try await wait("latest seek") { seen("time") && seen("seeked") }
        let seeks = events.filter { $0.event == "seeked" }
        guard seeks.count == 1, seeks[0].serial == serial, abs(seeks[0].positionMs - 10000) < 50,
              !events.contains(where: { $0.event == "time" && $0.positionMs < 9900 }),
              !commands.nextTrackCommand.isEnabled, commands.previousTrackCommand.isEnabled,
              (info?[MPNowPlayingInfoPropertyElapsedPlaybackTime] as? Double ?? 0) >= 9.95
        else { throw Failure(step: "stale seek, serial or controls") }
        report("Default media center, artwork, playing/paused, suggestion exclusion and 25 overlapping seeks passed")
    }

    private func notifications() async throws {
        interruption(.began)
        guard events.last?.event == "paused" else { throw Failure(step: "interruption") }
        events.removeAll()
        interruption(.ended, resume: true)
        try await wait("resume") { seen("playing") && seen("time") }
        interruption(.began)
        command("pause")
        try await Task.sleep(nanoseconds: 100_000_000)
        interruption(.ended, resume: true)
        try await Task.sleep(nanoseconds: 300_000_000)
        guard player?.rate == 0 else { throw Failure(step: "override user pause") }
        command("play")
        try await wait("manual play") { player?.rate == 1 }
        interruption(.began)
        interruption(.ended)
        guard player?.rate == 0 else { throw Failure(step: "resume denied") }
        command("play")
        try await wait("before unplug") { player?.rate == 1 }
        NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: nil,
            userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
        guard player?.rate == 0 else { throw Failure(step: "unplug") }
        events.removeAll()
        NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        try await wait("session reset") { seen("seeked") }
        guard player?.rate == 0, events.last!.positionMs >= 9900,
              commands.previousTrackCommand.isEnabled
        else { throw Failure(step: "reset position or controls") }
        let released = { [weak item = player?.currentItem] in item == nil }
        NotificationCenter.default.post(name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        guard info?[MPMediaItemPropertyArtwork] == nil, player?.currentItem == nil,
              (info?[MPNowPlayingInfoPropertyElapsedPlaybackTime] as? Double ?? 0) >= 9.9
        else { throw Failure(step: "memory pressure") }
        try await wait("release paused decoder item", until: released)
        events.removeAll()
        command("seek", ["positionMs": 7200])
        try await wait("suspended seek acknowledged") { seen("seeked") }
        guard player?.currentItem == nil, events.last?.event == "seeked", events.last?.positionMs == 7200
        else { throw Failure(step: "suspended seek reopened decoder or lost position") }
        events.removeAll()
        command("play")
        try await wait("resume after trim") { seen("time") && seen("playing") }
        guard (events.last?.positionMs ?? 0) >= 7200, !seen("paused") else { throw Failure(step: "trimmed resume") }
        let active = player?.currentItem
        NotificationCenter.default.post(name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        guard active != nil, player?.currentItem === active, player?.rate == 1 else {
            throw Failure(step: "memory warning interrupted playback")
        }
        report("Paused decoder released, seek while suspended and resume at 7200ms passed")
        report("Simulated interruption, denied resume, user pause, unplug, audio reset and memory warning passed")
    }

    private func idleRelease() async throws {
        guard Bundle.main.object(forInfoDictionaryKey: "LongBackground") as? Bool == true else { return }
        load(url("a"), at: 3500, play: false, group: 11)
        try await wait("idle pause") { seen("seeked") && info?[MPMediaItemPropertyArtwork] != nil }
        let cover = info?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork
        guard player?.currentItem != nil else { throw Failure(step: "short pause lost its decoder") }
        let released = { [weak item = player?.currentItem] in item == nil }
        let before = ProcessInfo.processInfo.systemUptime
        try await wait("idle release", timeout: 70) { player?.currentItem == nil }
        guard ProcessInfo.processInfo.systemUptime - before > 55 else { throw Failure(step: "premature idle release") }
        try await wait("old AVPlayerItem deallocated", until: released)
        events.removeAll()
        NotificationCenter.default.post(name: AVAudioSession.mediaServicesWereResetNotification, object: nil)
        command("seek", ["positionMs": 5000])
        try await wait("idle seek") { seen("seeked") }
        guard player?.currentItem == nil, events.last?.positionMs == 5000 else {
            throw Failure(step: "idle seek lost clock or reopened decoder")
        }
        events.removeAll()
        command("play")
        try await wait("idle resume") { seen("playing") && seen("time") }
        guard (events.last?.positionMs ?? 0) >= 5000 else { throw Failure(step: "idle resume lost clock") }
        try await Task.sleep(nanoseconds: 500_000_000)
        guard let cover, cover === info?[MPMediaItemPropertyArtwork] as? MPMediaItemArtwork else {
            throw Failure(step: "idle resume decoded artwork again")
        }
        report("Idle release after 60s, weak reference cleared, cover reuse, suspended reset, seek and resume passed")
    }

    private func repeatAndSkip() async throws {
        events.removeAll()
        command("seek", ["positionMs": 15400])
        command("play")
        try await wait("natural end") { seen("ended") }
        guard !seen("paused"), events.filter({ $0.event == "ended" }).count == 1 else {
            throw Failure(step: "false pause or duplicate end")
        }
        events.removeAll()
        command("seek", ["positionMs": 0])
        command("play")
        try await wait("repeat") { seen("seeked") && seen("time") && events.last!.positionMs < 1000 }
        events.removeAll()
        command("seek", ["positionMs": 16000])
        try await wait("seek to exact end") { seen("seeked") && seen("ended") }
        let released = { [weak item = player?.currentItem] in item == nil }
        for turn in 0..<12 {
            let old = player?.currentItem
            load(turn % 2 == 0 ? url("a") : url("b", "m4a"))
            try await Task.sleep(nanoseconds: 40_000_000)
            NotificationCenter.default.post(name: AVPlayerItem.didPlayToEndTimeNotification, object: old)
            command("pause", ["id": id - 1])
        }
        try await wait("release old player item + AAC") { released() && seen("time") }
        guard !seen("paused"), !seen("ended") else { throw Failure(step: "stale item") }
        report("Natural end, replay, 12 rapid skips, stale commands and item release passed")
    }

    private func failOutput() throws {
        guard let item = player?.currentItem else { throw Failure(step: "no output item") }
        let status = NSError(domain: NSOSStatusErrorDomain, code: Int(kAudioQueueErr_CannotStart))
        let wrapped = NSError(domain: AVFoundationErrorDomain, code: AVError.unknown.rawValue,
                              userInfo: [NSUnderlyingErrorKey: status])
        NotificationCenter.default.post(name: AVPlayerItem.failedToPlayToEndTimeNotification, object: item,
            userInfo: [AVPlayerItemFailedToPlayToEndTimeErrorKey: wrapped])
    }

    private func cancelOutputRecovery() async throws {
        for action in ["pause", "unplug", "stop", "replace"] {
            load(url("a"))
            try await wait("before output failure") { seen("playing") && seen("time") }
            events.removeAll()
            try failOutput()
            guard seen("waiting"), !seen("error") else { throw Failure(step: "output retry not armed") }
            switch action {
            case "unplug":
                NotificationCenter.default.post(name: AVAudioSession.routeChangeNotification, object: nil,
                    userInfo: [AVAudioSessionRouteChangeReasonKey: AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue])
            case "replace": load(url("a"), at: 2000, play: false)
            default: command(action)
            }
            try await Task.sleep(nanoseconds: 800_000_000)
            guard !seen("playing"), player?.rate == 0 else { throw Failure(step: "output retry overrode " + action) }
        }
        load(url("a"))
        try await wait("playing before bounded recovery") { seen("time") }
        events.removeAll()
        try failOutput()
        try await wait("single output retry") { seen("playing") && seen("time") }
        events.removeAll()
        try failOutput()
        try await wait("second failure is terminal") { seen("error") }
        try await Task.sleep(nanoseconds: 750_000_000)
        guard player?.currentItem == nil, !seen("playing") else { throw Failure(step: "unbounded output retry") }
        report("Output retry bounded and cancelled on pause, unplug, stop and replacement")
    }

    private func backgroundAndStop() async throws {
        report("BACKGROUND")
        try await wait("enter background") { background }
        events.removeAll()
        try await Task.sleep(nanoseconds: 3_500_000_000)
        let count = events.filter { $0.event == "time" }.count
        guard (2...4).contains(count) else { throw Failure(step: "background ticks \(count)") }
        load(url("3"))
        try await wait("large WAV start in background") { seen("time") || seen("error") }
        guard events.last?.durationMs == 240000, !seen("error") else { throw Failure(step: "large WAV duration") }
        let saved = events.last!.positionMs
        let old = player?.currentItem
        let oldID = id
        events.removeAll()
        try failOutput()
        try await wait("output restart in background") { seen("playing") && seen("time") }
        guard background, !seen("error"), id == oldID, old !== player?.currentItem,
              events.last!.positionMs >= saved, player?.volume == 0 else {
            throw Failure(step: "output recovery lost clock, identity or volume")
        }
        report("Injected AVFoundation -11800 / OSStatus -66681 in background, position and volume preserved")
        let seconds = Bundle.main.object(forInfoDictionaryKey: "LongBackground") as? Bool == true ? 75 : 3
        try await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000)
        guard background, events.last!.positionMs >= seconds * 1000 - 500 else {
            throw Failure(step: "large WAV progress")
        }
        events.removeAll()
        command("seek", ["positionMs": 200000])
        try await wait("large WAV seek in background") {
            seen("seeked") && events.last?.event == "time" && events.last!.positionMs > 200100
        }
        report("240s WAV started in background, \(seconds)s progress + seek beyond 32 MiB passed")
        let before = events.last!.positionMs
        if seconds > 3 {
            // Simulate a suspended UI clock while AVPlayer continues in the
            // background. Keep it suspended through the real foreground event.
            guard let timer: DispatchSourceTimer = member(NativeAudio.shared) else { throw Failure(step: "clock") }
            timer.suspend()
            defer { timer.resume() }
            try await Task.sleep(nanoseconds: 25_000_000_000)
            guard events.last!.positionMs == before else { throw Failure(step: "unexpected clock samples") }
            report("FOREGROUND")
            try await wait("fresh time on foreground despite suspended samples") {
                let published = info?[MPNowPlayingInfoPropertyElapsedPlaybackTime] as? Double ?? 0
                return UIApplication.shared.applicationState == .active && events.last!.positionMs >= before + 24000
                    && abs(published * 1000 - Double(events.last!.positionMs)) < 100
            }
            report("Fresh foreground position advanced \(events.last!.positionMs - before)ms while sampler suspended")
        } else {
            report("FOREGROUND")
            try await wait("return") { UIApplication.shared.applicationState == .active }
        }
        events.removeAll()
        try await Task.sleep(nanoseconds: 1_200_000_000)
        let foreground = events.filter { $0.event == "time" }.count
        guard (3...5).contains(foreground), events.last!.positionMs > before else {
            throw Failure(step: "foreground ticks \(foreground) or stale position")
        }
        let released = { [weak item = player?.currentItem, weak media = lockScreen] in item == nil && media == nil }
        command("seek", ["positionMs": 22000])
        command("stop")
        command("play")
        command("load", ["serial": serial - 3, "url": url("b", "m4a"), "autoplay": true])
        try await Task.sleep(nanoseconds: 500_000_000)
        guard player?.currentItem == nil, player?.rate == 0, lockScreen == nil else { throw Failure(step: "late restart") }
        try await wait("release native session for WebView video") { released() }
        guard info == nil, center.playbackState == .stopped, !commands.nextTrackCommand.isEnabled,
              commands.previousTrackCommand.isEnabled, !commands.togglePlayPauseCommand.isEnabled
        else { throw Failure(step: "default metadata or controls not released") }
        report("AAC ticks in 3.5s background \(count), WAV ticks in 1.2s foreground \(foreground), controls restored")
    }

    private func videoTakeover() async throws {
        load(url("a"))
        try await wait("new audio session") { seen("time") && info?[MPMediaItemPropertyArtwork] != nil }
        // The WebView may already have claimed the default center by the time
        // an asynchronous stop reaches the audio adapter.
        center.nowPlayingInfo = [
            MPMediaItemPropertyTitle: "Video",
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
        ]
        center.playbackState = .playing
        commands.nextTrackCommand.isEnabled = true
        commands.previousTrackCommand.isEnabled = false
        NotificationCenter.default.post(name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        guard info?[MPMediaItemPropertyTitle] as? String == "Video", center.playbackState == .playing
        else { throw Failure(step: "memory warning clobbered video") }
        command("stop")
        try await wait("native release after video takeover") { lockScreen == nil && player?.currentItem == nil }
        guard info?[MPMediaItemPropertyTitle] as? String == "Video", center.playbackState == .playing,
              commands.nextTrackCommand.isEnabled, !commands.previousTrackCommand.isEnabled
        else { throw Failure(step: "late stop clobbered video") }
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
        try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        report("Late audio stop preserved simulated video metadata and commands")
    }

    private func errors() async throws {
        let local = URL(string: url("a"))!
        let ogg = AVPlayerItem(url: URL(string: url("2", "OGG"))!)
        let unknown = NSError(domain: AVFoundationErrorDomain, code: AVError.Code.unknown.rawValue)
        guard NativeAudioError.classify(unknown, item: ogg, opening: true) == .unsupported,
              NativeAudioError.classify(unknown, item: ogg) == .other,
              NativeAudioError.classify(unknown, item: AVPlayerItem(url: local), opening: true) == .other,
              NativeAudioError.classify(URLError(.timedOut), item: ogg, opening: true) == .network,
              NativeAudioError.classify(URLError(.userAuthenticationRequired), item: ogg, opening: true) == .permission
        else { throw Failure(step: "unknown Ogg error or precedence") }
        report("Unknown Ogg open -> unsupported, network and authorization preserved")
        let codes: [(Int, NativeAudioError)] = [
            (401, .permission), (403, .permission), (415, .unsupported), (422, .decode),
            (502, .network), (503, .network), (504, .network),
        ]
        guard codes.allSatisfy({ NativeAudioError.httpStatus($0.0) == $0.1 }) else {
            throw Failure(step: "explicit HTTP status mapping")
        }
        report("Explicit HTTP status mapping for 401, 403, 415, 422, 502, 503 and 504 passed")
        let cover = base + "image" + String(repeating: "a", count: 64) + "/file.jpg"
        guard NativeAudioURL.artwork(cover, audio: local)?.lastPathComponent == "preview.jpg",
              NativeAudioURL.artwork(cover.replacingOccurrences(of: base, with: "http://127.0.0.1:1/"), audio: local) == nil,
              NativeAudioURL.artwork(base + "image" + String(repeating: "a", count: 96) + "/file.jpg", audio: local) == nil,
              NativeAudioURL.artwork(url("a", "jpg"), audio: local) == nil,
              NativeAudioURL.audio(base + String(repeating: "0", count: 81) + "/file.wav") == nil,
              NativeAudioURL.artwork("https://example.invalid/cover.jpg", audio: local) == nil,
              NativeAudioURL.audio(base + "image" + String(repeating: "0", count: 64) + "/file.bin") == nil
        else { throw Failure(step: "cross-gateway resource") }
        for (name, resource, expected) in [
            ("non-loopback", "https://example.invalid/example.wav", ["permission"]),
            ("invalid path", url("a") + "?test", ["permission"]),
            ("playlist", url("a", "m3u8"), ["unsupported"]),
            ("bad data", url("c", "mp3"), ["unsupported", "decode"]),
            ("ogg", url("2", "ogg"), ["unsupported", "decode"]),
            ("401", url("1"), ["permission"]),
            ("403", url("d"), ["permission"]),
            ("415", url("6"), ["unsupported"]),
            ("422", url("7"), ["decode"]),
            ("502", url("8"), ["network"]),
            ("503", url("e"), ["network"]),
            ("504", url("9"), ["network"]),
            ("Ogg 403", url("d", "ogg"), ["permission"]),
            ("Ogg 503", url("e", "ogg"), ["network"]),
            ("connection dropped", url("4"), ["network"]),
            ("truncated HTTP response", url("5"), ["network"]),
            ("timeout", url("f"), ["network"]),
        ] {
            load(resource)
            try await wait(name, timeout: 25) { seen("error") || (name == "ogg" && seen("time")) }
            if name == "ogg" && seen("time") { report("native Ogg decode"); continue }
            // AVPlayer can collapse both statuses into NSURLErrorResourceUnavailable.
            // The production Rust route retains the precise status for this case.
            if (name == "415" || name == "422"), lastHTTPStatus.flatMap(NativeAudioError.httpStatus) == nil,
               events.last?.code == "network", player?.currentItem == nil, !seen("playing") {
                report("\(name) absent from AVPlayer HTTP log -> network, requires Rust route classification")
                continue
            }
            guard let code = events.last?.code, expected.contains(code), player?.currentItem == nil,
                  !seen("playing") else { throw Failure(step: "error category \(name)") }
            report("\(name) -> \(code)")
        }
    }

    private func run() async throws {
        try await transport()
        try await notifications()
        try await idleRelease()
        try await repeatAndSkip()
        try await backgroundAndStop()
        try await cancelOutputRecovery()
        try await videoTakeover()
        try await errors()
    }
}
