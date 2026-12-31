import type { PlaybackEvent } from "../../shared/playbackRuntime";

// A fresh loopback connection tests the Rust listener, independently of the
// upstream service. A grid failure must not launch one probe per image.
export type RecoveryReason = "resume" | "online" | "manual" | "failure";
export const gatewayReady = "kuma:gateway-ready";
type Result = { restarted: boolean };
let pending: Promise<Result | null> | undefined;
let lastProbe = -Infinity;
let trigger: RecoveryReason = "failure";

function record(event: PlaybackEvent) {
  void window.dlsitePlayer?.diagnostics?.record(event).catch(() => {});
}

// WebKit may report HTTP 503 during its first byte-range probe as an
// unsupported source (code 4). Only reclassify a matching gateway resource.
const transient = new Map<string, number>();
export function markTransientFailure(id: string) {
  if (!/^[a-f0-9]{1,128}$/i.test(id)) return;
  transient.delete(id);
  if (transient.size >= 4) transient.delete(transient.keys().next().value!);
  transient.set(id, performance.now());
  window.dispatchEvent(new Event("kuma:transient-failure"));
}
function mediaId(el: HTMLMediaElement) {
  // WebView links may carry a private suffix. Only the digest goes through
  // the failure channel, including when a block after the first one fails.
  return (el.currentSrc || el.src).match(/\/kuma\/[a-f0-9]{32}\/([a-f0-9]+)(?:\.[a-z0-9_-]{38,45000})?\//i)?.[1];
}
export function recentFailure(el: HTMLMediaElement) {
  return performance.now() - (transient.get(mediaId(el) ?? "") ?? -Infinity) < 20000;
}

export function isGatewayUrl(src: string | null) {
  return !!window.dlsitePlayer?.recoverGateway && !!src &&
    /^http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f\d]{32}\//i.test(src);
}

export function checkGateway(reason: RecoveryReason) {
  const probe = window.dlsitePlayer?.recoverGateway;
  if (!probe) return Promise.resolve(null);
  if (reason !== "failure" && trigger !== "manual") trigger = reason;
  if (pending) return pending;
  if (reason === "failure" && performance.now() - lastProbe < 2500) return Promise.resolve(null);
  lastProbe = performance.now();
  pending = probe(reason !== "failure").then(result => {
    if (result?.restarted) record("gateway-restarted");
    if (result && (trigger !== "failure" || result.restarted)) {
      window.dispatchEvent(new CustomEvent(gatewayReady, { detail: { ...result, reason: trigger } }));
    }
    return result;
  }).catch(() => { record("gateway-failed"); return null; }).finally(() => { pending = undefined; trigger = "failure"; });
  return pending;
}

export function watchGateway() {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let generation = 0;
  let previous: PlaybackEvent | undefined;
  const schedule = (event: "resumed" | "online" | "network-change") => {
    if (signal.aborted) return;
    const request = ++generation;
    clearTimeout(timer);
    if (event === "resumed" && document.hidden) return;
    const reason = event === "resumed" ? "resume" : "online";
    // WebKit pageshow, native resume and visibilitychange can arrive together.
    timer = window.setTimeout(async () => {
      record(event);
      previous = event;
      if (!await checkGateway(reason) && request === generation && !signal.aborted && !document.hidden) {
        timer = window.setTimeout(() => void checkGateway(reason), 1600);
      }
    }, 120);
  };
  const resume = () => schedule("resumed");
  const offline = () => {
    generation++;
    clearTimeout(timer);
    if (previous !== "offline") record("offline");
    previous = "offline";
    window.dispatchEvent(new Event("kuma:limit-prefetch"));
  };
  const deviceEvent = (name: string) => {
    if (signal.aborted) return;
    if (name === "offline") return offline();
    if (name === "metered" || name === "memory-warning") window.dispatchEvent(new Event("kuma:limit-prefetch"));
    if (name === "metered" || name === "unmetered") {
      schedule(previous === "offline" ? "online" : "network-change");
      return;
    }
    if (name === "resume-allowed" || name === "resume-denied") record("interruption-ended");
    else if (name === "headphones-removed" || name === "interrupted" || name === "audio-reset" || name === "memory-warning") record(name);
    window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: name }));
  };
  document.addEventListener("visibilitychange", resume, { signal });
  window.addEventListener("pageshow", event => { if (event.persisted) resume(); }, { signal });
  window.addEventListener("offline", offline, { signal });
  window.addEventListener("online", () => schedule("online"), { signal });
  const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
  connection?.addEventListener("change", () => {
    if (navigator.onLine) schedule("network-change");
  }, { signal });
  document.addEventListener("error", event => {
    const target = event.target;
    if ((target instanceof HTMLImageElement || target instanceof HTMLMediaElement)
        && isGatewayUrl(target.currentSrc || target.src)) void checkGateway("failure");
  }, { capture: true, signal });
  return { resume, deviceEvent, dispose() { clearTimeout(timer); controller.abort(); } };
}

const reconnecting = new WeakSet<HTMLMediaElement>();
export function isReconnecting(el: HTMLMediaElement) {
  return reconnecting.has(el);
}

// Give a stalled decoder one automatic reload per interruption. A 'playing'
// event alone can be followed by another immediate stall before audio advances.
export function watchStream(el: HTMLMediaElement, reload: () => boolean, failure: () => void, autoPlay = true,
  onReconnect?: (busy: boolean) => void) {
  const recovering = (busy: boolean) => {
    if (busy === reconnecting.has(el)) return;
    if (busy) reconnecting.add(el);
    else reconnecting.delete(el);
    onReconnect?.(busy);
  };
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let attempted = false;
  let notified = false;
  let active = autoPlay || !el.paused;
  let interrupted = false;
  let retrySource = false;
  let buffering = false;
  let clockTimer: number | undefined;
  let frozen = false;
  let progressFrom: number | undefined;
  const clear = () => { clearTimeout(timer); timer = undefined; };
  const reset = () => {
    recovering(false);
    clear();
    window.clearTimeout(clockTimer);
    frozen = attempted = notified = false;
    progressFrom = undefined;
  };
  const stalled = () => active && !el.ended &&
    (el.error ? el.error.code === 2 || (el.error.code === 4 && retrySource) : !el.paused && (frozen || el.readyState < 3));
  const reportFailure = () => {
    if (notified) return;
    notified = true;
    recovering(false);
    record("retry-failed");
    failure();
  };
  const retry = (manual = false) => {
    if (signal.aborted || (!manual && (!stalled() || attempted))) return;
    window.clearTimeout(clockTimer);
    clear();
    attempted = true;
    notified = false;
    progressFrom = undefined;
    if (!reload()) {
      attempted = false;
      schedule(800);
    } else {
      frozen = false;
      record("retry");
      schedule(12000);
    }
  };
  // WebKit can send playing and HAVE_ENOUGH_DATA after a failed Range,
  // while its clock never starts. Check at risky transitions, without a
  // recurring timer during healthy playback. A seek isn't clock progress.
  const checkClock = () => {
    if (!active || el.paused || el.ended || el.error) return;
    window.clearTimeout(clockTimer);
    const before = el.currentTime;
    progressFrom = before;
    clockTimer = window.setTimeout(() => {
      if (signal.aborted || !active || el.error || el.ended || el.paused || el.seeking ||
          el.playbackRate <= 0 || el.currentTime !== before || el.readyState < 3 ||
          (document.hidden && !recentFailure(el))) return;
      frozen = true;
      if (attempted) return reportFailure();
      record("stalled");
      retry();
    }, recentFailure(el) ? 3500 : 6000);
  };
  function schedule(delay: number) {
    if (!active || timer !== undefined || signal.aborted) return;
    timer = window.setTimeout(async () => {
      timer = undefined;
      if (!stalled()) return;
      if (attempted) return reportFailure();
      if (!el.error && delay === 3000) {
        buffering = true;
        record("stalled");
      }
      const result = await checkGateway("failure");
      if (signal.aborted || !stalled() || attempted) return;
      if (result?.restarted || delay >= 10000 || el.error) retry();
      else schedule(10000);
    }, delay);
  }
  const wait = () => schedule(attempted ? 12000 : 3000);
  const networkError = () => {
    clear();
    const code = el.error?.code;
    if (code === 4 && recentFailure(el)) retrySource = true;
    if (code === 2 || (code === 4 && retrySource)) {
      if (active && !notified) recovering(true);
      record("network-error");
      schedule(1500);
    } else {
      recovering(false);
      if (code === 3) record("decode-error");
      else if (code === 4) record("source-error");
    }
  };
  window.addEventListener("kuma:transient-failure", () => {
    if (!recentFailure(el)) return;
    if (el.error?.code === 4 && !retrySource) networkError();
    else if (!el.error) checkClock();
  }, { signal });
  const suspend = () => { active = interrupted = buffering = false; reset(); };
  el.addEventListener("kuma:user-pause", suspend, { signal });
  window.addEventListener("kuma:audio-session", event => {
    const name = (event as CustomEvent<string>).detail;
    if (name === "interrupted") {
      interrupted ||= active && !el.paused && !el.ended;
      active = false;
      clear();
      if (!el.paused) el.pause();
    } else if (name === "resume-allowed" || name === "resume-denied") {
      const playAgain = interrupted && name === "resume-allowed";
      interrupted = false;
      if (playAgain && el.paused && !el.ended && !retryFailedStream(el)) {
        void Promise.resolve(el.play()).catch(() => {});
      }
    } else if (name === "headphones-removed" || name === "audio-reset") {
      suspend();
      if (!el.paused) el.pause();
    }
  }, { signal });
  el.addEventListener("play", () => { interrupted = false; active = true; wait(); }, { signal });
  el.addEventListener("playing", () => {
    active = true;
    recovering(false);
    clear();
    checkClock();
  }, { signal });
  el.addEventListener("seeked", checkClock, { signal });
  el.addEventListener("timeupdate", () => {
    if (progressFrom === undefined || el.seeking) return;
    let elapsed = el.currentTime - progressFrom;
    if (el.loop && elapsed < 0 && Number.isFinite(el.duration)) elapsed += el.duration;
    if (elapsed > .5) {
      if (attempted || buffering) record("recovered");
      if (notified) el.dispatchEvent(new Event("kuma:stream-advanced"));
      buffering = false;
      transient.delete(mediaId(el) ?? "");
      retrySource = false;
      reset();
    }
  }, { signal });
  el.addEventListener("pause", () => {
    // load() can enqueue a pause just before play(), and a network error can
    // force the element to pause. Respect an actual pause from the listener.
    if (!el.error && el.paused) { active = false; reset(); }
  }, { signal });
  el.addEventListener("ended", suspend, { signal });
  el.addEventListener("waiting", wait, { signal });
  el.addEventListener("stalled", wait, { signal });
  el.addEventListener("canplay", () => {
    if (el.paused || el.readyState < 3) return;
    clear();
    // WebKit can reach HAVE_FUTURE_DATA without a subsequent playing event.
    checkClock();
  }, { signal });
  // Mark retryable errors before the UI's ordinary error listener runs.
  el.addEventListener("error", networkError, { signal, capture: true });
  window.addEventListener(gatewayReady, event => {
    const {restarted, reason} = (event as CustomEvent<Result & { reason: RecoveryReason }>).detail;
    // A dead listener could not send a resource-specific HTTP error.
    if (restarted && el.error?.code === 4) retrySource = true;
    if (!stalled()) {
      if (reason !== "failure" && !attempted) checkClock();
      return;
    }
    // Re-open the retry budget without forgetting a frozen clock.
    if (reason !== "failure" || restarted) {
      clear();
      attempted = notified = false;
    }
    if (restarted || frozen || el.error || reason === "manual" || reason === "online") retry();
    else schedule(1200);
  }, { signal });
  el.addEventListener("kuma:retry-stream", event => {
    if (!el.error && !notified) return;
    event.preventDefault();
    active = true;
    if (el.error?.code === 2 || retrySource) recovering(true);
    retry(true);
  }, { signal });
  if (el.error) networkError();
  else if (stalled()) wait();
  return () => { reset(); controller.abort(); };
}

export function interruptsPlayback(event: Event) {
  const name = (event as CustomEvent<string>).detail;
  return name === "headphones-removed" || name === "interrupted" || name === "audio-reset";
}

export function pauseStream(element?: HTMLMediaElement | null) {
  element?.dispatchEvent(new Event("kuma:user-pause"));
  element?.pause();
}

export function retryFailedStream(element: HTMLMediaElement) {
  return !element.dispatchEvent(new Event("kuma:retry-stream", { cancelable: true }));
}
