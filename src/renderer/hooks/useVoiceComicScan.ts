import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { VoiceComicScanResult, VoiceComicScanStatus } from "../../shared/voiceComics";
import { api } from "../api/client";

const scanKey = ["voice-comic", "scan-status"] as const;

export function useVoiceComicScan(available: boolean, visible: boolean, onComplete: () => void, updating = false) {
  const queryClient = useQueryClient();
  const [submitting, setSubmitting] = useState(false);
  const [submitIssue, setSubmitIssue] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);
  const submission = useRef<symbol | null>(null);
  const previousStatus = useRef<VoiceComicScanStatus | undefined>(undefined);
  const enabled = available && visible;
  const status = useQuery({
    queryKey: scanKey,
    enabled,
    retry: false,
    refetchOnWindowFocus: true,
    // WebKit can mark an occluded desktop window as hidden. Finish monitoring
    // the current scan while its catalog is selected. No polling when idle.
    refetchIntervalInBackground: true,
    refetchInterval: ({ state }) => {
      if (!state.data?.running) return false;
      return state.status === "error" ? 10_000 : 2000;
    },
    queryFn: () => api.invoke<VoiceComicScanStatus | null>(channels.voiceComicGetScanStatus),
  });
  const current = status.data;
  const running = current?.running === true;
  const scanUnavailable = current === null && !status.isError;
  const disabled = submitting || status.isPending || running || scanUnavailable;
  const emptyScan = !disabled && !status.isError && current?.lastError ? current.emptyScan : undefined;

  useEffect(() => {
    // Switching credentials clears the catalog. A late response from that
    // connection must not trigger a scan refresh on the replacement source.
    if (!available) {
      previousStatus.current = undefined;
      submission.current = null;
      setSubmitting(false);
      setSubmitIssue(null);
      setCompleted(false);
      return;
    }
    if (scanUnavailable) {
      setCompleted(false);
      setSubmitIssue(null);
    }
    if (!current) return;
    const previous = previousStatus.current;
    previousStatus.current = current;
    if (running || current.lastError) setCompleted(false);
    if (running) setSubmitIssue(null);
    if (!running && !current.lastError && current.lastCompletedAt && previous
      && previous.lastCompletedAt !== current.lastCompletedAt) {
      setCompleted(true);
      setSubmitIssue(null);
      onComplete();
    } else if (previous?.running && !running && !current.lastError && !current.lastCompletedAt) {
      setSubmitIssue("NAS 扫描状态已重置，请重新扫描。");
    }
  }, [available, current, onComplete, scanUnavailable, running]);

  async function start(confirmEmpty?: string) {
    if (!enabled || submission.current || disabled) return;
    const request = submission.current = Symbol();
    setSubmitting(true);
    setSubmitIssue(null);
    setCompleted(false);
    try {
      await queryClient.cancelQueries({ queryKey: scanKey, exact: true });
      if (submission.current !== request) return;
      const result = confirmEmpty
        ? await api.invoke<VoiceComicScanResult>(channels.voiceComicStartScan, { confirmEmpty })
        : await api.invoke<VoiceComicScanResult>(channels.voiceComicStartScan);
      if (submission.current === request) queryClient.setQueryData(scanKey, result.status);
    } catch {
      if (submission.current !== request) return;
      setSubmitIssue(confirmEmpty ? "未能确认清空，请核对最新扫描状态或重新扫描。" : "无法提交 NAS 扫描，请确认连接后重试。");
      // A lost reply can still mean the NAS accepted the request. Read its state
      // without submitting another scan.
      void queryClient.invalidateQueries({ queryKey: scanKey, exact: true });
    } finally {
      if (submission.current === request) {
        submission.current = null;
        setSubmitting(false);
      }
    }
  }

  return available ? {
    start: () => start(),
    emptyScan: emptyScan ? { ...emptyScan, confirm: () => start(emptyScan.id) } : undefined,
    disabled,
    scanUnavailable,
    message: submitting ? "正在提交扫描…" : running ? "正在扫描 NAS 目录…" : completed && !scanUnavailable
      ? updating ? "NAS 目录扫描已完成，正在更新作品列表…" : "NAS 目录扫描已完成。" : null,
    error: scanUnavailable || submitting ? null : submitIssue ?? (status.isError ? "暂时无法读取扫描状态，请检查连接后重试。"
      : emptyScan ? `未发现作品，已保留原有 ${emptyScan.workCount} 部作品。请检查 NAS 挂载和目录后重新扫描。`
      : current?.lastError ? "NAS 目录扫描未完成，原列表已保留。请检查作品目录后重试。" : null),
  } : undefined;
}
