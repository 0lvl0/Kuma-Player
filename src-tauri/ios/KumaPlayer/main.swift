import AVFAudio
import Network
import UIKit
import UniformTypeIdentifiers
import WebKit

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

@_silgen_name("kuma_register_comic_picker")
private func registerComicPicker(
    _ callback: @convention(c) (UnsafeMutableRawPointer?, UInt64, UnsafePointer<CChar>) -> Void)

@_silgen_name("kuma_ios_comic_folder")
private func comicFolderResult(_ request: UInt64, _ path: UnsafePointer<CChar>?, _ cancelled: Bool)

@MainActor
private final class ComicFolderPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    // UIDocumentPicker keeps its delegate weakly. Retain only the current
    // picker request, never the host view controller or the selected URL.
    private static var active: ComicFolderPicker?
    private let request: UInt64

    private init(_ request: UInt64) { self.request = request }

    static func present(on host: UIViewController, request: UInt64, storage: URL?) {
        guard active == nil, host.viewIfLoaded?.window != nil, host.presentedViewController == nil else {
            comicFolderResult(request, nil, false)
            return
        }
        do {
            if var folder = storage {
                var values = URLResourceValues()
                values.isExcludedFromBackup = true
                try folder.setResourceValues(values)
            }
        } catch {
            comicFolderResult(request, nil, false)
            return
        }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.folder], asCopy: false)
        let delegate = ComicFolderPicker(request)
        active = delegate
        picker.delegate = delegate
        picker.presentationController?.delegate = delegate
        host.present(picker, animated: true)
    }

    private func cancel() {
        guard Self.active === self else { return }
        Self.active = nil
        comicFolderResult(request, nil, true)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { cancel() }
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { cancel() }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard Self.active === self else { return }
        guard let folder = urls.first else { return cancel() }
        Self.active = nil
        DispatchQueue.global(qos: .userInitiated).async { [request] in
            let scoped = folder.startAccessingSecurityScopedResource()
            defer { if scoped { folder.stopAccessingSecurityScopedResource() } }
            var error: NSError?
            NSFileCoordinator().coordinate(readingItemAt: folder, options: .withoutChanges, error: &error) { url in
                url.path.withCString { comicFolderResult(request, $0, false) }
            }
            if error != nil { comicFolderResult(request, nil, false) }
        }
    }
}

// The document stays at y=0 while the active catalog scrolls inside it.
// Give UIKit one eligible scroll view without replacing WebKit's delegate.
@MainActor
private final class StatusBarScrollTarget: UIScrollView, UIScrollViewDelegate {
    static func install(in webView: WKWebView) {
        guard !webView.subviews.contains(where: { $0 is StatusBarScrollTarget }) else { return }
        webView.scrollView.scrollsToTop = false
        let target = StatusBarScrollTarget(frame: CGRect(x: 0, y: 0, width: webView.bounds.width, height: 1))
        target.autoresizingMask = .flexibleWidth
        target.contentInsetAdjustmentBehavior = .never
        target.showsVerticalScrollIndicator = false
        target.accessibilityElementsHidden = true
        target.contentSize = CGSize(width: 0, height: 2)
        target.contentOffset.y = 1
        target.delegate = target
        webView.addSubview(target)
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        guard let webView = superview as? WKWebView,
              webView.window?.rootViewController?.presentedViewController == nil else { return false }
        webView.evaluateJavaScript("window.dispatchEvent(new Event('kuma:scroll-to-top'))", completionHandler: nil)
        // Stay one point off the top so the next status bar tap works too.
        return false
    }
}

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
        let view = Unmanaged<WKWebView>.fromOpaque(pointer).takeUnretainedValue()
        StatusBarScrollTarget.install(in: view)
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
registerComicPicker { pointer, request, directory in
    guard let pointer, Thread.isMainThread else {
        comicFolderResult(request, nil, false)
        return
    }
    MainActor.assumeIsolated {
        let host = Unmanaged<UIViewController>.fromOpaque(pointer).takeUnretainedValue()
        let path = String(cString: directory)
        let storage = path.isEmpty ? nil : URL(fileURLWithPath: path, isDirectory: true)
        ComicFolderPicker.present(on: host, request: request, storage: storage)
    }
}
registerAudio(nativeAudioCommand)
startApp()
