import type { SubtitleCue } from "../../shared/types";

const timelines = new WeakMap<SubtitleCue[], { startMs: number; index: number }[]>();

// 字幕按开始时间排列。重叠时先显示仍有效的前一句，不改动原始时间戳。
function displayTimeline(cues: SubtitleCue[]) {
  const cached = timelines.get(cues);
  if (cached) return cached;
  const timeline = [];
  let endMs = -Infinity;
  for (const [index, cue] of cues.entries()) {
    const startMs = Math.max(cue.startMs, endMs);
    if (startMs >= cue.endMs) continue;
    timeline.push({ startMs, index });
    endMs = cue.endMs;
  }
  timelines.set(cues, timeline);
  return timeline;
}

/** 句间保持上一句，首尾空白只定位、不高亮。 */
export function findCuePosition(cues: SubtitleCue[], positionMs: number) {
  const timeline = displayTimeline(cues);
  let low = 0;
  let high = timeline.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (timeline[mid].startMs <= positionMs) low = mid + 1;
    else high = mid;
  }

  // A shorter, fully overlapped cue never becomes active. Preview the next
  // entry on the display timeline, which may skip such cues.
  const next = timeline[low]?.index;
  if (low === 0) return { active: -1, anchor: next ?? -1, next };
  const anchor = timeline[low - 1].index;
  const pastLast = low === timeline.length && positionMs >= cues[anchor].endMs;
  return { active: pastLast ? -1 : anchor, anchor, next };
}

export function findCueAt(cues: SubtitleCue[], positionMs: number): SubtitleCue | null {
  return cues[findCuePosition(cues, positionMs).active] ?? null;
}

export function displayTextForCue(cue: SubtitleCue): string {
  const translated = cue.editedText ?? cue.translatedText ?? "";
  return translated ? `${cue.sourceText}\n${translated}` : cue.sourceText;
}
