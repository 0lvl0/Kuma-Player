import Database from "better-sqlite3";

export type AppDatabase = Database.Database;

export function createDatabase(filePath: string): AppDatabase {
  const db = new Database(filePath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

export function createInMemoryDatabase(): AppDatabase {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
}
