import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { VoiceComicScanResult, VoiceComicScanStatus } from "../../shared/voiceComics";
import { api } from "../api/client";

const scanKey = ["voice-comic", "scan-status"] as const;

export function useVoiceComicScan(available: boolean, visible: boolean, onComplete: () => void) {
  const queryClient = useQueryClient();
  const [submitting, setSubmitting] = useState(false);
  const [submitIssue, setSubmitIssue] = useState<string | null>(null);
  const [completed, setCompleted] = useState(false);
  const submittingRef = useRef(false);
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

  useEffect(() => {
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
  }, [current, onComplete, scanUnavailable, running]);

  async function start() {
    if (!enabled || submittingRef.current || disabled) return;
    submittingRef.current = true;
    setSubmitting(true);
    setSubmitIssue(null);
    setCompleted(false);
    try {
      await queryClient.cancelQueries({ queryKey: scanKey, exact: true });
      const result = await api.invoke<VoiceComicScanResult>(channels.voiceComicStartScan);
      queryClient.setQueryData(scanKey, result.status);
    } catch {
      setSubmitIssue("无法提交 NAS 扫描，请确认连接后重试。");
      // A lost reply can still mean the NAS accepted the request. Read its state
      // without submitting another scan.
      void queryClient.invalidateQueries({ queryKey: scanKey, exact: true });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  return available ? {
    start,
    disabled,
    scanUnavailable,
    message: submitting ? "正在提交扫描…" : running ? "正在扫描 NAS 目录…" : completed && !scanUnavailable ? "NAS 目录扫描已完成。" : null,
    error: scanUnavailable ? null : submitIssue ?? (status.isError ? "暂时无法读取扫描状态，请检查连接后重试。"
      : current?.lastError ? "NAS 目录扫描未完成，原列表已保留。请检查作品目录后重试。" : null),
  } : undefined;
}
