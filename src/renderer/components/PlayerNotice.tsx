import { ExclamationMark, X } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";
import "./player-notice.css";

interface NoticeProps {
  text: string;
  className: string;
  icon?: ReactNode;
  role: "status" | "alert";
  onDismiss?: () => void;
  retry?: ReactNode;
  compactAfterDelay?: boolean;
}

// Key by message in the parent so playback clock renders never restart the timer.
export function PlayerNotice({ text, className, icon, role, onDismiss, retry, compactAfterDelay = true }: NoticeProps) {
  const [stage, setStage] = useState<"open" | "fading" | "compact">("open");
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [hidden, setHidden] = useState(false);
  const [pinned, setPinned] = useState(false);
  const reminder = useRef<HTMLDivElement>(null);
  const touch = useRef(false);
  const detailId = useId();
  const compactable = compactAfterDelay && window.dlsitePlayer?.isTauri === true && Boolean(onDismiss);
  const reading = hover || focus;

  useEffect(() => {
    if (!compactable || stage === "compact") return;
    if (reading) {
      setStage("open");
      return;
    }
    const timer = window.setTimeout(() => {
      setStage(stage === "open" ? "fading" : "compact");
    }, stage === "open" ? 4000 : 240);
    return () => window.clearTimeout(timer);
  }, [compactable, stage, reading]);

  const collapse = () => { setPinned(false); setHidden(true); };
  useEffect(() => {
    if (!pinned) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !reminder.current?.contains(event.target)) collapse();
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside);
    };
  }, [pinned]);

  const interaction = {
    onMouseEnter: () => { setHover(true); setHidden(false); },
    onMouseLeave: () => setHover(false),
    onFocus: () => { setFocus(true); setHidden(false); },
    onBlur: (event: React.FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
    },
  };
  const compact = compactable && stage === "compact";
  const touchControls = compact && (pinned || !!window.dlsitePlayer?.isMobile);
  const message = <>
    {!compact && icon}
    <span id={detailId} role={compact ? "tooltip" : undefined}>{text}</span>
  </>;
  // Keep the original banner and mouse acknowledgement, but allow touching
  // and scrolling the expanded message without dismissing it.
  const dismissPadding = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onDismiss?.();
  };
  const body = <>
    {touchControls ? <div className="notice-message">{message}</div> : onDismiss ? (
      <button type="button" className="notice-message" aria-description="确认并关闭提示" onClick={onDismiss}>
        {message}
      </button>
    ) : message}
    {retry}
    {touchControls && <button type="button" className="notice-close" aria-label="确认并关闭提示" onClick={onDismiss}>
      <X aria-hidden="true" size={18} weight="bold" />
    </button>}
  </>;
  if (!compact) {
    return <div className={className} role={role} data-fading={stage === "fading" || undefined}
      data-dismissible={!!onDismiss || undefined} onClick={dismissPadding}
      {...(compactable ? interaction : {})}>{body}</div>;
  }

  const expanded = pinned || (reading && !hidden);
  return <div ref={reminder} className="notice-reminder" {...interaction} onKeyDown={event => {
    if (event.key === "Escape" && expanded) {
      event.stopPropagation();
      event.currentTarget.querySelector<HTMLButtonElement>(".notice-confirm")?.focus({ preventScroll: true });
      collapse();
    }
  }}>
    <button type="button" className="notice-confirm"
      aria-label={touchControls ? pinned ? "收起提示" : "查看提示" : "确认并关闭提示"}
      aria-expanded={touchControls ? expanded : undefined} aria-describedby={detailId}
      onPointerDown={event => { touch.current = event.pointerType === "touch" || event.pointerType === "pen"; }}
      onPointerCancel={() => { touch.current = false; }}
      onClick={() => {
        // A touchscreen can synthesize hover and focus before click. Only an
        // explicit tap pins the message, regardless of those earlier events.
        const read = touchControls || touch.current;
        touch.current = false;
        if (!read) onDismiss?.();
        else if (pinned) collapse();
        else { setPinned(true); setHidden(false); }
      }}>
      <ExclamationMark aria-hidden="true" weight="bold" size={19} />
    </button>
    <div className="notice-detail" data-touch={touchControls || undefined} hidden={!expanded}
      onClick={touchControls ? undefined : dismissPadding}>
      {body}
    </div>
  </div>;
}
