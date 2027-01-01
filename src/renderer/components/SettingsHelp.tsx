import { Question } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

export function SettingsHelp({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const help = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<"above" | "below" | null>(null);
  useEffect(() => {
    if (!position) return;
    const view = help.current?.closest(".settings-view");
    if (!view) return;
    // Tab can reveal the focused button before the browser delivers its scroll event.
    const top = view.scrollTop;
    const dismiss = () => { if (view.scrollTop !== top) setPosition(null); };
    view.addEventListener("scroll", dismiss, { passive: true });
    return () => view.removeEventListener("scroll", dismiss);
  }, [position]);

  const show = (target: HTMLElement) => {
    const bottom = target.closest(".settings-view")?.getBoundingClientRect().bottom ?? window.innerHeight;
    setPosition(bottom - target.getBoundingClientRect().bottom < 120 ? "above" : "below");
  };
  // Scrolling can move the help button under a stationary mouse. Wait for real pointer movement.
  return <span ref={help} className="settings-help"
    onPointerMove={event => { if (!position && event.pointerType === "mouse") show(event.currentTarget); }}
    onPointerLeave={event => { if (event.pointerType === "mouse") setPosition(null); }}>
    <button type="button" aria-label={label} aria-describedby={id}
      onFocus={event => show(event.currentTarget)} onBlur={() => setPosition(null)} onClick={event => show(event.currentTarget)}
      onKeyDown={event => { if (event.key === "Escape") setPosition(null); }}>
      <Question aria-hidden="true" size={18} />
    </button>
    <span id={id} role="tooltip" hidden={!position} data-above={position === "above" || undefined}>
      {children}
    </span>
  </span>;
}
