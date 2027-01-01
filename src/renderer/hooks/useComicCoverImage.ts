import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  coverGeneration, decodeCover, holdPendingCover, peekCover, recheckCover, retainCover, takeCover, takePendingCover,
} from "./coverPool";
import { gatewayReady, isGatewayUrl } from "../tauri/mediaRecovery";
import { coverDelays, scheduleCoverRetry } from "./useCoverRetry";
import { useCoverSlot } from "./useCoverSlot";
import { useNearComicViewport } from "./useNearComicViewport";

type Phase = "loading" | "retrying" | "failed" | "ready";
type CardStyle = { alt: string; className?: string; fit?: "cover" | "contain"; slide?: "main" | "wrap"; current?: boolean };
const successListeners = new Map<string, Set<() => void>>();

function reportSuccess(url: string): void {
  for (const listener of [...successListeners.get(url) ?? []]) listener();
}

/** A failed card can recover when another instance, such as its detail cover, succeeds. */
export function useComicCoverImage(url: string | null, immediate: boolean,
  { card = !immediate, recycle = false, prepare = false, style }: {
    card?: boolean; recycle?: boolean; prepare?: boolean; style?: CardStyle;
  } = {}) {
  const [phase, setPhase] = useState<Phase>("loading");
  const phaseRef = useRef<Phase>("loading");
  const [attempt, setAttempt] = useState(0);
  const retries = useRef(0);
  const retryDelays = coverDelays(url);
  const image = useRef<HTMLImageElement>(null);
  const slot = useRef<HTMLSpanElement>(null);
  const pooled = !!(style && window.dlsitePlayer?.isTauri && isGatewayUrl(url));
  const { alt, className, fit, slide, current } = style ?? {};
  const viewed = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(true);
  const mobileCard = Boolean(url && card && window.dlsitePlayer?.isMobile);
  const limited = mobileCard || (card && pooled);
  const release = mobileCard || recycle;
  const { container, near } = useNearComicViewport(immediate || !url || prepare, phase === "ready", release, prepare);
  const ready = phase === "ready" && near, failed = phase === "failed";
  const { permitted, foreground } = useCoverSlot(container, limited && near && phase === "loading" &&
    !(pooled && url && peekCover(url)), attempt, url);
  const shouldRequest = Boolean(url && near && permitted && (ready || phase === "loading"));

  const transition = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);
  const restart = useCallback((resetBudget = true) => {
    if (!mounted.current || phaseRef.current === "ready") return;
    generation.current += 1;
    // A gateway restart explicitly requests a fresh connection. Do not
    // let a parked copy of the stalled request take its place.
    if (phaseRef.current === "loading") image.current?.removeAttribute("src");
    if (resetBudget) retries.current = 0;
    setAttempt((current) => current + 1);
    transition("loading");
  }, [transition]);
  const fail = useCallback((element: HTMLImageElement) => {
    if (!mounted.current || image.current !== element) return;
    // A host refresh replaces src on an already displayed image.
    if (phaseRef.current === "ready" && element.dataset.artworkOrigin === url) retries.current = 0;
    else if (phaseRef.current !== "loading") return;
    generation.current += 1;
    if (retries.current < retryDelays.length) {
      retries.current += 1;
      transition("retrying");
    } else transition("failed");
  }, [transition, retryDelays, url]);
  const decode = useCallback(async (element: HTMLImageElement) => {
    if (!mounted.current || image.current !== element || phaseRef.current !== "loading") return;
    const load = ++generation.current;
    const src = element.src;
    try {
      if (typeof element.decode === "function") await decodeCover(element);
      if (mounted.current && generation.current === load && image.current === element && element.src === src) {
        transition("ready");
        if (url) reportSuccess(url);
      }
    } catch {
      if (generation.current === load && element.src === src) fail(element);
    }
  }, [fail, transition, url]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; generation.current += 1; };
  }, []);
  // Only this slot owns imperative children. The card, placeholder and retry
  // state remain React-owned, and a parked image retains no component callbacks.
  useLayoutEffect(() => {
    if (!pooled || !shouldRequest || !url || !slot.current) return;
    const epoch = coverGeneration();
    const cached = takeCover(url, slide);
    const pending = !cached && slide !== "wrap" && takePendingCover(url);
    const node = cached || pending || new Image();
    image.current = node;
    viewed.current = false;
    node.toggleAttribute("data-reused", !!cached);
    node.onload = () => void decode(node);
    node.onerror = () => fail(node);
    if (pending) {
      node.fetchPriority = "auto";
      if (node.complete) void decode(node);
    } else if (!cached) {
      node.decoding = "async";
      // The viewport observer and slot queue already limit these requests.
      // Native lazy loading could hold a slot forever on a prepared pane.
      node.loading = "eager";
      node.fetchPriority = prepare ? "low" : "auto";
      node.src = url;
    } else {
      transition("ready");
    }
    slot.current.append(node);
    const stop = cached && recheckCover(url, node, () => setAttempt(n => n + 1), slide);
    return () => {
      stop?.();
      generation.current++;
      image.current = null;
      node.onload = node.onerror = null;
      node.remove();
      if (phaseRef.current === "ready" && (node.dataset.artwork === "ready" || node.dataset.ready === "true")) {
        retainCover(url, node, epoch, slide, !slide || viewed.current);
      } else if (!slide && !prepare && foreground.current && phaseRef.current === "loading") {
        holdPendingCover(url, node, epoch);
      } else node.removeAttribute("src");
    };
  }, [pooled, shouldRequest, url, prepare, attempt, decode, fail, transition, slide, foreground]);
  useLayoutEffect(() => {
    const node = image.current;
    if (!pooled || !node) return;
    node.alt = alt ?? "";
    node.className = className ?? "";
    node.style.objectFit = fit ?? "";
    const shown = ready || node.hasAttribute("data-reused");
    delete node.dataset.artwork;
    delete node.dataset.ready;
    if (slide) {
      node.draggable = false;
      node.fetchPriority = current && slide === "main" ? "high" : "low";
      if (current && shown) viewed.current = true;
      if (shown) node.dataset.ready = "true";
    } else {
      node.removeAttribute("draggable");
      if (fit) node.dataset.ready = String(shown);
      else node.dataset.artwork = shown ? "ready" : "loading";
    }
  }, [pooled, shouldRequest, url, immediate, attempt, alt, className, fit, ready, slide, current]);
  useLayoutEffect(() => {
    const element = image.current;
    if (!element || !shouldRequest || !isGatewayUrl(url)) return;
    const removed = () => {
      generation.current++;
      transition("failed");
    };
    element.addEventListener("kuma:cover-removed", removed);
    return () => element.removeEventListener("kuma:cover-removed", removed);
  }, [url, attempt, pooled, shouldRequest, transition]);
  useEffect(() => {
    if (pooled) return;
    const element = image.current;
    // StrictMode replays cleanup on the same element; restore any source it released.
    if (element && url && (element.dataset.artworkOrigin !== url || !element.hasAttribute("src"))
      && element.getAttribute("src") !== url) element.setAttribute("src", url);
    if (element?.complete && element.naturalWidth > 0) void decode(element);
    return () => {
      generation.current += 1;
      // An already decoded slide can outlive its component while WebKit
      // finishes a transition. Drop the resource on detachment as well.
      if (element && (!element.isConnected || phaseRef.current !== "ready")) element.removeAttribute("src");
    };
  }, [decode, shouldRequest, attempt, url, pooled]);
  useEffect(() => {
    // A WebView can leave a request pending without emitting load or error.
    // Bound the time it can hold a preview slot; use the same finite retries.
    const element = image.current;
    if ((!limited && !isGatewayUrl(url)) || !shouldRequest || ready || !element) return;
    const timer = window.setTimeout(() => fail(element), 22000);
    return () => window.clearTimeout(timer);
  }, [attempt, limited, shouldRequest, ready, fail, url]);
  useEffect(() => {
    if (phase !== "retrying" || !near) return;
    return scheduleCoverRetry(container.current, retryDelays[retries.current - 1], () => restart(false));
  }, [near, phase, restart, retryDelays, container]);
  useEffect(() => {
    if (!url || !near || ready) return;
    const listeners = successListeners.get(url) ?? new Set<() => void>();
    successListeners.set(url, listeners);
    const recover = () => {
      if (phaseRef.current === "failed" || phaseRef.current === "retrying") restart();
    };
    listeners.add(recover);
    return () => {
      listeners.delete(recover);
      if (!listeners.size) successListeners.delete(url);
    };
  }, [restart, url, near, ready]);
  const previouslyNear = useRef(near);
  useEffect(() => {
    if (!near && release && phaseRef.current === "ready") {
      retries.current = 0;
      transition("loading");
    }
    if (near && !previouslyNear.current && phaseRef.current === "failed") restart();
    previouslyNear.current = near;
  }, [near, restart, release, transition]);
  useEffect(() => {
    if (!near || !isGatewayUrl(url) || ready) return;
    const recover = (event: Event) => {
      const stopped = phaseRef.current === "failed" || phaseRef.current === "retrying";
      if (stopped || (event as CustomEvent).detail.restarted) restart();
    };
    window.addEventListener(gatewayReady, recover);
    return () => window.removeEventListener(gatewayReady, recover);
  }, [near, ready, restart, url]);
  useEffect(() => {
    if (!failed || !near || isGatewayUrl(url)) return;
    const recover = () => { if (document.visibilityState !== "hidden") restart(); };
    window.addEventListener("online", recover);
    window.addEventListener("focus", recover);
    document.addEventListener("visibilitychange", recover);
    return () => {
      window.removeEventListener("online", recover);
      window.removeEventListener("focus", recover);
      document.removeEventListener("visibilitychange", recover);
    };
  }, [failed, near, restart, url]);

  return { container, near, image, attempt, ready, failed, decode, fail, shouldRequest, slot: pooled ? slot : null };
}
