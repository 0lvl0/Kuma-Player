import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { NasDownloadEnqueueInput, NasDownloadJob } from "../../shared/nasDownload";
import { api } from "../api/client";

export function nasDownloadError(prefix: string, error: unknown): string {
  const detail = error instanceof Error ? error.message.replace(
    /^Error invoking remote method '[^']+':\s*(?:[\w.]*Error:\s*)?/, "",
  ) : "请稍后重试。";
  return `${prefix}：${detail}`;
}

/** A failed read keeps the last snapshot until the user retries. */
export function useNasDownloadJobs(enabled: boolean, serviceUrl: string) {
  const [jobs, setJobs] = useState<NasDownloadJob[] | null>(null);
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
    setJobs(null);
    setError(null);
    setRefreshing(false);
    pending.current.clear();
    setBusyIds([]);
    return () => { generation.current++; listing.current = null; deferred.current = false; };
  }, [enabled, serviceUrl]);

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
      setJobs(request.updates.size
        ? [...request.updates.values(), ...result.filter(row => !request.updates.has(row.id))] : result);
      if (!request.changed) setError(null);
    }).catch(cause => {
      if (listing.current === request) setError(previous => request.changed && previous
        ? previous : nasDownloadError("读取 NAS 下载任务失败", cause));
    }).finally(() => {
      if (listing.current === request) {
        listing.current = null;
        setRefreshing(false);
      }
    });
    return () => { listing.current = null; };
  }, [enabled, serviceUrl, attempt]);

  useEffect(() => {
    if (!enabled || refreshing || busyIds.length || error ||
      !jobs?.some(job => ["queued", "preparing", "downloading", "verifying", "scan_pending"].includes(job.state))) return;
    const timer = setTimeout(() => setAttempt(value => value + 1), 3000);
    return () => clearTimeout(timer);
  }, [enabled, refreshing, busyIds, error, jobs]);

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
      setJobs((previous) => [result, ...(previous ?? []).filter((job) => job.id !== result.id)]);
      return result;
    } catch (cause) {
      if (generation.current === version) setError(nasDownloadError(kind === "enqueue" ? "提交 NAS 下载失败" : "更新 NAS 下载任务失败", cause));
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
  }, [enabled]);

  return { jobs, error, refreshing, busyIds, perform, refresh: () => setAttempt((value) => value + 1) };
}
