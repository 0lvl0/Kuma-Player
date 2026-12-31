import { useLayoutEffect } from "react";

// A touch can leave :hover on a row long after the gesture, including in
// dialogs portalled outside the app shell. Only switch styles on input changes.
export function usePointerInput() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    let input: "mouse" | "touch" | undefined;
    const update = (event: PointerEvent) => {
      const next = event.pointerType === "mouse" ? "mouse" : "touch";
      if (next === input) return;
      // Scrolling under a parked cursor can dispatch another mouse pointerover.
      // Wait for an actual mouse move or press to restore hover after touch.
      if (input === "touch" && event.type === "pointerover") return;
      input = next;
      root.toggleAttribute("data-mouse-hover", next === "mouse");
    };
    const options = { capture: true, passive: true };
    const events = ["pointerover", "pointerdown", "pointermove"] as const;
    for (const name of events) window.addEventListener(name, update, options);
    return () => {
      for (const name of events) window.removeEventListener(name, update, options);
      root.removeAttribute("data-mouse-hover");
    };
  }, []);
}
