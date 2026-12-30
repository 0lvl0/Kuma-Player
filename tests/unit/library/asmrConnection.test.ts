import { describe, expect, it, vi } from "vitest";
import { createAsmrConnectionHandler } from "../../../src/main/library/asmrConnection";
import { KikoeruIpcError, type KikoeruConnectPayload, type KikoeruConnectionContext } from "../../../src/main/ipc/kikoeruHandlers";

const originalUrl = "https://api.asmr-200.com";
const fastestUrl = "https://api.asmr-100.com";
const secondUrl = "https://api.asmr-300.com";

function setup({ autoSelect = true, candidates = [fastestUrl, secondUrl] }: {
  autoSelect?: boolean;
  candidates?: string[];
} = {}) {
  const result = { root: { id: 7, path: fastestUrl } };
  const rankedServers = vi.fn(async (_preferredUrl: string) => candidates);
  const connect = vi.fn<(
    payload: KikoeruConnectPayload,
    context?: KikoeruConnectionContext,
  ) => Promise<typeof result>>().mockResolvedValue(result);
  const handler = createAsmrConnectionHandler({
    autoSelectEnabled: () => autoSelect,
    rankedServers,
    connect,
  });
  return { handler, connect, rankedServers, result };
}

describe("ASMR automatic connection selection", () => {
  it("does not probe or rewrite the selected ASMR node when automatic selection is off", async () => {
    const { handler, connect, rankedServers, result } = setup({ autoSelect: false });
    const payload = { serverUrl: originalUrl, rootId: 7 };

    expect(await handler(payload)).toBe(result);

    expect(rankedServers).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledExactlyOnceWith(payload);
    expect(payload.serverUrl).toBe(originalUrl);
  });

  it("does not probe ASMR or change a self-hosted connection even when automatic selection is on", async () => {
    const { handler, connect, rankedServers } = setup();
    const payload = { serverUrl: "https://my-nas.test", rootId: 9, username: "nas-user", password: "test-only" };

    await handler(payload);

    expect(rankedServers).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledExactlyOnceWith(payload);
  });

  it("uses the fastest node while preserving the requested node as the account source", async () => {
    const { handler, connect, rankedServers, result } = setup();
    const payload = { serverUrl: originalUrl, rootId: 7, username: "listener", password: "test-only" };

    expect(await handler(payload)).toBe(result);

    expect(rankedServers).toHaveBeenCalledExactlyOnceWith(originalUrl);
    expect(connect).toHaveBeenCalledExactlyOnceWith(
      { ...payload, serverUrl: fastestUrl },
      { asmrAccountSourceUrl: originalUrl },
    );
    expect(payload.serverUrl).toBe(originalUrl);
  });

  it("normalizes a website address before selecting the account source", async () => {
    const { handler, connect, rankedServers } = setup();

    await handler({ serverUrl: "https://asmr.one/", rootId: 7 });

    expect(rankedServers).toHaveBeenCalledExactlyOnceWith(originalUrl);
    expect(connect).toHaveBeenCalledExactlyOnceWith(
      { serverUrl: fastestUrl, rootId: 7 },
      { asmrAccountSourceUrl: originalUrl },
    );
  });

  it("tries the next ranked node after an offline failure without changing the account source", async () => {
    const { handler, connect, result } = setup();
    connect.mockRejectedValueOnce(new KikoeruIpcError("offline", "节点暂时不可达"));

    expect(await handler({ serverUrl: originalUrl, rootId: 7 })).toBe(result);

    expect(connect.mock.calls).toEqual([
      [{ serverUrl: fastestUrl, rootId: 7 }, { asmrAccountSourceUrl: originalUrl }],
      [{ serverUrl: secondUrl, rootId: 7 }, { asmrAccountSourceUrl: originalUrl }],
    ]);
  });

  it("stops at an authentication failure instead of submitting a password to every node", async () => {
    const { handler, connect } = setup();
    const failure = new KikoeruIpcError("auth_required", "用户名或密码错误");
    connect.mockRejectedValue(failure);
    const payload = { serverUrl: originalUrl, rootId: 7, username: "listener", password: "test-only" };

    await expect(handler(payload)).rejects.toBe(failure);

    expect(connect).toHaveBeenCalledExactlyOnceWith(
      { ...payload, serverUrl: fastestUrl },
      { asmrAccountSourceUrl: originalUrl },
    );
    expect(payload).toEqual({ serverUrl: originalUrl, rootId: 7, username: "listener", password: "test-only" });
  });

  it("still tries the requested address when every latency probe failed", async () => {
    const { handler, connect, result } = setup({ candidates: [] });

    expect(await handler({ serverUrl: originalUrl, rootId: 7 })).toBe(result);

    expect(connect).toHaveBeenCalledExactlyOnceWith(
      { serverUrl: originalUrl, rootId: 7 },
      { asmrAccountSourceUrl: originalUrl },
    );
  });

  it("rejects the final connection failure while leaving the requested root and payload unchanged", async () => {
    const { handler, connect } = setup({ candidates: [fastestUrl] });
    const failure = new KikoeruIpcError("offline", "全部节点不可达");
    connect.mockRejectedValue(failure);
    const currentRoot = { id: 7, path: originalUrl, status: "available" };
    const payload = Object.freeze({ serverUrl: currentRoot.path, rootId: currentRoot.id });

    await expect(handler(payload)).rejects.toBe(failure);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenLastCalledWith(payload, { asmrAccountSourceUrl: originalUrl });
    expect(currentRoot).toEqual({ id: 7, path: originalUrl, status: "available" });
    expect(payload).toEqual({ serverUrl: originalUrl, rootId: 7 });
  });

  it("ignores unexpected probe destinations and does not retry duplicate nodes", async () => {
    const { handler, connect } = setup({ candidates: ["https://unrelated.test", fastestUrl, fastestUrl, originalUrl] });
    connect.mockRejectedValue(new KikoeruIpcError("offline", "不可达"));

    await expect(handler({ serverUrl: originalUrl })).rejects.toThrow("不可达");

    expect(connect.mock.calls.map(([payload]) => payload.serverUrl)).toEqual([fastestUrl, originalUrl]);
  });
});
