import type { AppDatabase } from "../db/database.js";

export interface SavedNasDownloadConfig {
  serviceUrl: string;
  encryptedToken: string | null;
}

export interface NasDownloadStorage {
  get(): SavedNasDownloadConfig | null;
  otherServiceUrls?(): string[];
  getSaved?(serviceUrl: string): SavedNasDownloadConfig | null;
  save(config: SavedNasDownloadConfig): void;
  clear(): void;
}

/** Deliberately separate from the generic settings table and settings IPC. */
export class SqliteNasDownloadStorage implements NasDownloadStorage {
  constructor(private readonly db: AppDatabase) {
    db.exec(`CREATE TABLE IF NOT EXISTS nas_download_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      service_url TEXT NOT NULL,
      encrypted_token TEXT
    );
    CREATE TABLE IF NOT EXISTS nas_download_profiles (
      service_url TEXT PRIMARY KEY,
      encrypted_token TEXT NOT NULL
    )`);
  }

  get(): SavedNasDownloadConfig | null {
    return (this.db.prepare(`SELECT service_url AS serviceUrl, encrypted_token AS encryptedToken
      FROM nas_download_config WHERE id = 1`).get() as SavedNasDownloadConfig | undefined) ?? null;
  }

  otherServiceUrls(): string[] {
    return this.db.prepare("SELECT service_url FROM nas_download_profiles ORDER BY service_url").pluck().all() as string[];
  }

  getSaved(serviceUrl: string): SavedNasDownloadConfig | null {
    return this.db.prepare(`SELECT service_url AS serviceUrl, encrypted_token AS encryptedToken
      FROM nas_download_profiles WHERE service_url = ?`).get(serviceUrl) as SavedNasDownloadConfig | undefined ?? null;
  }

  save(config: SavedNasDownloadConfig): void {
    // Keep the existing single-row table as the active connection, including on upgrade.
    this.db.transaction(() => {
      this.db.prepare(`INSERT OR REPLACE INTO nas_download_profiles
        SELECT service_url, encrypted_token FROM nas_download_config
        WHERE service_url != ? AND encrypted_token IS NOT NULL`).run(config.serviceUrl);
      this.db.prepare("DELETE FROM nas_download_profiles WHERE service_url = ?").run(config.serviceUrl);
      this.db.prepare(`INSERT INTO nas_download_config (id, service_url, encrypted_token)
        VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET
        service_url = excluded.service_url, encrypted_token = excluded.encrypted_token`)
        .run(config.serviceUrl, config.encryptedToken);
    })();
  }

  clear(): void {
    this.db.prepare("DELETE FROM nas_download_config WHERE id = 1").run();
  }
}
