import { memo, useLayoutEffect, useRef } from "react";
import type { SubtitleCue } from "../../shared/types";
import { subtitleParagraphs } from "../subtitleTimeline";
import "./subtitle-preview.css";

function PreviewLine({ text }: { text: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = ref.current;
    if (!canvas || typeof CanvasRenderingContext2D === "undefined") return;
    const context = canvas.getContext("2d");
    if (!context) return;
    // Use only four pixels per em before blurring. The actual line shapes
    // survive, but there is no selectable, searchable or spoken future text.
    const font = "600 16px system-ui, sans-serif";
    context.font = font;
    canvas.width = Math.min(160, Math.ceil(context.measureText(text).width / 4));
    context.scale(.25, .25);
    context.font = font;
    context.fillStyle = "white";
    context.textBaseline = "middle";
    context.fillText(text, 0, 12);
  }, [text]);
  return <canvas ref={ref} height={6} />;
}

export const SubtitlePreview = memo(function SubtitlePreview({ cue }: { cue: SubtitleCue }) {
  return <div className="subtitle-preview" aria-hidden="true">
    {subtitleParagraphs(cue).map((text, i) => <PreviewLine key={i} text={text} />)}
  </div>;
});
