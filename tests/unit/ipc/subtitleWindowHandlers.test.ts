import { describe, expect, it, vi } from "vitest";
import { createSubtitleWindowUpdateHandler } from "../../../src/main/ipc/subtitleWindowHandlers";

describe("createSubtitleWindowUpdateHandler", () => {
  it("sends subtitle text to the overlay window", async () => {
    const sendSubtitleText = vi.fn();
    const handler = createSubtitleWindowUpdateHandler({ sendSubtitleText });

    await expect(handler({ text: "こんにちは" })).resolves.toEqual({ ok: true });
    expect(sendSubtitleText).toHaveBeenCalledWith("こんにちは");
  });

  it("passes subtitle style options to the overlay window", async () => {
    const sendSubtitleText = vi.fn();
    const handler = createSubtitleWindowUpdateHandler({ sendSubtitleText });

    await expect(handler({ text: "こんにちは", style: { fontScale: "large" } })).resolves.toEqual({ ok: true });
    expect(sendSubtitleText).toHaveBeenCalledWith("こんにちは", { fontScale: "large" });
  });

  it("normalizes missing text to an empty subtitle", async () => {
    const sendSubtitleText = vi.fn();
    const handler = createSubtitleWindowUpdateHandler({ sendSubtitleText });

    await handler({});
    expect(sendSubtitleText).toHaveBeenCalledWith("");
  });
});
