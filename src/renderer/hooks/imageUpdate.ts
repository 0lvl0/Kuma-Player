// A process-local gateway URL can be either an indexed cover (32 hex
// characters before the key) or an attachment with a sealed suffix. Only
// match against the complete account-scoped key, never derive a fetch URL.
export function imageKey(url: string) {
  return /^http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/image(?:[a-f0-9]{32})?([a-f0-9]{64})(?:\.[a-z0-9_-]{38,45000})?\/(?:file\.[a-z0-9]+|preview\.jpg)(?:\?rev=\d+)?$/i.exec(url)?.[1];
}

// Setting a replacement source leaves the previous decoded frame in place
// until the new frame is available. Do not touch sizing or swipe transforms.
export function replaceImage(node: HTMLImageElement, value: string) {
  const reveal = () => {
    off();
    if (node.getAttribute("src") !== value || !node.isConnected || node.hidden ||
      node.getAttribute("aria-hidden") === "true" || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    node.animate?.([{ opacity: .82 }, { opacity: 1 }], { duration: 190, easing: "ease-out" });
  };
  const off = () => {
    node.removeEventListener("load", reveal);
    node.removeEventListener("error", off);
  };
  node.addEventListener("load", reveal);
  node.addEventListener("error", off);
  node.src = value;
}
