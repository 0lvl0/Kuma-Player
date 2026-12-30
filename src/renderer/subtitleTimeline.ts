import { findCueAt, findCuePosition } from "../main/subtitles/subtitleEngine";
import type { SubtitleCue } from "../shared/types";

export const subtitleDelayLimitMs = 30_000;
export const subtitleDelayStepMs = 500;

export function normalizeSubtitleDelay(ms: number) {
  if (!Number.isFinite(ms)) return 0;
  return Math.min(subtitleDelayLimitMs, Math.max(-subtitleDelayLimitMs,
    Math.round(ms / subtitleDelayStepMs) * subtitleDelayStepMs));
}

// A positive delay displays the line later. Leave the parsed timestamps
// intact so playback, seeking and the overlay all share one timeline.
function subtitleTimeMs(seconds: number, delayMs = 0) {
  // A seek to 1.001 seconds can round to 1000.9999999999999 ms.
  return Math.floor(seconds * 1000 + 1e-6) - delayMs;
}

export function cueSeekSeconds(cue: SubtitleCue, delayMs = 0) {
  return Math.max(0, cue.startMs + delayMs) / 1000;
}

export function transcriptPosition(cues: SubtitleCue[], seconds: number, delayMs = 0, hideFuture = false) {
  const time = subtitleTimeMs(seconds, delayMs);
  const { active, anchor, next } = findCuePosition(cues, time);
  // Before the first line findCuePosition anchors to a future cue. A hidden
  // line must not expose text via the keyboard, accessibility or copy actions.
  const count = hideFuture ? (anchor >= 0 && cues[anchor].startMs <= time ? anchor + 1 : 0) : cues.length;
  const preview = hideFuture && next !== undefined ? cues[next] : undefined;
  return { active, anchor: count ? anchor : -1, count, preview };
}

// Reflow soft breaks within one cue. Keep the original and its translation
// separate and leave the source text, clipboard and timestamps untouched.
function reflow(text: string) {
  if (!/[\r\n]/.test(text)) return text;
  return text.replace(/\r\n?/g, "\n")
    .replace(/(\S)[ \t]*\n[ \t]*(?=(\S))/gu, (_, left, right) => {
      if (/^[-–—]/.test(right)) return left + "\n";
      return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff01-\uff60]/u.test(left + right)
        ? left : left + " ";
    });
}

export function subtitleParagraphs(cue: SubtitleCue) {
  const translation = cue.editedText ?? cue.translatedText;
  const source = reflow(cue.sourceText);
  return translation ? [source, reflow(translation)] : [source];
}

export function currentSubtitleText(cues: SubtitleCue[], currentTimeSeconds: number, delayMs = 0): string {
  const cue = findCueAt(cues, subtitleTimeMs(currentTimeSeconds, delayMs));
  return cue ? subtitleParagraphs(cue).join("\n") : "";
}
