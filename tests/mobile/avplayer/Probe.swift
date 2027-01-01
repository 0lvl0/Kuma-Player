// Disposable simulator host. Use the same JSON actions as the production renderer.
import AVFoundation
import UIKit

@_silgen_name("probe_call")
private func callRust(_ input: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>
@_silgen_name("probe_release")
private func releaseRust(_ output: UnsafeMutablePointer<CChar>)

private typealias Object = [String: Any]
private struct Failure: Error { let reason: String }

private func call(_ action: String, _ payload: Any) throws -> Object {
    let json = try JSONSerialization.data(withJSONObject: ["action": action, "payload": payload])
    let output = String(decoding: json, as: UTF8.self).withCString(callRust)
    defer { releaseRust(output) }
    let data = Data(bytes: output, count: strlen(output))
    guard let reply = try JSONSerialization.jsonObject(with: data) as? Object,
          reply["error"] == nil else { throw Failure(reason: action) }
    return reply
}

private func report(_ message: String) {
    print("AVPROBE \(message)")
    fflush(stdout)
}

@main
final class Probe: UIResponder, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let config = UISceneConfiguration(name: nil, sessionRole: session.role)
        config.delegateClass = ProbeScene.self
        return config
    }
}

final class ProbeScene: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
    private let player = AVPlayer()
    private var tracks = [URL]()
    private var generation = 0
    private var ended = 0
    private var stale = 0
    private var observer: NSObjectProtocol?
    private var time: Double { player.currentTime().seconds }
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
                report("FAIL \(error)")
                exit(1)
            }
        }
    }

    private func wait(_ step: String, timeout: Double = 10, until ready: () -> Bool) async throws {
        let limit = ProcessInfo.processInfo.systemUptime + timeout
        while ProcessInfo.processInfo.systemUptime < limit {
            if ready() { return }
            if let error = player.currentItem?.error ?? player.error {
                throw Failure(reason: "\(step) failed, code \((error as NSError).code)")
            }
            try await Task.sleep(nanoseconds: timeout > 10 ? 250_000_000 : 25_000_000)
        }
        throw Failure(reason: "\(step) timed out at \(time)")
    }

    private func play(_ index: Int, mode: String) throws -> Object {
        generation += 1
        let plan = try call("playback:plan", ["generation": generation, "queueLength": tracks.count,
                                              "queueIndex": index, "repeatMode": mode])
        guard plan["generation"] as? Int == generation else { throw Failure(reason: "stale plan") }
        let item = AVPlayerItem(url: tracks[index])
        if let observer { NotificationCenter.default.removeObserver(observer) }
        observer = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification, object: item, queue: .main
        ) { [weak self, generation] _ in
            self?.finish(generation)
        }
        player.replaceCurrentItem(with: item)
        player.play()
        return plan
    }

    private func finish(_ sender: Int) {
        guard sender == generation else { stale += 1; return }
        ended = sender
    }

    private func rapidSkips(from initial: Object) async throws -> Int {
        var plan = initial
        let released = { [weak item = player.currentItem] in item == nil }
        for turn in 0..<12 {
            guard let index = plan["nextIndex"] as? Int, index == (turn + 1) % 2
                else { throw Failure(reason: "manual skip in single repeat") }
            let old = generation
            plan = try play(index, mode: "one")
            finish(old) // Inject a delayed callback from the previous item.
            try await Task.sleep(nanoseconds: 35_000_000)
        }
        try await wait("after rapid skips") {
            released() && player.currentItem?.status == .readyToPlay && time > 0.2
        }
        guard stale == 12, ended != generation, let next = plan["nextIndex"] as? Int, next == 1
            else { throw Failure(reason: "delayed end accepted") }
        report("12 rapid skips, 12 stale callbacks ignored, old item released")
        return next
    }

    private func run() async throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback)
        try session.setActive(true)
        player.isMuted = true
        let album = Bundle.main.bundleURL.appendingPathComponent("album")
        let size = try album.appendingPathComponent("b.m4a").resourceValues(forKeys: [.fileSizeKey]).fileSize
        let opened = try call("open", ["album": album.path])
        guard let urls = opened["tracks"] as? [String], let next = opened["nextTrack"] as? Object
            else { throw Failure(reason: "fixtures") }
        tracks = urls.compactMap(URL.init(string:))
        guard tracks.count == 2 else { throw Failure(reason: "fixture URLs") }

        let started = ProcessInfo.processInfo.systemUptime
        let first = try play(0, mode: "off")
        try await wait("WAV start") { time > 0.05 }
        report("WAV advanced 50ms in \(Int(1000 * (ProcessInfo.processInfo.systemUptime - started)))ms")
        player.pause()
        let paused = time
        try await Task.sleep(nanoseconds: 250_000_000)
        guard abs(time - paused) < 0.03 else { throw Failure(reason: "pause") }
        let target = CMTime(seconds: 4, preferredTimescale: 44100)
        guard await player.seek(to: target, toleranceBefore: .zero, toleranceAfter: .zero),
              abs(time - 4) < 0.05 else { throw Failure(reason: "seek") }
        let saved = try call("playback:saveState", ["filePath": tracks[0].absoluteString,
            "positionMs": Int((time * 1000).rounded()), "durationMs": 6000])
        guard saved["ok"] as? Bool == true else { throw Failure(reason: "save checkpoint") }
        report("paused, seek to \(time)s")
        player.play()
        guard let second = first["advanceIndex"] as? Int, second == 1
            else { throw Failure(reason: "advance") }
        let warm = try call("mediaCache:prefetchAudio", next)
        let stats = try call("mediaCache:stats", [:])
        guard warm["status"] as? String == "ready", ended != generation,
              let bytes = stats["usedBytes"] as? Int, bytes == 2 * 1024 * 1024
            else { throw Failure(reason: "prefetch") }
        report("next AAC first block ready before end: \(bytes) bytes")
        let checks = try call("isolation", [:])
        guard checks["switched"] as? Int == 403, checks["removed"] as? Int == 403
            else { throw Failure(reason: "account isolation") }
        report("cached Range after switching account: 403, after removing fixture credentials: 403")
        try await wait("WAV natural end") { ended == generation }
        let all = try play(second, mode: "all")
        try await wait("AAC start") { time > 0.10 }
        report("BACKGROUND_READY")
        try await wait("background") { background }
        let atBackground = time
        try await wait("AAC natural end", timeout: 170) { ended == generation }
        guard background, time > atBackground + 120,
              let wrap = all["advanceIndex"] as? Int, wrap == 0,
              all["restartOnAdvance"] as? Bool == true else { throw Failure(reason: "background repeat") }
        report("AAC progressed \(time - atBackground)s in background")
        let one = try play(wrap, mode: "one")
        try await wait("background wrap") { time > 0.15 }
        guard background, time < 2 else { throw Failure(reason: "wrap did not restart in background") }
        report("FOREGROUND_READY")
        try await wait("return") { UIApplication.shared.applicationState == .active }

        guard one["loopCurrent"] as? Bool == true, one["advanceIndex"] is NSNull
            else { throw Failure(reason: "single repeat") }
        let skip = try await rapidSkips(from: one)
        let checkpoint = try call("playback:getState", tracks[0].absoluteString)
        guard checkpoint["positionMs"] as? Int == 4000 else { throw Failure(reason: "checkpoint lost") }
        report("Rust checkpoint retained at 4000ms")
        // Stop the simulated server while keeping the original account active.
        // Use a fresh AVURLAsset identity so AVPlayer cannot reuse its old item.
        player.pause()
        let offline = try call("offline", [:])
        guard offline["status"] as? Int == 206,
              let total = offline["cachedBytes"] as? Int, total > bytes, total == size
            else { throw Failure(reason: "offline cache incomplete") }
        tracks[skip].append(queryItems: [URLQueryItem(name: "offline", value: "1")])
        let last = try play(skip, mode: "off")
        guard last["advanceIndex"] is NSNull else { throw Failure(reason: "past queue end") }
        try await wait("offline AAC") { time > 0.4 }
        let tail = CMTime(seconds: 148, preferredTimescale: 44100)
        guard await player.seek(to: tail, toleranceBefore: .zero, toleranceAfter: .zero)
            else { throw Failure(reason: "offline seek") }
        try await wait("offline tail") { time > 148.2 }
        report("offline AAC crossed 148s after seek, origin stopped, cache \(total) bytes")
        try await wait("offline final stop") { ended == generation && player.rate == 0 }
        player.replaceCurrentItem(with: nil)
        let removed = try call("removeSource", [:])
        guard removed["status"] as? Int == 403 else { throw Failure(reason: "stale cache grant") }
        report("cached Range after source withdrawal: 403")
        if let observer { NotificationCenter.default.removeObserver(observer) }
        try session.setActive(false, options: .notifyOthersOnDeactivation)
    }
}
