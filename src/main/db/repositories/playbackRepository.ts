import type { AppDatabase } from "../database.js";

export interface PlaybackStateByPath {
  filePath: string;
  positionMs: number;
  durationMs: number | null;
  updatedAt: string;
}

export interface SavePlaybackStateInput {
  filePath: string;
  positionMs: number;
  durationMs: number | null;
  workId?: string;
  relativePath?: string;
}

interface PlaybackPositionRow {
  file_path: string;
  position_ms: number;
  duration_ms: number | null;
  updated_at: string;
}

export class PlaybackRepository {
  constructor(private readonly db: AppDatabase) {}

  get(filePath: string): PlaybackStateByPath | null {
    const row = this.db
      .prepare("SELECT * FROM playback_positions WHERE file_path = ?")
      .get(filePath) as PlaybackPositionRow | undefined;

    return row ? playbackStateFromRow(row) : null;
  }

  save(input: SavePlaybackStateInput): PlaybackStateByPath {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO playback_positions (
          file_path, position_ms, duration_ms, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(file_path) DO UPDATE SET
          position_ms = excluded.position_ms,
          duration_ms = excluded.duration_ms,
          updated_at = excluded.updated_at`,
      )
      .run(input.filePath, input.positionMs, input.durationMs, now);

    return {
      ...input,
      updatedAt: now,
    };
  }
}

function playbackStateFromRow(row: PlaybackPositionRow): PlaybackStateByPath {
  return {
    filePath: row.file_path,
    positionMs: row.position_ms,
    durationMs: row.duration_ms,
    updatedAt: row.updated_at,
  };
}
