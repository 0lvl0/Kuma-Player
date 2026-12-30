/** Fixed ASMR API nodes; latency probes never accept arbitrary destinations. */
export const asmrServers = [
  { name: "ASMR.ONE", serverUrl: "https://api.asmr.one" },
  { name: "ASMR-100", serverUrl: "https://api.asmr-100.com" },
  { name: "ASMR-200（默认）", serverUrl: "https://api.asmr-200.com" },
  { name: "ASMR-300", serverUrl: "https://api.asmr-300.com" },
] as const;

export interface AsmrServerLatency {
  serverUrl: string;
  latencyMs: number | null;
  status: "online" | "offline";
  checkedAt: string;
}

export const asmrAutoSelectSettingKey = "asmr.autoSelectLowestLatency";
