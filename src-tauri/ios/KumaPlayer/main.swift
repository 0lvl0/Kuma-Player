import AVFAudio
import Network
import UIKit

// Tauri owns the application delegate, web view and Rust runtime.
@_silgen_name("start_app")
private func startApp()

@_silgen_name("kuma_ios_event")
private func notifyCore(_ event: Int32)

@_silgen_name("kuma_register_native_audio")
private func registerAudio(_ callback: @convention(c) (UnsafePointer<CChar>) -> Void)

@_silgen_name("kuma_register_appearance")
private func registerAppearance(_ callback: @convention(c) (UnsafeMutableRawPointer?, Int32) -> Void)

@_silgen_name("kuma_register_video_status_bar")
private func registerVideoStatusBar(_ callback: @convention(c) (UnsafeMutableRawPointer?, Bool) -> Void)

private enum AppEvent: Int32 {
    case interrupted = 1, resumeAllowed, resumeDenied, headphonesRemoved, audioReset, memoryWarning
    case offline = 10, unmetered, metered

    func send() { notifyCore(rawValue) }
}

private let session = AVAudioSession.sharedInstance()
private let center = NotificationCenter.default
private let network = NWPathMonitor()

// Observe for the lifetime of the host. Do not take audio focus until playback.
try? session.setCategory(.playback, mode: .default)
center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { note in
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    switch type {
    case .began:
        NativeAudio.shared.interrupt()
        AppEvent.interrupted.send()
    case .ended:
        let raw = note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
        let options = AVAudioSession.InterruptionOptions(rawValue: raw)
        NativeAudio.shared.endInterruption(allowed: options.contains(.shouldResume))
        (options.contains(.shouldResume) ? AppEvent.resumeAllowed : .resumeDenied).send()
    @unknown default:
        break
    }
}
center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { note in
    if let reason = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
       reason == AVAudioSession.RouteChangeReason.oldDeviceUnavailable.rawValue {
        NativeAudio.shared.pause()
        AppEvent.headphonesRemoved.send()
    }
}
center.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: .main) { _ in
    try? session.setCategory(.playback, mode: .default)
    NativeAudio.shared.resetSession()
    AppEvent.audioReset.send()
}
center.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: .main) { _ in
    NativeAudio.shared.memoryWarning()
    AppEvent.memoryWarning.send()
}
for name in [UIApplication.didEnterBackgroundNotification, UIApplication.didBecomeActiveNotification] {
    center.addObserver(forName: name, object: nil, queue: .main) { _ in
        NativeAudio.shared.updateCadence(refreshPosition: name == UIApplication.didBecomeActiveNotification)
    }
}

network.pathUpdateHandler = { path in
    if path.status != .satisfied {
        AppEvent.offline.send()
    } else if path.isConstrained || path.isExpensive || path.usesInterfaceType(.cellular) {
        AppEvent.metered.send()
    } else {
        AppEvent.unmetered.send()
    }
}
network.start(queue: .main)
registerAppearance { pointer, style in
    // Tauri lends us the WKWebView for this main-thread callback only.
    guard let pointer, Thread.isMainThread else { return }
    MainActor.assumeIsolated {
        let view = Unmanaged<UIView>.fromOpaque(pointer).takeUnretainedValue()
        guard let window = view.window else { return }
        let appearance: UIUserInterfaceStyle = style == 2 ? .dark : style == 1 ? .light : .unspecified
        guard window.overrideUserInterfaceStyle != appearance else { return }
        window.overrideUserInterfaceStyle = appearance
        window.rootViewController?.setNeedsStatusBarAppearanceUpdate()
    }
}
registerVideoStatusBar { pointer, hidden in
    guard let pointer, Thread.isMainThread else { return }
    MainActor.assumeIsolated {
        let controller = Unmanaged<UIViewController>.fromOpaque(pointer).takeUnretainedValue()
        // Tao's controller adds this setter and requests a UIKit appearance update.
        guard controller.responds(to: NSSelectorFromString("setPrefersStatusBarHidden:")) else { return }
        controller.setValue(hidden, forKey: "prefersStatusBarHidden")
    }
}
registerAudio(nativeAudioCommand)
startApp()
