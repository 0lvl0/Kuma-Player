import { Question } from "@phosphor-icons/react";
import { useId, useState, type ReactNode } from "react";

export function SettingsHelp({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const [position, setPosition] = useState<"above" | "below" | null>(null);
  const show = (target: HTMLElement) => {
    const bottom = target.closest(".settings-view")?.getBoundingClientRect().bottom ?? window.innerHeight;
    setPosition(bottom - target.getBoundingClientRect().bottom < 120 ? "above" : "below");
  };
  return <span className="settings-help" onMouseEnter={event => show(event.currentTarget)} onMouseLeave={() => setPosition(null)}>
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
