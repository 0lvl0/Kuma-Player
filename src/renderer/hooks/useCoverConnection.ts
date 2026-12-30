import { useEffect, useState, type RefObject } from "react";
import { checkGateway, isGatewayUrl } from "../tauri/mediaRecovery";

// Catalog JSON can still be cached while its media path has failed. Count
// distinct covers, not repeated attempts on one missing image.
export function useCoverConnection(root: RefObject<HTMLElement | null>, scope: string) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
    const list = root.current;
    if (!list || !window.dlsitePlayer?.recoverGateway) return;
    const misses = new Set<string>();
    const observe = (event: Event) => {
      const img = event.target;
      if (!(img instanceof HTMLImageElement) || !isGatewayUrl(img.src)) return;
      if (event.type === "load") {
        misses.clear();
        setFailed(false);
      } else if (misses.size < 3) {
        misses.add(img.src);
        if (misses.size >= 3) setFailed(true);
      }
    };
    list.addEventListener("error", observe, true);
    list.addEventListener("load", observe, true);
    return () => {
      list.removeEventListener("error", observe, true);
      list.removeEventListener("load", observe, true);
    };
  }, [root, scope]);
  return {failed, reconnect: () => void checkGateway("manual")};
}
