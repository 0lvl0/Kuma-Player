import { HardDrive, Trash } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import {
  MAX_MEDIA_CACHE_GIB,
  MEDIA_CACHE_GIB,
  MIN_MEDIA_CACHE_GIB,
  type MediaCacheStats,
} from "../../shared/mediaCache";
import { api } from "../api/client";
import { useNumberPreference } from "../hooks/useNumberPreference";
import { SettingsHelp } from "./SettingsHelp";

const limitValidationMessage = `缓存上限必须是 ${MIN_MEDIA_CACHE_GIB}–${MAX_MEDIA_CACHE_GIB} GB 的整数。`;

function formatCacheBytes(bytes: number): string {
  if (bytes >= MEDIA_CACHE_GIB) return `${Number((bytes / MEDIA_CACHE_GIB).toFixed(1))} GB`;
  if (bytes >= 1024 ** 2) return `${Number((bytes / 1024 ** 2).toFixed(1))} MB`;
  if (bytes >= 1024) return `${Number((bytes / 1024).toFixed(1))} KB`;
  return `${bytes} B`;
}

function failureMessage(prefix: string, error: unknown): string {
  const detail = error instanceof Error ? error.message.replace(
    /^Error invoking remote method '[^']+':\s*(?:[\w.]*Error:\s*)?/, "",
  ) : "请稍后重试。";
  return `${prefix}：${detail}`;
}

export function MediaCacheSettings({ onSaveError, onSaved }: {
  onSaveError?: (message: string) => void;
  onSaved?: () => void;
}) {
  const [stats, setStats] = useState<MediaCacheStats | null>(null);
  const requestId = useRef(0);
  const lastApplied = useRef(0);
  const editId = useRef(0);
  const [failedLimit, setFailedLimit] = useState<number | null>(null);
  const [busy, setBusy] = useState<"loading" | "save" | "clear" | null>("loading");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [clearRecovery, setClearRecovery] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setBusy("loading");
    setError(null);
    void (async () => {
      try {
        const result = await api.invoke<MediaCacheStats>(channels.mediaCacheStats);
        if (cancelled) return;
        setStats(result);
      } catch (cause) {
        if (!cancelled) setError(failureMessage("读取缓存用量失败", cause));
      } finally {
        if (!cancelled) setBusy(null);
      }
    })();
    return () => { cancelled = true; };
  }, [loadAttempt]);

  const saveLimit = async (gb: number) => {
    const maxBytes = gb * MEDIA_CACHE_GIB;
    if (busy !== "save" && maxBytes === stats?.maxBytes) return;
    const id = ++requestId.current;
    const edit = editId.current;
    setBusy("save");
    setMessage(null);
    setError(null);
    setFailedLimit(null);
    try {
      const result = await api.invoke<MediaCacheStats>(channels.mediaCacheSetLimit, { maxBytes });
      if (id > lastApplied.current) {
        lastApplied.current = id;
        setStats(result);
      }
      if (edit === editId.current && id === requestId.current) {
        if (onSaved) onSaved();
        else setMessage("缓存上限已保存。");
      }
    } catch (cause) {
      if (id !== requestId.current) return;
      const message = failureMessage("保存缓存上限失败", cause);
      onSaveError?.(message);
      if (edit !== editId.current) return;
      setFailedLimit(gb);
      setError(message);
    } finally {
      if (id === requestId.current) setBusy(null);
    }
  };

  // 缩小容量会触发回收，不能在用户输入 100 的第一个数字时就把上限降到 1 GB。
  const limit = useNumberPreference(stats ? stats.maxBytes / MEDIA_CACHE_GIB : undefined, saveLimit, () => {
    editId.current++;
    setFailedLimit(null);
    setMessage(null);
    setError(null);
  });

  const clearCache = async () => {
    if (busy || !stats) return;
    setBusy("clear");
    setMessage(null);
    setError(null);
    try {
      const result = clearRecovery && stats.recoveryBytes
        ? await api.invoke<MediaCacheStats>(channels.mediaCacheClear, { includeRecovery: true })
        : await api.invoke<MediaCacheStats>(channels.mediaCacheClear);
      setStats(result);
      setClearRecovery(false);
      setMessage("已清理临时缓存。");
    } catch (cause) {
      setError(failureMessage("清空临时缓存失败", cause));
    } finally {
      setBusy(null);
    }
  };

  const usage = stats ? `已用 ${formatCacheBytes(stats.usedBytes)} / 上限 ${formatCacheBytes(stats.maxBytes)}` : null;
  const limitHint = `可设置 ${MIN_MEDIA_CACHE_GIB}–${MAX_MEDIA_CACHE_GIB} GB。按回车或移开焦点后自动保存。`;

  return (
    <form className="settings-card settings-connection-card settings-media-cache" aria-labelledby="media-cache-heading" onSubmit={event => event.preventDefault()}>
      <div className="settings-connection-row">
        <div>
          <div className="settings-service-heading">
            <h2 className="settings-card-title" id="media-cache-heading">
              <HardDrive aria-hidden="true" size={20} weight="duotone" />
              媒体缓存
            </h2>
            <SettingsHelp label="了解媒体缓存">
              在本机缓存远程音视频。空间不足时优先清理较久未播放的内容。{limitHint}
              {window.dlsitePlayer?.isTauri && "封面缓存单独计算，最多 256 MiB。清空临时缓存时会一并清除。"}
            </SettingsHelp>
          </div>
          {busy === "save" ? <span role="status">正在更新缓存上限…</span>
            : message && <span className="media-cache-feedback" role="status">{message}</span>}
        </div>
        <div className="media-cache-usage" aria-live="polite">
          <span>{usage ?? (busy === "loading" ? "正在读取缓存用量…" : "缓存用量暂不可用")}</span>
          {stats && <progress aria-label="媒体缓存用量" aria-valuetext={usage!}
            max={stats.maxBytes} value={Math.min(stats.usedBytes, stats.maxBytes)} />}
        </div>
        <div className="settings-inline-controls">
          <label>
            <span>缓存上限（GB）</span>
            <input type="number" name="mediaCacheLimitGb" min={MIN_MEDIA_CACHE_GIB} max={MAX_MEDIA_CACHE_GIB}
              step="1" required {...limit} disabled={!stats || busy === "clear"} aria-describedby="media-cache-limit-hint" />
          </label>
          <button className="settings-secondary-button media-cache-clear" type="button" aria-label="清空临时缓存"
            disabled={!stats || busy !== null} onClick={() => void clearCache()}>
            <Trash aria-hidden="true" size={17} />
            {busy === "clear" ? "正在清空…" : "清空临时缓存"}
          </button>
        </div>
      </div>
      {!!stats?.recoveryBytes && <label className="media-cache-recovery">
        <input type="checkbox" checked={clearRecovery} disabled={busy !== null}
          onChange={event => setClearRecovery(event.target.checked)} />
        清空时一并删除已隔离的旧缓存（另占 {formatCacheBytes(stats.recoveryBytes)}）
      </label>}
      <span className="visually-hidden" id="media-cache-limit-hint">{limitHint}</span>
      {limit["aria-invalid"] && <p className="media-cache-error" role="alert">{limitValidationMessage}</p>}
      {error && <p className="media-cache-error" role="alert">{error}</p>}
      {failedLimit !== null && <button type="button" className="settings-secondary-button"
        disabled={busy !== null} onClick={() => void saveLimit(failedLimit)}>重试保存上限</button>}
      {stats === null && busy === null ? (
        <button className="settings-secondary-button media-cache-retry" type="button" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>重新读取</button>
      ) : null}
    </form>
  );
}
