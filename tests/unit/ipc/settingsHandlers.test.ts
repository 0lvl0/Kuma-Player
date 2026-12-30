import { describe, expect, it } from "vitest";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { migrate } from "../../../src/main/db/schema";
import { createSettingsHandlers } from "../../../src/main/ipc/settingsHandlers";

describe("createSettingsHandlers", () => {
  it("stores only supported appearance values and keeps the last valid choice", () => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const settings = createSettingsHandlers(db);
      const key = "app.appearance";
      for (const value of ["system", "light", "dark"]) {
        settings.updateSetting({ key, value });
        expect(settings.getSetting(key)).toBe(value);
      }
      expect(() => settings.updateSetting({ key, value: "invalid" })).toThrow("请选择");
      expect(settings.getSetting(key)).toBe("dark");
    } finally {
      db.close();
    }
  });

  it("stores settings in the database", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const handlers = createSettingsHandlers(db);

    handlers.updateSetting({ key: "library.lastRoot", value: "/library" });
    expect(handlers.getSetting("library.lastRoot")).toBe("/library");
  });
});
