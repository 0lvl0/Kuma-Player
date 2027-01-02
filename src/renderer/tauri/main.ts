import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { isIpcEventChannel, isIpcInvokeChannel } from "../../main/ipc/channels";
import type { RendererApi } from "../../shared/rendererApi";
import { gallerySwipeRouter, type GalleryPan, type GallerySwipe } from "../hooks/reelGesture";
import { trimCoverPool, imageChanged } from "../hooks/coverPool";
import { trimSubtitleCache } from "../hooks/remoteSubtitles";
import { markTransientFailure, watchGateway } from "./mediaRecovery";
import { nativeTransport, queueHistoryTransport, request, subscribe } from "./transport";

const host = (window as Window & { __KUMA_PLATFORM__?: string }).__KUMA_PLATFORM__;
const mobile = host === "ios" || host === "android" ? host : undefined;
if (mobile) document.documentElement.classList.add("mobile-app");
const platform = mobile ?? (navigator.platform.startsWith("Mac") ? "darwin"
  : navigator.platform.startsWith("Win") ? "win32" : "linux");
// Native commands can start out of order. Seed once per page load so a reload
// can still control a subtitle window retained by the desktop host.
let subtitleIntent = Date.now() * 1000;
let subtitleFrame: unknown;
let checkId = Date.now() * 1000;
let sizeCheckId = Date.now() * 1000;
// A quick rotate and close must reach the native window in that order.
let statusBarUpdate = Promise.resolve();
let touchpadUpdate = Promise.resolve();
function watchImagePan(enabled: boolean) {
  // Serialize quick reopens so the previous viewer cannot detach the new one.
  touchpadUpdate = touchpadUpdate.then(() => request<void>("window:imageTouchpad", enabled))
    .catch(() => console.warn("无法更新图片触控板手势。"));
}
function setVideoStatusBarHidden(hidden: boolean) {
  statusBarUpdate = statusBarUpdate.then(() => request<void>("window:videoStatusBarHidden", hidden))
    .catch(() => console.warn("无法更新视频状态栏。"));
}
const bridge: RendererApi = {
  openReleases: () => request("app:update", { op: "releases" }),
  appUpdates: platform === "darwin" || platform === "win32" || mobile ? {
    allowAutomaticCheck: import.meta.env.PROD,
    onResume: platform === "ios" ? listener => subscribe("kuma:resumed", listener) : undefined,
    currentVersion: () => request("app:version"),
    cancelCheck: channel => request("app:update", { op: "cancelCheck", channel, id: checkId }),
    hasBetaCode: () => request("app:update", { op: "hasCode", channel: "beta" }),
    check: (channel, code) => request("app:update", { op: "check", channel, id: ++checkId, ...(channel === "beta" && code ? { code } : {}) }),
    open: (channel, { version, build }) => request("app:update", { op: "open", channel, version, build }),
    installer: platform === "ios" ? null : {
      kind: platform === "android" ? "android" : "desktop",
      download: (channel, { version, build }) => request("app:update", { op: "download", channel, version, build }),
      cancel: channel => request("app:update", { op: "cancel", channel }),
      install: (channel, { version, build }) => request("app:update", { op: "install", channel, version, build }),
      onProgress: listener => subscribe("app:updateProgress", listener),
    },
  } : undefined,
  queueHistory: queueHistoryTransport(),
  offline: {
    matches: workIds => request("library:offline", { op: "matches", workIds }),
    repairMetadata: () => request("library:offline", { op: "repairMetadata" }),
    summary: verify => request("library:offline", { op: "summary", verify }),
    list: workId => request("library:offline", { op: "list", workId }),
    sizes: async (input, signal) => {
      if (signal.aborted) return [];
      const requestId = ++sizeCheckId;
      const cancel = () => void request("library:offline", { op: "cancelSizes", requestId }).catch(() => {});
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return await request("library:offline", { ...input, op: "sizes", requestId });
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    download: input => request("library:offline", { op: "download", ...input }),
    progress: known => request("library:offline", { op: "progress", ...known }),
    cancel: workId => request("library:offline", { op: "cancel", workId }),
    remove: (id, paths) => request("library:offline", { op: "remove", id, paths }),
  },
  routes: {
    get: source => request("routes:get", source),
    save: change => request("routes:save", change),
    check: source => request("routes:check", source),
    onChange: callback => subscribe("routes:changed", callback),
  },
  nativeAudio: mobile ? nativeTransport() : undefined,
  manageImport: mobile ? (rootId, op, workCount) => request("library:manageImport",
    op === "forget" ? { rootId, op, workCount } : { rootId, op }) : undefined,
  setWindowAppearance: mobile === "ios" ? appearance => request("window:appearance", appearance) : undefined,
  setVideoStatusBarHidden: mobile ? setVideoStatusBarHidden : undefined,
  sleepTimer: mobile ? {
    read: () => request("audio:command", { op: "sleepTimer" }),
    set: choice => request("audio:command", choice === "track" ? { op: "sleepTimer", track: true }
      : { op: "sleepTimer", minutes: choice }),
    onExpired: listener => subscribe("audio:sleepTimerExpired", listener),
    onTrackCleared: listener => subscribe("audio:sleepTrackCleared", listener),
  } : undefined,
  recoverGateway: resetRoutes => request("mediaCache:recoverGateway", { resetRoutes }),
  planPlayback: snapshot => request("playback:plan", snapshot),
  shuffleQueue: input => request("playback:shuffle", input),
  prefetchAudio: media => request("mediaCache:prefetchAudio", media),
  readWorkImage: mobile ? undefined : url => invoke<ArrayBuffer>("work_image", { url }),
  diagnostics: {
    resources: () => request("diagnostics:resources"),
    record: event => request("diagnostics:record", event),
    list: () => request("diagnostics:list"),
    clear: () => request("diagnostics:clear"),
  },
  isTauri: true, isMobile: Boolean(mobile),
  onImagePan: platform === "win32" ? listener => {
    const stop = subscribe<[GalleryPan["phase"], number]>("gallery:touchpad", data => listener(...data));
    watchImagePan(true);
    return () => { stop(); watchImagePan(false); };
  } : undefined,
  onAppearanceChange: platform === "win32" ? listener => subscribe("kuma:appearance", listener) : undefined,
  platform, supportsMediaCache: true, supportsNasDownload: true, supportsKikoeruDelete: true,
  supportsVoiceComics: true, supportsLocalComics: true,
  addCollectionWorks: (collectionId, workIds) => request("collection:addWorks", { collectionId, workIds }),
  invoke(channel, payload) {
    if (!isIpcInvokeChannel(channel)) return Promise.reject(new Error("未知的播放器操作。"));
    if (channel === "subtitleWindow:update") {
      subtitleFrame = payload;
      return request(channel, { intent: ++subtitleIntent, frame: payload });
    }
    if (channel === "subtitleWindow:show") {
      // Show is self-contained even if its preceding update arrives late.
      return request(channel, { intent: ++subtitleIntent, frame: subtitleFrame });
    }
    if (channel === "subtitleWindow:hide") {
      subtitleFrame = undefined;
      return request(channel, { intent: ++subtitleIntent });
    }
    return request(channel, payload);
  },
  on(channel, listener) {
    if (!isIpcEventChannel(channel)) throw new Error("未知的播放器事件。");
    return subscribe(channel, listener);
  },
};
window.dlsitePlayer = bridge;
function publishVisibility() {
  void request("audio:command", { op: "visible", value: !document.hidden }).catch(() => {});
}
if (mobile) {
  // The WebView can be reloaded without unmounting the previous player.
  setVideoStatusBarHidden(false);
  publishVisibility();
  document.addEventListener("visibilitychange", publishVisibility);
}
const gateway = watchGateway();
const unlistenResume = mobile ? subscribe("kuma:resumed", gateway.resume) : undefined;
const unlistenMedia = subscribe("mediaCache:transientFailure", markTransientFailure);
const unlistenImages = subscribe("mediaCache:imageChanged", imageChanged);
const unlistenSession = mobile
  ? subscribe<string>(mobile === "ios" ? "kuma:ios-playback" : "kuma:android-resource", name => {
    if (name === "memory-warning") {
      trimCoverPool();
      trimSubtitleCache();
    }
    gateway.deviceEvent(name);
  }) : undefined;
if (import.meta.hot) import.meta.hot.dispose(() => {
  document.removeEventListener("visibilitychange", publishVisibility);
  gateway.dispose();
  unlistenResume?.();
  unlistenMedia();
  unlistenImages();
  unlistenSession?.();
});
async function connectGallerySwipes() {
  if (!await request<boolean>("window:gallerySwipes")) return;
  const route = gallerySwipeRouter();
  const unlisten = await listen<GallerySwipe>("gallery:swipe", ({ payload }) => route(payload));
  if (import.meta.hot) import.meta.hot.dispose(unlisten);
  bridge.nativeGallerySwipes = true;
}
if (platform === "darwin") void connectGallerySwipes().catch(() => { /* Use DOM wheel events. */ });
if (platform === "win32") {
  document.addEventListener("mousedown", event => {
    if (event.button !== 0 || !(event.target instanceof Element)
      || !event.target.closest(".window-titlebar") || event.target.closest("button")) return;
    void request(event.detail === 2 ? "window:toggleMaximize" : "window:drag").catch(() => {});
  });
}
