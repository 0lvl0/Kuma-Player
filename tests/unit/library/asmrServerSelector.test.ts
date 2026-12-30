import { afterEach, describe, expect, it, vi } from "vitest";
import { AsmrServerSelector } from "../../../src/main/library/asmrServerSelector";
import { asmrServers } from "../../../src/shared/asmrServers";

const emptyWorks = { works: [], pagination: { currentPage: 1, pageSize: 1, totalCount: 0 } };
const worksResponse = () => Response.json(emptyWorks);

afterEach(() => vi.useRealTimers());

describe("ASMR server latency selection", () => {
  it("probes only the fixed API nodes anonymously and measures validated response time", async () => {
    let now = 1_000;
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      await Promise.resolve();
      now = 1_025;
      return worksResponse();
    });
    const selector = new AsmrServerSelector({ fetchImpl, now: () => now });

    const results = await selector.probeAll();

    expect(results).toEqual(asmrServers.map(({ serverUrl }) => ({
      serverUrl, status: "online", latencyMs: 25, checkedAt: new Date(1_025).toISOString(),
    })));
    expect(fetchImpl).toHaveBeenCalledTimes(asmrServers.length);
    for (const [input, init] of fetchImpl.mock.calls) {
      const url = new URL(String(input));
      expect(asmrServers.map((server) => server.serverUrl)).toContain(url.origin);
      expect(url.pathname).toBe("/api/works");
      expect(url.searchParams.get("pageSize")).toBe("1");
      expect(init).toMatchObject({ method: "GET", redirect: "error", credentials: "omit", cache: "no-store" });
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
      expect(new Headers(init?.headers).has("Cookie")).toBe(false);
    }
  });

  it("rejects HTML, wrong JSON schemas and redirects without failing the whole round", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("<html>landing page</html>"))
      .mockResolvedValueOnce(Response.json({ message: "not a works API" }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://evil.test" } }))
      .mockResolvedValueOnce(worksResponse());
    const selector = new AsmrServerSelector({ fetchImpl });

    const results = await selector.probeAll();

    expect(results.slice(0, 3)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "offline", latencyMs: null }),
    ]));
    expect(results.map(({ status }) => status)).toEqual(["offline", "offline", "offline", "online"]);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("rejects a fetch adapter that silently followed a redirect", async () => {
    const response = worksResponse();
    Object.defineProperty(response, "redirected", { value: true });
    const selector = new AsmrServerSelector({ fetchImpl: vi.fn().mockResolvedValue(response) });
    expect((await selector.probeAll()).every(({ status }) => status === "offline")).toBe(true);
  });

  it("bounds all probes concurrently even if fetch never settles after abort", async () => {
    vi.useFakeTimers();
    const fetchImpl = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const selector = new AsmrServerSelector({ fetchImpl, timeoutMs: 4_000 });
    const results = selector.probeAll();
    expect(fetchImpl).toHaveBeenCalledTimes(asmrServers.length);

    await vi.advanceTimersByTimeAsync(4_000);

    expect((await results).every(({ status, latencyMs }) => status === "offline" && latencyMs === null)).toBe(true);
    expect(fetchImpl.mock.calls.every(([, init]) => init?.signal?.aborted)).toBe(true);
    expect(await selector.rankedServers(asmrServers[0].serverUrl)).toEqual([]);
  });

  it("merges simultaneous and forced refreshes into one in-flight round", async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => { finish = resolve; });
    const fetchImpl = vi.fn<typeof fetch>(async () => { await ready; return worksResponse(); });
    const selector = new AsmrServerSelector({ fetchImpl });
    const first = selector.probeAll();
    const second = selector.probeAll();
    const forced = selector.probeAll(true);
    expect(fetchImpl).toHaveBeenCalledTimes(asmrServers.length);
    finish();
    expect(await first).toEqual(await second);
    expect(await forced).toHaveLength(asmrServers.length);
  });

  it("caches for 30 seconds, isolates returned values, and supports forced refresh", async () => {
    let now = 1_000;
    const fetchImpl = vi.fn<typeof fetch>(async () => worksResponse());
    const selector = new AsmrServerSelector({ fetchImpl, now: () => now });
    const first = await selector.probeAll();
    first[0].status = "offline";
    now += 29_999;
    expect((await selector.probeAll())[0].status).toBe("online");
    expect(fetchImpl).toHaveBeenCalledTimes(asmrServers.length);
    now += 1;
    await selector.probeAll();
    expect(fetchImpl).toHaveBeenCalledTimes(asmrServers.length * 2);
    await selector.probeAll(true);
    expect(fetchImpl).toHaveBeenCalledTimes(asmrServers.length * 3);
  });

  it("ranks by measured latency and uses the preferred node only for ties", async () => {
    vi.useFakeTimers();
    const delays = [60, 20, 20, 40];
    const fetchImpl = vi.fn<typeof fetch>((input) => new Promise((resolve) => {
      const index = asmrServers.findIndex(({ serverUrl }) => String(input).startsWith(serverUrl + "/"));
      setTimeout(() => resolve(worksResponse()), delays[index]);
    }));
    const selector = new AsmrServerSelector({ fetchImpl });
    const ranked = selector.rankedServers(asmrServers[2].serverUrl);
    await vi.advanceTimersByTimeAsync(60);
    expect(await ranked).toEqual([asmrServers[2], asmrServers[1], asmrServers[3], asmrServers[0]].map(({ serverUrl }) => serverUrl));
  });

  it("keeps unavailable nodes out of ranking instead of choosing an arbitrary fallback", async () => {
    const selector = new AsmrServerSelector({ fetchImpl: vi.fn().mockRejectedValue(new Error("offline")) });
    expect(await selector.rankedServers("https://untrusted.test")).toEqual([]);
  });
});
