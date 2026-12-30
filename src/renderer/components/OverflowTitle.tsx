import { useEffect, useRef, useState } from "react";
import { Crosshair } from "@phosphor-icons/react";
import "./playing-title.css";

export function PlayingTitle({ text, video, locate }: { text: string; video?: boolean; locate?: () => void }) {
  const heading = video ? <h1 title={text} dir="auto">{text}</h1> : <OverflowTitle text={text} />;
  if (!locate) return heading;
  const label = video ? "定位当前视频" : "定位当前音轨";
  return <div className="playing-title-link">
    {heading}
    <button type="button" title={label} aria-label={label} onClick={locate}>
      <Crosshair size={18} aria-hidden="true" />
    </button>
  </div>;
}

/** 长标题在两端各停顿两秒；使用浏览器动画，避免播放时逐帧更新 React。 */
export function OverflowTitle({ text }: { text: string }) {
  const viewportRef = useRef<HTMLHeadingElement>(null);
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(0);

  useEffect(() => {
    const viewport = viewportRef.current;
    const content = textRef.current;
    if (!viewport || !content) return;
    const measure = () => setOverflow(Math.max(0, content.scrollWidth - viewport.clientWidth));
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(viewport);
      observer.observe(content);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [text]);

  useEffect(() => {
    const content = textRef.current;
    if (!content || overflow <= 1 || typeof content.animate !== "function") return;
    const reducedMotion = typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
    let animation: Animation | undefined;
    const updateAnimation = () => {
      animation?.cancel();
      if (reducedMotion?.matches) return;
      const pauseMs = 2000;
      const travelMs = Math.max(1000, overflow / 28 * 1000);
      const duration = 2 * (pauseMs + travelMs);
      animation = content.animate([
        { transform: "translateX(0)", offset: 0 },
        { transform: "translateX(0)", offset: pauseMs / duration },
        { transform: `translateX(-${overflow}px)`, offset: (pauseMs + travelMs) / duration },
        { transform: `translateX(-${overflow}px)`, offset: (2 * pauseMs + travelMs) / duration },
        { transform: "translateX(0)", offset: 1 },
      ], { duration, iterations: Infinity, easing: "linear" });
    };
    updateAnimation();
    reducedMotion?.addEventListener("change", updateAnimation);
    return () => {
      animation?.cancel();
      reducedMotion?.removeEventListener("change", updateAnimation);
    };
  }, [overflow, text]);

  return (
    <h1 className="overflow-title" data-overflow={overflow > 1} ref={viewportRef} title={text}>
      <span className="overflow-title-text" ref={textRef}>{text}</span>
    </h1>
  );
}
