import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { NasDownloadConfig, NasDownloadEnqueueInput, NasDownloadJob } from "../../shared/nasDownload";
import { nasDownloadTargetKey } from "./nasJobStatus";
import { api } from "../api/client";

export function nasDownloadError(prefix: string, error: unknown): string {
  const detail = error instanceof Error ? error.message.replace(
    /^Error invoking remote method '[^']+':\s*(?:[\w.]*Error:\s*)?/, "",
  ) : "请稍后重试。";
  return `${prefix}：${detail}`;
}

function nextPollMs(job: NasDownloadJob): number {
  if (["queued", "preparing", "downloading", "verifying"].includes(job.state)) return 3000;
  if (job.state !== "failed" && job.state !== "scan_pending") return Infinity;
  if (job.retryInSeconds === null) return Infinity;
  // Legacy services don't distinguish temporary failures from manual retries.
  if (job.retryInSeconds === undefined) return job.state === "failed" || job.error ? 60_000 : 3000;
  return Math.max(3000, Math.min(job.retryInSeconds, 300) * 1000);
}

/** A failed read keeps the last snapshot until the user retries. */
export function useNasJobController(enabled: boolean, targetKey: string, following?: ReadonlySet<string>) {
  const [snapshot, setSnapshot] = useState<{ key: string; rows: NasDownloadJob[] } | null>(null);
  const jobs = enabled && snapshot?.key === targetKey ? snapshot.rows : null;
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [busyIds, setBusyIds] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const listing = useRef<{ changed: boolean; updates: Map<string, NasDownloadJob> } | null>(null);
  const deferred = useRef(false);
  const pending = useRef(new Set<string>());

  // Discard the old server's rows and actions before the new selection is painted.
  useLayoutEffect(() => {
    setSnapshot(null);
    setError(null);
    setRefreshing(false);
    pending.current.clear();
    setBusyIds([]);
    return () => { generation.current++; listing.current = null; deferred.current = false; };
  }, [enabled, targetKey]);

  useEffect(() => {
    if (!enabled) return;
    if (pending.current.size) { deferred.current = true; return; }
    const request = { changed: false, updates: new Map<string,NasDownloadJob>() };
    listing.current = request;
    setRefreshing(true);
    void api.invoke<NasDownloadJob[]>(channels.nasDownloadJobs).then(result => {
      if (listing.current !== request) return;
      // A late initial read can still supply all the unrelated jobs. Rows
      // updated after the read began always win over the older snapshot.
      setSnapshot({ key: targetKey, rows: request.updates.size
        ? [...request.updates.values(), ...result.filter(row => !request.updates.has(row.id))] : result });
      if (!request.changed) setError(null);
    }).catch(cause => {
      if (listing.current === request) setError(previous => request.changed && previous
        ? previous : nasDownloadError("读取自建库下载任务失败", cause));
    }).finally(() => {
      if (listing.current === request) {
        listing.current = null;
        setRefreshing(false);
      }
    });
    return () => { listing.current = null; };
  }, [enabled, targetKey, attempt]);

  useEffect(() => {
    if (!enabled || refreshing || busyIds.length || error || !jobs?.length) return;
    const delay = jobs.reduce((next, job) => following && !following.has(job.id) ? next : Math.min(next, nextPollMs(job)), Infinity);
    if (!Number.isFinite(delay)) return;
    const timer = setTimeout(() => setAttempt(value => value + 1), delay);
    return () => clearTimeout(timer);
  }, [enabled, refreshing, busyIds, error, jobs, following]);

  const perform = useCallback(async (kind: "enqueue" | "pause" | "retry", payload: NasDownloadEnqueueInput | { jobId: string }) => {
    const key = "jobId" in payload ? payload.jobId : payload.workId;
    if (!enabled || pending.current.has(key)) return null;
    const version = generation.current;
    pending.current.add(key);
    if (listing.current) listing.current.changed = true;
    setBusyIds([...pending.current]);
    setError(null);
    try {
      const channel = kind === "enqueue" ? channels.nasDownloadEnqueue : kind === "pause" ? channels.nasDownloadPause : channels.nasDownloadRetry;
      const result = await api.invoke<NasDownloadJob>(channel, payload);
      if (generation.current !== version) return null;
      listing.current?.updates.set(result.id,result);
      setSnapshot(previous => ({ key: targetKey, rows: [result, ...(previous?.key === targetKey
        ? previous.rows.filter(job => job.id !== result.id) : [])] }));
      return result;
    } catch (cause) {
      if (generation.current === version) setError(nasDownloadError(kind === "enqueue" ? "提交自建库下载失败" : "更新自建库下载任务失败", cause));
      return null;
    } finally {
      if (generation.current === version) {
        pending.current.delete(key);
        setBusyIds([...pending.current]);
        if (!pending.current.size && deferred.current) {
          deferred.current = false;
          setAttempt(previous => previous + 1);
        }
      }
    }
  }, [enabled, targetKey]);

  const refresh = useCallback(() => setAttempt(value => value + 1), []);
  return { jobs, error, refreshing, busyIds, perform, refresh };
}

// Details and settings share one reader in the app. Isolated views can still
// use the hook independently without a provider.
export const NasJobsContext = createContext<{
  key: string;
  controller: ReturnType<typeof useNasJobController>;
  watch: (config: NasDownloadConfig) => () => void;
} | null>(null);

export function useNasDownloadJobs(enabled: boolean, targetKey: string, config?: NasDownloadConfig | null) {
  const shared = useContext(NasJobsContext);
  const watch = shared?.watch;
  useLayoutEffect(() => {
    if (enabled && config && watch) return watch(config);
  }, [enabled, watch, config]);
  const local = useNasJobController(enabled && !watch, targetKey);
  if (!enabled || !shared) return local;
  return shared.key === nasDownloadTargetKey(config) ? shared.controller : { ...local, refreshing: true };
}
