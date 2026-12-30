import type { SubtitleCue } from "../../shared/types.js";

export type SubtitleExportMode = "zh" | "bilingual";

export function exportCuesToSrt(cues: SubtitleCue[], mode: SubtitleExportMode): string {
  return cues
    .map((cue, index) => {
      const text = textForExport(cue, mode);
      return [String(index + 1), `${formatSrtTimestamp(cue.startMs)} --> ${formatSrtTimestamp(cue.endMs)}`, text, ""].join(
        "\n",
      );
    })
    .join("\n");
}

function textForExport(cue: SubtitleCue, mode: SubtitleExportMode): string {
  const translated = cue.editedText ?? cue.translatedText ?? "";
  if (mode === "zh") return translated || cue.sourceText;
  return translated ? `${cue.sourceText}\n${translated}` : cue.sourceText;
}

function formatSrtTimestamp(value: number): string {
  const hours = Math.floor(value / 3_600_000);
  const minutes = Math.floor((value % 3_600_000) / 60_000);
  const seconds = Math.floor((value % 60_000) / 1000);
  const milliseconds = value % 1000;

  return `${pad(hours)}:${pad(minutes)}:${pad(seconds)},${milliseconds.toString().padStart(3, "0")}`;
}

function pad(value: number): string {
  return value.toString().padStart(2, "0");
}
