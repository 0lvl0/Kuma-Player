import type { writeFile as nodeWriteFile } from "node:fs/promises";
import type { SubtitleCue } from "../../shared/types.js";
import { assertOutputOutsideLibrary } from "../../shared/pathSafety.js";
import { exportCuesToSrt, type SubtitleExportMode } from "../subtitles/srtExporter.js";

export interface SubtitleExportPayload {
  cues: SubtitleCue[];
  mode: SubtitleExportMode;
  libraryRoot: string | null;
  defaultFileName: string;
}

export interface SubtitleExportResponse {
  cancelled: boolean;
  path: string | null;
}

interface CreateSubtitleExportHandlerOptions {
  selectSavePath: (defaultFileName: string) => Promise<string | null>;
  writeFile: typeof nodeWriteFile;
}

export function createSubtitleExportHandler({ selectSavePath, writeFile }: CreateSubtitleExportHandlerOptions) {
  return async (payload: SubtitleExportPayload): Promise<SubtitleExportResponse> => {
    if (!Array.isArray(payload.cues) || payload.cues.length === 0) {
      throw new Error("Subtitle cues are required");
    }

    const outputPath = await selectSavePath(payload.defaultFileName);
    if (!outputPath) return { cancelled: true, path: null };

    if (payload.libraryRoot) {
      assertOutputOutsideLibrary(payload.libraryRoot, outputPath);
    }

    await writeFile(outputPath, exportCuesToSrt(payload.cues, payload.mode), "utf8");
    return { cancelled: false, path: outputPath };
  };
}
