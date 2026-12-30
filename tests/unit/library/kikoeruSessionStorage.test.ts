// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDatabase, createInMemoryDatabase } from "../../../src/main/db/database";
import { SqliteKikoeruSessionStorage } from "../../../src/main/security/kikoeruSessionStorage";

describe("Kikoeru encrypted credential storage", () => {
  it("migrates token-only sessions without losing their login", () => {
    const db = createInMemoryDatabase();
    try {
      db.exec(`CREATE TABLE kikoeru_sessions (server_url TEXT PRIMARY KEY, username TEXT NOT NULL, encrypted_token TEXT NOT NULL);
        INSERT INTO kikoeru_sessions VALUES ('https://nas.test', 'listener', 'encrypted-token')`);
      const storage = new SqliteKikoeruSessionStorage(db);
      expect(storage.list()).toEqual([{
        serverUrl: "https://nas.test", username: "listener", encryptedToken: "encrypted-token", encryptedPassword: null,
      }]);
      new SqliteKikoeruSessionStorage(db);
      expect(storage.list()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("persists encrypted passwords across reopen while isolating server accounts", () => {
    const directory = mkdtempSync(join(tmpdir(), "kikoeru-session-test-"));
    const path = join(directory, "sessions.sqlite");
    let db = createDatabase(path);
    try {
      const storage = new SqliteKikoeruSessionStorage(db);
      storage.save({ serverUrl: "https://nas.test", username: "nas-user", encryptedToken: "nas-token", encryptedPassword: "nas-password-encrypted" });
      storage.save({ serverUrl: "https://api.asmr-200.com", username: "online-user", encryptedToken: "online-token", encryptedPassword: "online-password-encrypted" });
      db.close();
      db = createDatabase(path);
      const reopened = new SqliteKikoeruSessionStorage(db);
      expect(reopened.list()).toHaveLength(2);
      reopened.save({ serverUrl: "https://nas.test", username: "new-nas-user", encryptedToken: "updated-token", encryptedPassword: "updated-password-encrypted" });
      expect(reopened.list()).toEqual(expect.arrayContaining([
        { serverUrl: "https://nas.test", username: "new-nas-user", encryptedToken: "updated-token", encryptedPassword: "updated-password-encrypted" },
        { serverUrl: "https://api.asmr-200.com", username: "online-user", encryptedToken: "online-token", encryptedPassword: "online-password-encrypted" },
      ]));
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
