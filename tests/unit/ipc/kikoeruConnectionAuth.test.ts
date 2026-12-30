import { describe, expect, it, vi } from "vitest";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { migrate } from "../../../src/main/db/schema";
import { LibraryRootsRepository } from "../../../src/main/db/repositories/libraryRootsRepository";
import { createKikoeruHandlers, KikoeruIpcError } from "../../../src/main/ipc/kikoeruHandlers";
import { SqliteKikoeruSessionStorage } from "../../../src/main/security/kikoeruSessionStorage";

describe("Kikoeru connection and authentication transaction", () => {
  it("切回已保存的自建服务器恢复原资料库 ID，同时保持 ASMR 独立", async () => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const first = "https://library.example.test";
      const second = "https://backup.example.test";
      const id = roots.upsertRoot(first, "kikoeru");
      const asmr = roots.upsertRoot("https://api.asmr-200.com", "kikoeru");
      const handlers = createKikoeruHandlers({
        roots, probe: async () => ({ online: true, version: "test" }),
        listTags: async () => [], listWorks: async () => ({}), getWork: async () => ({}), getTracks: async () => ({}),
        saveConnection: operation => db.transaction(operation)(),
      });
      const { root } = await handlers.connect({ rootId: id, serverUrl: second, switchSource: true });
      expect(root.id).not.toBe(id);
      roots.cleanupLegacySources();
      expect(roots.listNasInventoryRoots().map(item => item.path).sort()).toEqual([second, first]);
      const back = await handlers.connect({ rootId: root.id, serverUrl: first, switchSource: true });
      expect(back.root.id).toBe(id);
      expect(roots.getById(asmr)?.status).toBe("available");
    } finally { db.close(); }
  });

  it("serves NAS and ASMR.one independently and keeps the saved ASMR.one session", async () => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const storage = new SqliteKikoeruSessionStorage(db);
      const nas = "http://nas.test";
      const asmr = "https://api.asmr-200.com";
      const account = {
        serverUrl: asmr,
        username: "listener",
        encryptedToken: "asmr-encrypted-value",
        encryptedPassword: "asmr-encrypted-password",
      };
      const probe = vi.fn(async () => ({ online: true, version: "test" }));
      const handlers = createKikoeruHandlers({
        roots, probe,
        listTags: async () => [],
        listWorks: async (url, { sourceKey }) => ({ url, sourceKey }),
        getWork: async () => ({}), getTracks: async () => ({}),
        prepareConnection: async (url) => ({ commit: () => { if (url === asmr) storage.save(account); } }),
        saveConnection: (operation) => db.transaction(operation)(),
      });
      const { root: nasRoot } = await handlers.connect({ serverUrl: nas });
      const { root: asmrRoot } = await handlers.connect({ rootId: nasRoot.id, serverUrl: asmr });
      const { root: updatedNasRoot } = await handlers.connect({ rootId: nasRoot.id, serverUrl: "http://new-nas.test" });
      expect(updatedNasRoot.id).toBe(nasRoot.id);
      expect(roots.getById(asmrRoot.id)?.status).toBe("available");
      expect(storage.list()).toEqual([account]);

      probe.mockClear();
      await expect(handlers.listWorks({ rootId: nasRoot.id })).resolves.toEqual({
        url: "http://new-nas.test", sourceKey: `root-${nasRoot.id}`,
      });
      await expect(handlers.listWorks({ rootId: asmrRoot.id })).resolves.toEqual({
        url: asmr, sourceKey: `root-${asmrRoot.id}`,
      });
      expect(probe).not.toHaveBeenCalled();
    } finally {
      db.close();
    }
  });

  it.each(["authentication", "storage"])("preserves the original root and session on %s failure", async (failure) => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const storage = new SqliteKikoeruSessionStorage(db);
      const rootId = roots.upsertRoot("http://original.test", "kikoeru");
      storage.save({ serverUrl: "http://original.test", username: "listener", encryptedToken: "old-encrypted-value" });
      const before = storage.list();
      const prepareConnection = vi.fn(async () => {
        if (failure === "authentication") throw new KikoeruIpcError("auth_required", "用户名或密码错误");
        return { commit: () => {
          storage.save({ serverUrl: "https://new.test", username: "listener", encryptedToken: "new-encrypted-value" });
          throw new Error("simulated storage failure");
        } };
      });
      const handlers = createKikoeruHandlers({
        roots, probe: async () => ({ online: true, version: "test" }),
        listTags: async () => [],
        listWorks: async () => ({}), getWork: async () => ({}), getTracks: async () => ({}),
        prepareConnection, saveConnection: (operation) => db.transaction(operation)(),
      });
      await expect(handlers.connect({ rootId, serverUrl: "https://new.test", username: "listener", password: "test-password" })).rejects.toThrow();
      expect(roots.getById(rootId)?.path).toBe("http://original.test");
      expect(storage.list()).toEqual(before);
    } finally {
      db.close();
    }
  });
});
