import type { AppDatabase } from "../db/database.js";
import type { KikoeruSessionStorage, SavedKikoeruSession } from "../library/kikoeruAuth.js";

/** Kept outside generic settings IPC; tokens and passwords are always encrypted. */
export class SqliteKikoeruSessionStorage implements KikoeruSessionStorage {
  constructor(private readonly db: AppDatabase) {
    db.exec(`CREATE TABLE IF NOT EXISTS kikoeru_sessions (
      server_url TEXT PRIMARY KEY,
      username TEXT NOT NULL,
      encrypted_token TEXT NOT NULL,
      encrypted_password TEXT
    )`);
    const columns = db.prepare("PRAGMA table_info(kikoeru_sessions)").all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "encrypted_password")) {
      db.exec("ALTER TABLE kikoeru_sessions ADD COLUMN encrypted_password TEXT");
    }
  }

  list(): SavedKikoeruSession[] {
    return this.db.prepare(`SELECT server_url AS serverUrl, username,
      encrypted_token AS encryptedToken, encrypted_password AS encryptedPassword
      FROM kikoeru_sessions`).all() as SavedKikoeruSession[];
  }

  save(session: SavedKikoeruSession): void {
    this.db.prepare(`INSERT INTO kikoeru_sessions (server_url, username, encrypted_token, encrypted_password)
      VALUES (?, ?, ?, ?) ON CONFLICT(server_url) DO UPDATE SET
      username = excluded.username, encrypted_token = excluded.encrypted_token,
      encrypted_password = excluded.encrypted_password`)
      .run(session.serverUrl, session.username, session.encryptedToken, session.encryptedPassword ?? null);
  }
}
