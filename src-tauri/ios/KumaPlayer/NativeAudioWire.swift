import AVFoundation

// Rust owns queue order, repeat policy and recovery. A command's C string is
// valid only until this function returns, including when called off the main thread.
func nativeAudioCommand(_ json: UnsafePointer<CChar>) {
    let data = Data(bytes: json, count: strlen(json))
    DispatchQueue.main.async {
        guard let command = try? JSONDecoder().decode(NativeAudioCommand.self, from: data),
              command.id > 0 else { return }
        NativeAudio.shared.receive(command)
    }
}

@_silgen_name("kuma_native_audio_event")
private func notifyAudioCore(_ json: UnsafePointer<CChar>)

struct NativeAudioCommand: Decodable {
    enum Operation: String, Decodable { case load, play, pause, seek, volume, controls, stop }
    let op: Operation
    let id, serial: UInt64
    let artworkGroup: UInt64?
    let url, title, artist, album, artwork: String?
    let positionMs: Int64?
    let autoplay: Bool?
    var volume: Float?
    var canNext, canPrevious: Bool?
}

struct NativeAudioEvent: Encodable {
    enum Kind: String, Encodable { case ready, playing, waiting, paused, time, seeked, ended, error, remote }
    enum Action: String, Encodable { case play, pause, toggle, next, previous, stop, seek }
    let event: Kind
    let id, serial: UInt64
    let positionMs: Int64
    let durationMs, bufferedMs: Int64?
    let code: NativeAudioError?
    let action: Action?

    func send() {
        guard let data = try? JSONEncoder().encode(self) else { return }
        String(decoding: data, as: UTF8.self).withCString(notifyAudioCore)
    }
}

enum NativeAudioError: String, Encodable {
    case network, unsupported, decode, permission, other

    static func httpStatus(_ status: Int) -> Self? {
        switch status {
        case 401, 403: return .permission
        case 415: return .unsupported
        case 422: return .decode
        case 400...599: return .network
        default: return nil
        }
    }

    // Only the category may leave the decoder. The error's description,
    // underlying URLs and AVFoundation logs may contain private capabilities.
    static func classify(_ error: Error?, item: AVPlayerItem, opening: Bool = false) -> Self {
        if let status = item.errorLog()?.events.last?.errorStatusCode,
           let code = httpStatus(status) { return code }
        // A non-HLS stream may supply no HTTP status at all. Rust also
        // checks the current native route before scheduling a network retry.
        var cause = (error ?? item.error) as NSError?
        var fallback: Self = .other
        for _ in 0..<6 {
            guard let current = cause else { break }
            if current.domain == NSURLErrorDomain {
                switch current.code {
                case NSURLErrorUserAuthenticationRequired, NSURLErrorNoPermissionsToReadFile: return .permission
                case NSURLErrorCannotDecodeContentData, NSURLErrorCannotDecodeRawData: fallback = .decode
                default: return .network
                }
            } else if current.domain == AVFoundationErrorDomain {
                switch AVError.Code(rawValue: current.code) {
                case .contentIsNotAuthorized, .applicationIsNotAuthorized, .contentIsProtected,
                     .referenceForbiddenByReferencePolicy: return .permission
                case .decoderNotFound, .formatUnsupported, .fileFormatNotRecognized,
                     .operationNotSupportedForAsset, .incompatibleAsset, .noSourceTrack: fallback = .unsupported
                case .decodeFailed, .undecodableMediaData, .fileFailedToParse, .failedToParse,
                     .invalidSourceMedia: fallback = .decode
                case .failedToLoadMediaData, .serverIncorrectlyConfigured, .contentIsUnavailable,
                     .failedToLoadSampleData: fallback = .network
                default: break
                }
            } else if current.domain == NSOSStatusErrorDomain && current.code == -12873 {
                // iOS can wrap a malformed audio payload as "failed to load
                // media data" even after a successful HTTP 206 response.
                fallback = .decode
            }
            cause = current.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        // Some OS versions return an unclassified failure opening Ogg.
        // Never reinterpret an authorization/transport error or a failed seek.
        if opening, fallback == .other, let asset = item.asset as? AVURLAsset,
           asset.url.pathExtension.lowercased() == "ogg" {
            return .unsupported
        }
        return fallback
    }
}

// Only Rust issues media URLs. Do not let a filename, original service URL
// or artwork metadata open a second network path outside the same gateway.
enum NativeAudioURL {
    static func audio(_ value: String?) -> URL? {
        guard let value, value.utf8.count < 256,
              value.range(of: #"\Ahttp://127\.0\.0\.1:[1-9][0-9]{0,4}/kuma/[a-f0-9]{32}/[a-f0-9]{64}/file\.[a-zA-Z0-9]{1,10}\z"#,
                          options: .regularExpression) != nil,
              let url = URL(string: value), let port = url.port, port <= 65535 else { return nil }
        return url
    }

    static func artwork(_ value: String?, audio: URL) -> URL? {
        let base = audio.deletingLastPathComponent().deletingLastPathComponent().absoluteString
        guard let value, value.utf8.count < 256, value.hasPrefix(base) else { return nil }
        let rest = String(value.dropFirst(base.count))
        guard rest.range(of: #"\Aimage[a-f0-9]{64}/file\.[a-zA-Z0-9]{1,10}\z"#,
                         options: .regularExpression) != nil, let url = URL(string: value) else { return nil }
        return url.deletingLastPathComponent().appendingPathComponent("preview.jpg")
    }
}
