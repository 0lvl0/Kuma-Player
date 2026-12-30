import type { SubtitleCue } from "../../../shared/types.js";
import type { AppDatabase } from "../database.js";

export class SubtitleRepository {
  constructor(private readonly db: AppDatabase) {}

  upsertMany(cues: SubtitleCue[]): void {
    const now = new Date().toISOString();
    const selectExisting = this.db.prepare(
      `SELECT id, edited_text AS editedText
       FROM subtitle_cues
       WHERE work_id = ?
         AND file_id = ?
         AND start_ms = ?
         AND end_ms = ?
         AND source_text = ?`,
    );
    const insertCue = this.db.prepare(
      `INSERT INTO subtitle_cues (
        work_id, file_id, start_ms, end_ms, source_text, translated_text,
        edited_text, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateCue = this.db.prepare(
      `UPDATE subtitle_cues
       SET translated_text = ?,
           edited_text = COALESCE(edited_text, ?),
           updated_at = ?
       WHERE id = ?`,
    );

    const upsert = this.db.transaction((items: SubtitleCue[]) => {
      for (const cue of items) {
        const existing = selectExisting.get(
          cue.workId,
          cue.fileId,
          cue.startMs,
          cue.endMs,
          cue.sourceText,
        ) as { id: number; editedText: string | null } | undefined;

        if (existing) {
          updateCue.run(cue.translatedText, cue.editedText, now, existing.id);
          continue;
        }

        insertCue.run(
          cue.workId,
          cue.fileId,
          cue.startMs,
          cue.endMs,
          cue.sourceText,
          cue.translatedText,
          cue.editedText,
          now,
          now,
        );
      }
    });

    upsert(cues);
  }

  listForFile(fileId: number): SubtitleCue[] {
    return this.db
      .prepare(
        `SELECT
          id,
          work_id AS workId,
          file_id AS fileId,
          start_ms AS startMs,
          end_ms AS endMs,
          source_text AS sourceText,
          translated_text AS translatedText,
          edited_text AS editedText
        FROM subtitle_cues
        WHERE file_id = ?
        ORDER BY start_ms`,
      )
      .all(fileId) as SubtitleCue[];
  }
}
