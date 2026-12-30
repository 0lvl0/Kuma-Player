import { useEffect, useEffectEvent, useRef, type RefObject } from "react";
import { gatewayReady, isGatewayUrl } from "../tauri/mediaRecovery";
import { watchPageVisibility } from "./watchPageVisibility";

const quick = [700, 1800];
const extended = [...quick, 5000, 15000, 30000];

// Long retries are for the app's image gateway, not arbitrary URLs or file paths.
export function coverDelays(url: string | null) {
  return isGatewayUrl(url) ? extended : quick;
}

// One timer per failed image, never a polling loop. A parked page doesn't
// consume attempts or reserve a download slot while another page is on top.
export function scheduleCoverRetry(root: Element | null, delay: number, retry: () => void) {
  let timer: number | undefined;
  const update = () => {
    window.clearTimeout(timer);
    if (document.hidden || visibility.hidden()) return;
    timer = window.setTimeout(retry, delay);
  };
  const visibility = watchPageVisibility(root, update);
  const desktop = !window.dlsitePlayer?.isMobile;
  if (desktop) document.addEventListener("visibilitychange", update);
  update();
  return () => {
    window.clearTimeout(timer);
    if (desktop) document.removeEventListener("visibilitychange", update);
    visibility.dispose();
  };
}

// The reel keeps the fallback in place so swipe/zoom stay usable during backoff.
export function useReelCoverRetry(root: RefObject<Element | null>, url: string | null,
  failed: boolean, retry: () => void) {
  const attempts = useRef(0);
  const run = useEffectEvent(retry);
  useEffect(() => {
    const reset = () => { attempts.current = 0; };
    reset();
    if (!isGatewayUrl(url)) return;
    window.addEventListener(gatewayReady, reset);
    return () => window.removeEventListener(gatewayReady, reset);
  }, [url]);
  useEffect(() => {
    if (!failed || !isGatewayUrl(url)) return;
    const delay = extended[attempts.current];
    if (delay === undefined) return;
    return scheduleCoverRetry(root.current, delay, () => {
      attempts.current++;
      run();
    });
  }, [root, url, failed]);
}
