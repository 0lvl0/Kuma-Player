import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { channels } from "../main/ipc/channels";
import type { SubtitleFontScale } from "../shared/types";

interface SubtitleOverlayState {
  fontScale: SubtitleFontScale;
  text: string;
}

function parseFontScale(value: unknown): SubtitleFontScale {
  return value === "small" || value === "medium" || value === "large" ? value : "medium";
}

export default function SubtitleOverlay() {
  const [state, setState] = useState<SubtitleOverlayState>({
    fontScale: "medium",
    text: "",
  });
  const overlayRef = useRef<HTMLElement>(null);
  const lastMeasuredSizeRef = useRef<{ height: number; width: number } | null>(null);
  const { fontScale, text } = state;
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const availableScreenWidth = Number.isFinite(window.screen?.availWidth) && window.screen.availWidth > 0
    ? window.screen.availWidth
    : 964;
  const maximumLineWidth = Math.max(80, Math.min(860, availableScreenWidth - 104));

  useEffect(() => {
    const handleUpdate = (payload: unknown) => {
      if (!payload || typeof payload !== "object" || !("text" in payload)) return;
      const style = "style" in payload && payload.style && typeof payload.style === "object" ? payload.style : {};
      setState({
        fontScale: parseFontScale("fontScale" in style ? style.fontScale : undefined),
        text: String(payload.text ?? ""),
      });
    };

    if (window.subtitleOverlayHost?.onUpdate) {
      return window.subtitleOverlayHost.onUpdate(handleUpdate);
    }
    if (!window.dlsitePlayer) return;
    return window.dlsitePlayer.on(channels.subtitleOverlayUpdate, handleUpdate);
  }, []);

  useLayoutEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) {
      lastMeasuredSizeRef.current = null;
      return;
    }

    const fitWindowToContent = () => {
      const bounds = overlay.getBoundingClientRect();
      const nextSize = {
        height: Math.ceil(bounds.height),
        width: Math.ceil(bounds.width),
      };
      if (nextSize.height <= 0 || nextSize.width <= 0) return;
      if (
        lastMeasuredSizeRef.current?.height === nextSize.height
        && lastMeasuredSizeRef.current.width === nextSize.width
      ) {
        return;
      }

      lastMeasuredSizeRef.current = nextSize;
      window.subtitleOverlayHost?.reportLayout(nextSize);
    };

    fitWindowToContent();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fitWindowToContent);
    observer?.observe(overlay);
    void document.fonts?.ready.then(fitWindowToContent);
    return () => observer?.disconnect();
  }, [fontScale, text]);

  if (lines.length === 0) return null;

  return (
    <main
      className="subtitle-overlay"
      aria-label="字幕浮窗"
      data-font-scale={fontScale}
      ref={overlayRef}
      style={{ "--subtitle-line-max-width": `${maximumLineWidth}px` } as CSSProperties}
    >
      {lines.map((line, index) => (
        <p className={`subtitle-line ${index === 0 ? "primary" : "secondary"}`} key={`${index}:${line}`}>
          {line}
        </p>
      ))}
    </main>
  );
}
