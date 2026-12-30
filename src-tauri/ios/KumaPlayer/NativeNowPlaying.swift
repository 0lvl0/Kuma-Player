import ImageIO
import MediaPlayer
import UIKit

// The lock screen follows the app's default center. Borrow it only during
// native audio playback, then give WebKit back its existing command settings.
final class NativeNowPlaying {
    typealias Action = NativeAudioEvent.Action
    private let center = MPNowPlayingInfoCenter.default()
    private let commands = MPRemoteCommandCenter.shared()
    private var targets: [(MPRemoteCommand, Any)] = []
    private var previousControls: [(MPRemoteCommand, Bool)] = []
    private var info: [String: Any] = [:]
    private var artwork: URLSessionDataTask?
    private var artworkURL: URL?
    private var artworkGroup: UInt64?
    private var id: UInt64?

    var videoHasControl: Bool {
        center.nowPlayingInfo?[MPNowPlayingInfoPropertyMediaType] as? UInt == MPNowPlayingInfoMediaType.video.rawValue
    }

    func load(_ command: NativeAudioCommand, audio: URL,
              remote: @escaping (Action, Int64?) -> Void) {
        let first = id == nil
        if first { UIApplication.shared.beginReceivingRemoteControlEvents() }
        removeTargets()
        id = command.id
        let url = NativeAudioURL.artwork(command.artwork, audio: audio)
        let previous = url != nil && (command.artworkGroup ?? 0) > 0 && command.artworkGroup == artworkGroup
            ? info[MPMediaItemPropertyArtwork] : nil
        dropArtwork()
        artworkGroup = command.artworkGroup
        artworkURL = previous == nil ? url : nil
        info = [
            MPMediaItemPropertyTitle: command.title ?? "",
            MPMediaItemPropertyArtist: command.artist ?? "",
            MPMediaItemPropertyAlbumTitle: command.album ?? "",
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: 1.0,
        ]
        info[MPMediaItemPropertyArtwork] = previous
        if #available(iOS 18, *) { info[MPNowPlayingInfoPropertyExcludeFromSuggestions] = true }
        func listen(_ button: MPRemoteCommand, _ action: Action) {
            if first { previousControls.append((button, button.isEnabled)) }
            let token = button.addTarget { [weak self, weak button, id = command.id] event in
                var target: Int64?
                if action == .seek {
                    guard let seconds = (event as? MPChangePlaybackPositionCommandEvent)?.positionTime,
                          seconds.isFinite, seconds >= 0, seconds < Double(Int64.max) / 1000
                    else { return .commandFailed }
                    target = Int64((seconds * 1000).rounded())
                }
                DispatchQueue.main.async { [weak self, weak button, target] in
                    guard self?.id == id, button?.isEnabled == true else { return }
                    remote(action, target)
                }
                return .success
            }
            button.isEnabled = true
            targets.append((button, token))
        }
        listen(commands.playCommand, .play)
        listen(commands.pauseCommand, .pause)
        listen(commands.togglePlayPauseCommand, .toggle)
        listen(commands.stopCommand, .stop)
        listen(commands.changePlaybackPositionCommand, .seek)
        listen(commands.nextTrackCommand, .next)
        listen(commands.previousTrackCommand, .previous)
        controls(command)
    }

    // Do not compete with the initial audio range. The capability and image
    // belong only to the current decoder item.
    func loadArtwork(refresh: @escaping () -> Void) {
        guard let id, let url = artworkURL else { return }
        guard artwork?.state != .running else { return }
        artwork = CoverRequest.load(url) { [weak self] task, image in
            guard let self, self.id == id, self.artwork === task else { return }
            self.artwork = nil
            self.artworkURL = nil
            self.info[MPMediaItemPropertyArtwork] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
            refresh()
        }
    }

    func controls(_ command: NativeAudioCommand) {
        commands.nextTrackCommand.isEnabled = command.canNext == true
        commands.previousTrackCommand.isEnabled = command.canPrevious == true
    }

    func update(positionMs: Int64, durationMs: Int64?, playing: Bool) {
        info[MPMediaItemPropertyPlaybackDuration] = durationMs.map { Double($0) / 1000 }
        info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = Double(positionMs) / 1000
        info[MPNowPlayingInfoPropertyPlaybackRate] = playing ? 1.0 : 0.0
        center.nowPlayingInfo = info
        center.playbackState = playing ? .playing : .paused
    }

    func dropArtwork() {
        artwork?.cancel()
        artwork = nil
        artworkURL = nil
        artworkGroup = nil
        info[MPMediaItemPropertyArtwork] = nil
    }

    private func removeTargets() {
        for (button, token) in targets { button.removeTarget(token) }
        targets.removeAll()
    }

    func clear() {
        guard id != nil else { return }
        id = nil
        removeTargets()
        dropArtwork()
        info.removeAll()
        // If a video has already published its metadata, leave it in place.
        if !videoHasControl {
            center.playbackState = .stopped
            center.nowPlayingInfo = nil
            for (button, enabled) in previousControls { button.isEnabled = enabled }
        }
        previousControls.removeAll()
        UIApplication.shared.endReceivingRemoteControlEvents()
    }
}

// URLSession delivers each request serially on its own background queue.
// Bound even chunked responses before decoding, and never cache capabilities.
private final class CoverRequest: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private static let limit = 1024 * 1024
    private var bytes = Data()
    private let completion: (URLSessionTask, UIImage) -> Void

    private init(_ completion: @escaping (URLSessionTask, UIImage) -> Void) {
        self.completion = completion
    }

    static func load(_ url: URL, completion: @escaping (URLSessionTask, UIImage) -> Void) -> URLSessionDataTask {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        configuration.timeoutIntervalForResource = 10
        let session = URLSession(configuration: configuration, delegate: CoverRequest(completion), delegateQueue: nil)
        let task = session.dataTask(with: url)
        task.priority = URLSessionTask.lowPriority
        task.resume()
        session.finishTasksAndInvalidate()
        return task
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        let valid = (response as? HTTPURLResponse)?.statusCode == 200 && response.expectedContentLength <= Self.limit
        completionHandler(valid ? .allow : .cancel)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard data.count <= Self.limit - bytes.count else { dataTask.cancel(); return }
        bytes.append(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard error == nil, let source = CGImageSourceCreateWithData(bytes as CFData, nil) else { return }
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: 384,
        ] as CFDictionary
        guard let thumbnail = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return }
        DispatchQueue.main.async { [completion] in completion(task, UIImage(cgImage: thumbnail)) }
    }
}
