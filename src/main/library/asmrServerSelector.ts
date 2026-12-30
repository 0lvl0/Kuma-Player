import { asmrServers, type AsmrServerLatency } from "../../shared/asmrServers.js";
import { fetchKikoeruWorksPage } from "./kikoeruClient.js";

interface AsmrServerSelectorOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const probeCacheMs = 30_000;
const allowedOrigins = new Set<string>(asmrServers.map(({ serverUrl }) => serverUrl));

/** Anonymous API response latency, independent of accounts and active library state. */
export class AsmrServerSelector {
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly anonymousFetch: typeof fetch;
  private cached: { checkedAt: number; results: AsmrServerLatency[] } | null = null;
  private pending: Promise<AsmrServerLatency[]> | null = null;

  constructor({ fetchImpl = fetch, now = Date.now, timeoutMs = 4_000 }: AsmrServerSelectorOptions = {}) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error("ASMR 节点探测超时设置无效。");
    this.now = now;
    this.timeoutMs = timeoutMs;
    this.anonymousFetch = async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (!allowedOrigins.has(url.origin) || url.pathname !== "/api/works" || url.username || url.password) {
        throw new Error("ASMR 节点探测地址不在允许列表内。");
      }
      const headers = new Headers(init?.headers);
      headers.delete("Authorization");
      headers.delete("Cookie");
      const response = await fetchImpl(url.toString(), {
        ...init,
        method: "GET",
        headers,
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      });
      // Native fetch rejects redirects in error mode; also reject adapters that followed one.
      if (response.redirected) throw new Error("ASMR 节点探测不接受重定向。");
      return response;
    };
  }

  probeAll(force = false): Promise<AsmrServerLatency[]> {
    if (this.pending) return this.pending.then(copyResults);
    const age = this.cached ? this.now() - this.cached.checkedAt : Infinity;
    if (!force && this.cached && age >= 0 && age < probeCacheMs) {
      return Promise.resolve(copyResults(this.cached.results));
    }

    const round = Promise.all(asmrServers.map(({ serverUrl }) => this.probe(serverUrl)))
      .then((results) => {
        this.cached = { checkedAt: this.now(), results };
        return results;
      })
      .finally(() => { if (this.pending === round) this.pending = null; });
    this.pending = round;
    return round.then(copyResults);
  }

  async rankedServers(preferredUrl?: string): Promise<string[]> {
    const results = await this.probeAll();
    return results
      .filter((result) => result.status === "online" && result.latencyMs !== null)
      .sort((left, right) => left.latencyMs! - right.latencyMs!
        || Number(right.serverUrl === preferredUrl) - Number(left.serverUrl === preferredUrl))
      .map(({ serverUrl }) => serverUrl);
  }

  private async probe(serverUrl: string): Promise<AsmrServerLatency> {
    const startedAt = this.now();
    try {
      // A readable works response confirms an actual API, rather than a fast HTML landing page.
      await fetchKikoeruWorksPage(serverUrl, { page: 1, pageSize: 1 }, {
        fetchImpl: this.anonymousFetch,
        timeoutMs: this.timeoutMs,
      });
      const completedAt = this.now();
      return { serverUrl, status: "online", latencyMs: Math.max(0, Math.round(completedAt - startedAt)), checkedAt: new Date(completedAt).toISOString() };
    } catch {
      return { serverUrl, status: "offline", latencyMs: null, checkedAt: new Date(this.now()).toISOString() };
    }
  }
}

function copyResults(results: AsmrServerLatency[]): AsmrServerLatency[] {
  return results.map((result) => ({ ...result }));
}
