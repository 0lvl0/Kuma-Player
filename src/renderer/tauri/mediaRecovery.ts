import type { PlaybackEvent } from "../../shared/playbackRuntime";

// A fresh loopback connection tests the Rust listener, independently of the
// upstream service. A grid failure must not launch one probe per image.
export type RecoveryReason = "resume" | "online" | "manual" | "failure";
export const gatewayReady = "kuma:gateway-ready";
type Result = { restarted: boolean };
type ProbeReason = RecoveryReason | "playback";
type Probe = {
  reason: ProbeReason;
  id: number;
  promise: Promise<Result | null>;
  finish: (result: Result | null) => void;
  restarted: boolean;
};
const priority = { failure: 0, playback: 1, resume: 2, online: 3, manual: 4 };
const resetsRoutes = (reason: ProbeReason) => reason !== "failure" && reason !== "playback";
let pending: Probe | undefined;
let lastProbe = -Infinity;
let probeId = 0;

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

export function checkGateway(reason: ProbeReason, scheduledId?: number) {
  const probe = window.dlsitePlayer?.recoverGateway;
  if (!probe) return Promise.resolve(null);
  const run = async (reset: boolean) => {
    // Even a failed listener can take three 800 ms steps to replace. Leave
    // room for IPC, but never hold the playback controls on a lost reply.
    let timer: number | undefined;
    try {
      return await Promise.race([probe(reset), new Promise<null>(resolve => {
        timer = window.setTimeout(() => resolve(null), 4000);
      })]);
    } catch {
      return null;
    } finally {
      window.clearTimeout(timer);
    }
  };
  if (pending) {
    if (priority[reason] <= priority[pending.reason]) return pending.promise;
    const alreadyResetting = resetsRoutes(pending.reason);
    pending.reason = reason;
    pending.id = scheduledId ?? ++probeId;
    if (alreadyResetting) return pending.promise;
  } else {
    if (reason === "failure" && performance.now() - lastProbe < 2500) return Promise.resolve(null);
    lastProbe = performance.now();
    let finish!: Probe["finish"];
    const promise = new Promise<Result | null>(resolve => { finish = resolve; });
    pending = { reason, id: scheduledId ?? ++probeId, promise, finish, restarted: false };
  }
  const request = pending;
  void run(resetsRoutes(reason)).then(response => {
    if (pending !== request) return;
    request.restarted ||= !!response?.restarted;
    // Playback mustn't wait for an older image probe. A route change
    // needs a real reset. Only the upgraded request can settle the group.
    if (!resetsRoutes(reason) && request.reason !== reason) return;
    pending = undefined;
    if (!response) {
      request.finish(null);
      record("gateway-failed");
      return;
    }
    const result = { restarted: request.restarted };
    request.finish(result);
    if (result.restarted) record("gateway-restarted");
    if (resetsRoutes(request.reason) || result.restarted) {
      const trigger = request.reason === "playback" ? "failure" : request.reason;
      window.dispatchEvent(new CustomEvent(gatewayReady, { detail: { ...result, reason: trigger, id: request.id } }));
    }
  });
  return request.promise;
}

export function watchGateway() {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: number | undefined;
  let generation = 0;
  let previous: PlaybackEvent | undefined;
  const invalidateNetwork = () => {
    if (pending?.reason === "online" || pending?.reason === "resume") {
      pending.finish(null);
      pending = undefined;
    }
  };
  const schedule = (event: "resumed" | "online" | "network-change") => {
    if (signal.aborted) return;
    const request = ++generation;
    clearTimeout(timer);
    if (event === "resumed" && document.hidden) return;
    if (event !== "resumed") invalidateNetwork();
    const reason = event === "resumed" ? "resume" : "online";
    // A play started while we debounce or wait to retry is already newer
    // than this network event. Preserve the original ordering for both.
    const id = ++probeId;
    // WebKit pageshow, native resume and visibilitychange can arrive together.
    timer = window.setTimeout(async () => {
      record(event);
      previous = event;
      if (!await checkGateway(reason, id) && request === generation && !signal.aborted && !document.hidden) {
        timer = window.setTimeout(() => void checkGateway(reason, id), 1600);
      }
    }, 120);
  };
  const resume = () => schedule("resumed");
  const offline = () => {
    generation++;
    clearTimeout(timer);
    invalidateNetwork();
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
        && isGatewayUrl(target.currentSrc || target.src)) void checkGateway(target instanceof HTMLMediaElement ? "playback" : "failure");
  }, { capture: true, signal });
  return { resume, deviceEvent, dispose() { clearTimeout(timer); controller.abort(); invalidateNetwork(); } };
}

const reconnecting = new WeakSet<HTMLMediaElement>();
export function isReconnecting(el: HTMLMediaElement) {
  return reconnecting.has(el);
}

// Give a stalled decoder one automatic reload per interruption. A 'playing'
// event alone can be followed by another immediate stall before audio advances.
export function watchStream(el: HTMLMediaElement, reload: () => boolean, failure: () => void, autoPlay = true,
  onReconnect?: (busy: boolean) => void, options: { local?: boolean; onUnsupported?: () => void } = {}) {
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
  let started = !el.paused;
  let interrupted = false;
  let retrySource = false;
  let buffering = false;
  let clockTimer: number | undefined;
  let frozen = false;
  let progressFrom: number | undefined;
  let ignoreThrough = probeId;
  let check = 0;
  let deferUntil = 0;
  const clear = () => { check++; clearTimeout(timer); timer = undefined; };
  const reset = () => {
    recovering(false);
    clear();
    window.clearTimeout(clockTimer);
    frozen = attempted = notified = false;
    deferUntil = 0;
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
      // Reading history or scrubbing can temporarily own the playhead.
      // Wait locally, without repeating IPC or leaving an endless retry.
      if (manual || !deferUntil) deferUntil = performance.now() + 12000;
      if (performance.now() >= deferUntil) return reportFailure();
      attempted = false;
      timer = window.setTimeout(() => {
        timer = undefined;
        retry();
      }, 800);
    } else {
      deferUntil = 0;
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
      const current = check;
      const result = await checkGateway("playback");
      if (current !== check || signal.aborted || !stalled() || attempted) return;
      if (result?.restarted || delay >= 10000 || el.error) retry();
      else schedule(10000);
    }, delay);
  }
  const wait = () => schedule(attempted ? 12000 : 3000);
  const networkError = () => {
    clear();
    const code = el.error?.code;
    if (code === 4 && recentFailure(el)) retrySource = true;
    if (code === 4 && !retrySource && active && !attempted && isGatewayUrl(el.currentSrc || el.src)) {
      // A dead listener also looks like "unsupported". Wait for the local
      // probe AND allow a matching late HTTP failure to reclassify the error.
      recovering(true);
      const current = check;
      const result = checkGateway("playback");
      timer = window.setTimeout(async () => {
        timer = undefined;
        const health = await result;
        if (current !== check || signal.aborted || !active || el.error?.code !== 4 || retrySource) return;
        if (health?.restarted) {
          retrySource = true;
          retry();
        } else if (!health) reportFailure();
        else {
          recovering(false);
          record("source-error");
          options.onUnsupported?.();
        }
      }, 400);
      return;
    }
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
  const suspend = () => { active = started = interrupted = buffering = false; reset(); };
  el.addEventListener("kuma:user-pause", suspend, { signal });
  window.addEventListener("kuma:audio-session", event => {
    const name = (event as CustomEvent<string>).detail;
    if (name === "interrupted") {
      // A network error may have forced a pause. Keep the intent of an
      // established stream, but never promote pending autoplay to a resume.
      const resume = interrupted || (active && !el.ended && (!el.paused || (started && isReconnecting(el))));
      suspend();
      interrupted = resume;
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
  el.addEventListener("play", () => {
    if (el.paused) return;
    ignoreThrough = probeId;
    interrupted = false;
    active = true;
    wait();
  }, { signal });
  el.addEventListener("playing", () => {
    if (el.paused) return;
    active = started = true;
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
    if (!el.error && el.paused) { active = started = false; reset(); }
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
    const {restarted, reason, id} = (event as CustomEvent<Result & { reason: RecoveryReason; id: number }>).detail;
    // A notification from before a new track, play or retry isn't permission
    // to reload it. A fresh failure on this element checks the result itself.
    if (id <= ignoreThrough || (reason === "failure" && attempted)) return;
    // Downloads also use the loopback listener. A route change alone
    // cannot improve local loading, but an actual listener restart can.
    if (options.local && reason === "online" && !restarted) return;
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
      if (reason === "manual") deferUntil = 0;
    }
    if (restarted || frozen || el.error || reason === "manual" || reason === "online") retry();
    else schedule(1200);
  }, { signal });
  el.addEventListener("kuma:retry-stream", event => {
    if (!el.error && !notified) return;
    event.preventDefault();
    ignoreThrough = probeId;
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
