import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { channels } from "../main/ipc/channels";
import type { SubtitleFontScale } from "../shared/types";

interface SubtitleOverlayState {
  fontScale: SubtitleFontScale;
  text: string;
  session?: number;
}

function parseFontScale(value: unknown): SubtitleFontScale {
  return value === "small" || value === "medium" || value === "large" ? value : "medium";
}

function screenWidth() {
  const width = window.screen?.availWidth;
  return Number.isFinite(width) && width > 0 ? width : 964;
}

const retryDelays = [120, 400, 1000, 2500];

export default function SubtitleOverlay() {
  const [state, setState] = useState<SubtitleOverlayState>({
    fontScale: "medium",
    text: "",
  });
  const overlayRef = useRef<HTMLElement>(null);
  const lastLayout = useRef<string | null>(null);
  const [availableScreenWidth, setAvailableScreenWidth] = useState(screenWidth);
  const { fontScale, text, session } = state;
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
  const maximumLineWidth = Math.max(80, Math.min(860, availableScreenWidth - 104));

  useEffect(() => {
    const handleUpdate = (payload: unknown) => {
      if (!payload || typeof payload !== "object" || !("text" in payload)) return;
      const style = "style" in payload && payload.style && typeof payload.style === "object" ? payload.style : {};
      setState({
        fontScale: parseFontScale("fontScale" in style ? style.fontScale : undefined),
        text: String(payload.text ?? ""),
        session: "session" in payload && typeof payload.session === "number" ? payload.session : undefined,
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
      lastLayout.current = null;
      return;
    }

    let disposed = false;
    let measuring = false;
    let changed = false;
    let attempts = 0;
    let timer: number | undefined;
    const fitWindowToContent = async () => {
      if (disposed || timer !== undefined) return;
      if (measuring) {
        changed = true;
        return;
      }
      const width = screenWidth();
      if (width !== availableScreenWidth) {
        setAvailableScreenWidth(width);
        return;
      }
      const bounds = overlay.getBoundingClientRect();
      const nextSize = {
        height: Math.ceil(bounds.height),
        width: Math.ceil(bounds.width),
        ...(session !== undefined && { session }),
      };
      if (nextSize.height <= 0 || nextSize.width <= 0) return;
      const key = [session, nextSize.width, nextSize.height, width, window.screen?.availHeight, window.devicePixelRatio].join(":");
      if (lastLayout.current === key || !window.subtitleOverlayHost) return;
      // A new size may already have reached the window before its reply.
      // Returning to the previous line must still restore its original size.
      lastLayout.current = null;
      measuring = true;
      try {
        // During monitor changes the host may briefly have no work area.
        // Only an acknowledged fit can suppress a same-sized line later.
        await window.subtitleOverlayHost.reportLayout(nextSize);
        if (!disposed) lastLayout.current = key;
        attempts = 0;
      } catch {
        if (disposed) return;
        if (attempts < retryDelays.length) {
          timer = window.setTimeout(() => {
            timer = undefined;
            void fitWindowToContent();
          }, retryDelays[attempts++]);
        }
      } finally {
        measuring = false;
        if (changed) {
          changed = false;
          void fitWindowToContent();
        }
      }
    };

    const recheck = () => {
      clearTimeout(timer);
      timer = undefined;
      void fitWindowToContent();
    };
    void fitWindowToContent();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(fitWindowToContent);
    observer?.observe(overlay);
    void document.fonts?.ready.then(fitWindowToContent);
    window.addEventListener("resize", recheck);
    window.addEventListener("pageshow", recheck);
    document.addEventListener("visibilitychange", recheck);
    return () => {
      disposed = true;
      clearTimeout(timer);
      observer?.disconnect();
      window.removeEventListener("resize", recheck);
      window.removeEventListener("pageshow", recheck);
      document.removeEventListener("visibilitychange", recheck);
    };
  }, [state, availableScreenWidth]);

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
