// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../../../src/main/db/database";
import { migrate } from "../../../src/main/db/schema";
import { SettingsRepository } from "../../../src/main/db/repositories/settingsRepository";
import { SqliteNasDownloadStorage } from "../../../src/main/security/nasDownloadStorage";

describe("NAS download secret storage", () => {
  it("persists one encrypted connection outside generic settings and clears it explicitly", () => {
    const directory = mkdtempSync(join(tmpdir(), "nas-download-test-"));
    const file = join(directory, "settings.sqlite");
    let db = createDatabase(file);
    try {
      migrate(db);
      const storage = new SqliteNasDownloadStorage(db);
      expect(storage.get()).toBeNull();
      storage.save({ serviceUrl: "http://192.168.1.2:8787", encryptedToken: "encrypted-value" });
      expect(new SettingsRepository(db).get("nasDownload")).toBeNull();
      expect(db.prepare("SELECT * FROM settings").all()).not.toContainEqual(expect.objectContaining({ value_json: expect.stringContaining("encrypted-value") }));
      db.close();
      db = createDatabase(file);
      const reopened = new SqliteNasDownloadStorage(db);
      expect(reopened.get()).toEqual({ serviceUrl: "http://192.168.1.2:8787", encryptedToken: "encrypted-value" });
      reopened.save({ serviceUrl: "https://nas.example.com", encryptedToken: "replacement-encrypted" });
      expect(db.prepare("SELECT * FROM nas_download_config").all()).toHaveLength(1);
      reopened.clear();
      expect(reopened.get()).toBeNull();
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
