import { useCallback, useLayoutEffect, useRef } from "react";
import type { LibraryWorkSummary } from "../../shared/types";

// Memoized covers need the latest action without rerendering on every playback tick.
export function useWorkAction(action?: (work: LibraryWorkSummary) => void) {
  const latest = useRef(action);
  useLayoutEffect(() => { latest.current = action; }, [action]);
  return useCallback((work: LibraryWorkSummary) => latest.current?.(work), []);
}
