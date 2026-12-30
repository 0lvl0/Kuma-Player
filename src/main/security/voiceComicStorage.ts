import { normalizeVoiceComicServiceUrl } from "./voiceComicConfig.js";
import type { AppDatabase } from "../db/database.js";
import { PlaybackRepository } from "../db/repositories/playbackRepository.js";
import type { LibraryWorkSummary } from "../../shared/types.js";

export interface SavedVoiceComicConfig {
  sourceId: string;
  serviceUrl: string;
  encryptedToken: string;
}

interface HistoryRow {
  source_id: string;
  work_id: string;
  snapshot_json: string;
  last_media_id: string;
  last_played_at: string;
}

const secretKeys = new Set([
  "token", "apitoken", "encryptedtoken", "accesstoken", "refreshtoken", "password",
  "encryptedpassword", "authorization", "apikey", "secret", "cookie", "setcookie",
]);
const isSecretKey = (key: string) => secretKeys.has(key.replace(/[-_]/g, "").toLowerCase());
const scoped = (value: unknown, prefix: string) => typeof value === "string"
  && value.length > prefix.length && value.length <= 16_384 && !value.includes("\0") && value.startsWith(prefix);
const timestamp = (value: string) => Date.parse(value);

function cloneWork(work: LibraryWorkSummary): LibraryWorkSummary {
  return JSON.parse(JSON.stringify(work, (key, value: unknown) => {
    if (isSecretKey(key)) return undefined;
    if (typeof value === "string" && /^https?:\/\//i.test(value)) {
      const url = new URL(value);
      if (url.username || url.password || [...url.searchParams.keys()].some(isSecretKey)) {
        throw new Error("作品快照不能包含带凭据的地址。");
      }
    }
    return value;
  })) as LibraryWorkSummary;
}

function assertScope(work: LibraryWorkSummary, sourceId: string): void {
  const prefix = `voice-comic:${sourceId}:`;
  if (!scoped(work.id, prefix) || !Array.isArray(work.mediaFiles)
    || work.mediaFiles.some((media) => !scoped(media.id, prefix) || !scoped(media.path, prefix))) {
    throw new Error("音声漫画作品或媒体不属于当前资料来源。");
  }
}

/** 只在启用音声漫画连接后实例化；不注册或写入既有作品、来源和媒体表。 */
export class SqliteVoiceComicStorage {
  private readonly playback: PlaybackRepository;

  constructor(private readonly db: AppDatabase) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS voice_comic_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        source_id TEXT NOT NULL,
        service_url TEXT NOT NULL,
        encrypted_token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS voice_comic_profiles (
        service_url TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        encrypted_token TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS voice_comic_history (
        source_id TEXT NOT NULL,
        work_id TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        last_media_id TEXT NOT NULL,
        last_played_at TEXT NOT NULL,
        PRIMARY KEY (source_id, work_id)
      );
    `);
    this.playback = new PlaybackRepository(db);
  }

  getConfig(): SavedVoiceComicConfig | null {
    return this.db.prepare(`SELECT source_id AS sourceId, service_url AS serviceUrl,
      encrypted_token AS encryptedToken FROM voice_comic_config WHERE id = 1`).get() as SavedVoiceComicConfig | undefined ?? null;
  }

  otherServiceUrls(): string[] {
    return this.db.prepare("SELECT service_url FROM voice_comic_profiles ORDER BY service_url").pluck().all() as string[];
  }

  getSaved(serviceUrl: string): SavedVoiceComicConfig | null {
    return this.db.prepare(`SELECT source_id AS sourceId, service_url AS serviceUrl,
      encrypted_token AS encryptedToken FROM voice_comic_profiles WHERE service_url = ?`)
      .get(serviceUrl) as SavedVoiceComicConfig | undefined ?? null;
  }

  saveConfig(config: SavedVoiceComicConfig, previous?: SavedVoiceComicConfig | null): boolean {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(config.sourceId) || !config.encryptedToken || config.encryptedToken.length > 16_384) {
      throw new Error("音声漫画连接配置无效。");
    }
    if (normalizeVoiceComicServiceUrl(config.serviceUrl) !== config.serviceUrl) throw new Error("音声漫画服务地址无效。");
    return this.db.transaction(() => {
      const current = this.getConfig();
      if (!this.updateActive(config, previous)) return false;
      if (current && current.serviceUrl !== config.serviceUrl) {
        this.db.prepare(`INSERT OR REPLACE INTO voice_comic_profiles (service_url, source_id, encrypted_token)
          VALUES (?, ?, ?)`).run(current.serviceUrl, current.sourceId, current.encryptedToken);
      }
      this.db.prepare("DELETE FROM voice_comic_profiles WHERE service_url = ?").run(config.serviceUrl);
      return true;
    })();
  }

  private updateActive(config: SavedVoiceComicConfig, previous?: SavedVoiceComicConfig | null): boolean {
    if (previous) {
      return this.db.prepare(`UPDATE voice_comic_config SET source_id = ?, service_url = ?, encrypted_token = ?
        WHERE id = 1 AND source_id = ? AND service_url = ? AND encrypted_token = ?`)
        .run(config.sourceId, config.serviceUrl, config.encryptedToken, previous.sourceId, previous.serviceUrl, previous.encryptedToken).changes === 1;
    }
    const conflict = previous === null ? "NOTHING" : `UPDATE SET source_id = excluded.source_id,
      service_url = excluded.service_url, encrypted_token = excluded.encrypted_token`;
    return this.db.prepare(`INSERT INTO voice_comic_config (id, source_id, service_url, encrypted_token)
      VALUES (1, ?, ?, ?) ON CONFLICT(id) DO ${conflict}`)
      .run(config.sourceId, config.serviceUrl, config.encryptedToken).changes === 1;
  }

  remember(work: LibraryWorkSummary, mediaId: string, now = new Date().toISOString()): string {
    const config = this.getConfig();
    if (!config) throw new Error("音声漫画资料来源尚未配置。");
    assertScope(work, config.sourceId);
    const media = work.mediaFiles.find((item) => item.id === mediaId && (item.type === "audio" || item.type === "video"));
    if (!media) throw new Error("所选音声漫画媒体不属于当前作品或不可播放。");
    if (!Number.isFinite(timestamp(now))) throw new Error("播放记录时间无效。");
    const snapshot = cloneWork(work);
    snapshot.lastPlayedAt = now;
    this.db.prepare(`INSERT INTO voice_comic_history (source_id, work_id, snapshot_json, last_media_id, last_played_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_id, work_id) DO UPDATE SET
      snapshot_json = excluded.snapshot_json, last_media_id = excluded.last_media_id,
      last_played_at = excluded.last_played_at`)
      .run(config.sourceId, work.id, JSON.stringify(snapshot), mediaId, now);
    return now;
  }

  recent(sourceId: string): LibraryWorkSummary[] {
    return this.history(sourceId).flatMap((row) => {
      try {
        const work = JSON.parse(row.snapshot_json) as LibraryWorkSummary;
        if (work.id !== row.work_id) return [];
        return [this.withHistory(work, row, sourceId)];
      } catch { return []; }
    }).sort((left, right) => timestamp(right.lastPlayedAt!) - timestamp(left.lastPlayedAt!));
  }

  mergeHistory(works: LibraryWorkSummary[], sourceId: string): LibraryWorkSummary[] {
    const history = new Map(this.history(sourceId).map((row) => [row.work_id, row]));
    return works.map((work) => {
      const row = history.get(work.id);
      if (row) return this.withHistory(work, row, sourceId);
      const copy = cloneWork(work);
      copy.progress = 0;
      copy.lastPlayedAt = null;
      if (copy.metadataJson) {
        delete copy.metadataJson.voiceComicLastPlayedMediaId;
        delete copy.metadataJson.voiceComicLastPositionMs;
      }
      return copy;
    });
  }

  private history(sourceId: string): HistoryRow[] {
    if (this.getConfig()?.sourceId !== sourceId) return [];
    return this.db.prepare("SELECT * FROM voice_comic_history WHERE source_id = ?").all(sourceId) as HistoryRow[];
  }

  private withHistory(work: LibraryWorkSummary, row: HistoryRow, sourceId: string): LibraryWorkSummary {
    assertScope(work, sourceId);
    const copy = cloneWork(work);
    const playable = copy.mediaFiles.filter((media) => media.type === "audio" || media.type === "video");
    let selected = playable.find((media) => media.id === row.last_media_id);
    // 选版记录是权威；旧播放器暂停/卸载后的迟到保存不能把选版切回去。
    if (!selected) {
      selected = playable[0];
      let newestPosition = -Infinity;
      for (const media of playable) {
        const state = this.playback.get(media.path);
        if (state && Number.isFinite(timestamp(state.updatedAt)) && timestamp(state.updatedAt) > newestPosition) {
          selected = media;
          newestPosition = timestamp(state.updatedAt);
        }
      }
    }
    const state = selected ? this.playback.get(selected.path) : null;
    const lastPlayedAt = state && Number.isFinite(timestamp(state.updatedAt)) && timestamp(state.updatedAt) > timestamp(row.last_played_at)
      ? state.updatedAt : row.last_played_at;
    const position = state && Number.isFinite(state.positionMs) && state.positionMs >= 0 ? state.positionMs : 0;
    const duration = state?.durationMs && state.durationMs > 0 ? state.durationMs : selected?.durationMs;
    copy.progress = typeof duration === "number" && Number.isFinite(duration) && duration > 0 ? Math.min(1, position / duration) : 0;
    copy.lastPlayedAt = lastPlayedAt;
    copy.metadataJson = {
      ...copy.metadataJson,
      voiceComicLastPlayedMediaId: selected?.id ?? null,
      voiceComicLastPositionMs: position,
    };
    return copy;
  }
}
