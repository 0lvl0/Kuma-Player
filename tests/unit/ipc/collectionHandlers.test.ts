import { describe, expect, it, vi } from "vitest";
import {
  createCollectionAddWorkHandler,
  createCollectionCreateHandler,
  createCollectionRemoveWorkHandler,
} from "../../../src/main/ipc/collectionHandlers";

describe("collection handlers", () => {
  it("creates a named collection after trimming whitespace", async () => {
    const create = vi.fn().mockReturnValue({ id: 1, name: "睡前听", workIds: [] });
    const handler = createCollectionCreateHandler({ create });

    await expect(handler({ name: "  睡前听  " })).resolves.toEqual({ id: 1, name: "睡前听", workIds: [] });
    expect(create).toHaveBeenCalledWith("睡前听");
  });

  it("rejects empty collection names", async () => {
    const handler = createCollectionCreateHandler({ create: vi.fn() });

    await expect(handler({ name: "   " })).rejects.toThrow("列表名称不能为空。");
  });

  it("adds and removes works from collections", async () => {
    const addWork = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    const removeWork = vi.fn();

    await expect(createCollectionAddWorkHandler({ addWork })({
      collectionId: 2,
      workId: "dlsite:RJ01000001",
    })).resolves.toEqual({ ok: true, added: true });
    await expect(createCollectionAddWorkHandler({ addWork })({
      collectionId: 2, workId: "dlsite:RJ01000001",
    })).resolves.toEqual({ ok: true, added: false });
    await expect(createCollectionRemoveWorkHandler({ removeWork })({
      collectionId: 2,
      workId: "dlsite:RJ01000001",
    })).resolves.toEqual({ ok: true });

    expect(addWork).toHaveBeenCalledWith(2, "dlsite:RJ01000001");
    expect(removeWork).toHaveBeenCalledWith(2, "dlsite:RJ01000001");
  });
});
