import { ExclamationMark } from "@phosphor-icons/react";
import { useEffect, useId, useState, type MouseEvent, type ReactNode } from "react";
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

  const interaction = {
    onMouseEnter: () => { setHover(true); setHidden(false); },
    onMouseLeave: () => setHover(false),
    onFocus: () => { setFocus(true); setHidden(false); },
    onBlur: (event: React.FocusEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
    },
  };
  const compact = compactable && stage === "compact";
  const message = <>
    {!compact && icon}
    <span id={detailId} role={compact ? "tooltip" : undefined}>{text}</span>
  </>;
  // The message is a native button. Include the surrounding padding without
  // treating a click on the independent retry action as acknowledgement.
  const dismissPadding = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onDismiss?.();
  };
  const body = <>
    {onDismiss ? (
      <button type="button" className="notice-message" aria-description="确认并关闭提示" onClick={onDismiss}>
        {message}
      </button>
    ) : message}
    {retry}
  </>;
  if (!compact) {
    return <div className={className} role={role} data-fading={stage === "fading" || undefined}
      data-dismissible={!!onDismiss || undefined} onClick={dismissPadding}
      {...(compactable ? interaction : {})}>{body}</div>;
  }

  const expanded = reading && !hidden;
  return <div className="notice-reminder" {...interaction} onKeyDown={event => {
    if (event.key === "Escape" && expanded) {
      event.stopPropagation();
      setHidden(true);
    }
  }}>
    <button type="button" className="notice-confirm" aria-label="确认并关闭提示"
      aria-describedby={detailId} onClick={onDismiss}>
      <ExclamationMark aria-hidden="true" weight="bold" size={19} />
    </button>
    <div className="notice-detail" hidden={!expanded} onClick={dismissPadding}>
      {body}
    </div>
  </div>;
}
