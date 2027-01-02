import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { channels } from "../../main/ipc/channels";
import { voiceComicEnabledSettingKey, voiceComicMetadataKey, type LocalComicIndex } from "../../shared/voiceComics";
import { api } from "../api/client";
import { readPreference, rememberPreference } from "../uiPreferences";

const rootsKey = ["voice-comic", "local-roots"] as const;
const sourceKey = "voiceComic.source";
const empty: LocalComicIndex = { roots: [], workCount: 0 };
const readable = { networkMode: "always", staleTime: Infinity, retry: false } as const;

// React Query can start online before the first connection event. A device
// that launches in airplane mode must not spend its metadata retry budget.
function observeNetwork(changed: () => void) {
  const unsubscribe = onlineManager.subscribe(changed);
  window.addEventListener("online", changed);
  window.addEventListener("offline", changed);
  return () => {
    unsubscribe();
    window.removeEventListener("online", changed);
    window.removeEventListener("offline", changed);
  };
}

function index(value: LocalComicIndex) {
  if (!Array.isArray(value?.roots) || !Number.isSafeInteger(value.workCount)) {
    throw new Error("本地音声漫画目录读取失败，请重新扫描。");
  }
  return value;
}

export function useLocalComicFolders(enabled: boolean, showCatalog: boolean) {
  const client = useQueryClient();
  const supported = window.dlsitePlayer?.supportsLocalComics === true;
  const [preferred, setPreferred] = useState(() => readPreference(sourceKey) === "local");
  // An empty tab belongs to this visit. Keep the last usable library on disk.
  const [previewLocal, setPreviewLocal] = useState<boolean>();
  useEffect(() => { if (!showCatalog) setPreviewLocal(undefined); }, [showCatalog]);
  const [pending, setPending] = useState(false);
  const running = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!message) return;
    const timer = window.setTimeout(() => setMessage(null), 3500);
    return () => window.clearTimeout(timer);
  }, [message]);
  const roots = useQuery({
    ...readable, enabled: supported && enabled, queryKey: rootsKey,
    queryFn: async () => index(await api.invoke<LocalComicIndex>(channels.voiceComicLocalRoots)),
  });
  const metadata = useQuery({
    ...readable, enabled: supported, queryKey: [voiceComicMetadataKey],
    queryFn: async () => await api.invoke(channels.settingsGet, voiceComicMetadataKey) !== false,
  });
  const select = useCallback((local: boolean, preview = false) => {
    setPreviewLocal(preview ? local : undefined);
    if (!preview) {
      setPreferred(local);
      rememberPreference(sourceKey, local ? "local" : "nas");
    }
    setError(null);
    setMessage(null);
  }, []);
  const setOnlineMetadata = async (allow: boolean) => {
    if (running.current) return;
    running.current = true;
    setPending(true);
    setError(null);
    try {
      await api.invoke(channels.settingsUpdate, { key: voiceComicMetadataKey, value: allow });
      await client.cancelQueries({ queryKey: [voiceComicMetadataKey] });
      client.setQueryData([voiceComicMetadataKey], allow);
      setMessage(null);
    } catch {
      setError("无法保存漫画资料补全设置，请重试。");
    } finally {
      running.current = false;
      setPending(false);
    }
  };

  const update = async (action: "add" | "rescan" | "remove", rootId?: number) => {
    if (!supported || running.current) return false;
    running.current = true;
    setPending(true);
    setError(null);
    setMessage(null);
    try {
      // Only the native picker grants access. The renderer never sends a path.
      const result = action === "add"
        ? await api.invoke<LocalComicIndex | { cancelled: true }>(channels.voiceComicAddLocalFolder)
        : await api.invoke<LocalComicIndex>(action === "remove" ? channels.voiceComicLocalRemove
          : channels.voiceComicLocalRescan, rootId === undefined ? {} : { rootId });
      if (result && "cancelled" in result) return false;
      const saved = index(result);
      await client.cancelQueries({ queryKey: rootsKey });
      client.setQueryData(rootsKey, saved);
      if (!enabled && action === "add") {
        try {
          await api.invoke(channels.settingsUpdate, { key: voiceComicEnabledSettingKey, value: true });
        } catch {
          throw new Error("文件夹已添加，请在设置中开启音声漫画，无需重复导入。");
        }
        client.setQueryData([voiceComicEnabledSettingKey], true);
      }
      if (action === "add") select(true);
      setRevision(n => n + 1);
      if (action === "remove") setMessage("已移除文件夹");
      if (action === "rescan") setMessage("重新扫描完成");
      return true;
    } catch (failure) {
      // Scanning several roots can succeed for some even if a drive is offline.
      if (action === "rescan") {
        await roots.refetch();
        setRevision(n => n + 1);
      }
      const text = failure instanceof Error ? failure.message : String(failure ?? "");
      setError(text || "本地音声漫画操作失败，请检查文件夹权限后重试。");
      return false;
    } finally {
      running.current = false;
      setPending(false);
    }
  };
  return {
    supported, preferred, previewLocal, select, revision, pending, update, message, setMessage,
    error: error ?? (roots.isError ? "无法读取本地音声漫画目录。" : metadata.isError ? "无法读取漫画资料补全设置。" : null),
    index: roots.data ?? empty, loading: roots.isLoading,
    onlineMetadata: metadata.data === true, setOnlineMetadata,
  };
}

// Fetch by product code only. Local works are immediately usable, including
// when offline. The backend caches hits and backs off after a failed lookup.
export function useLocalComicMetadata(
  enabled: boolean, revision: number, refresh: () => Promise<void>, notify: (message: string) => void,
) {
  const online = useSyncExternalStore(observeNetwork, () => navigator.onLine !== false && onlineManager.isOnline());
  const [request, setRequest] = useState(0);
  const manual = useRef(false);
  const reload = useEffectEvent(refresh);
  useEffect(() => {
    if (!enabled || !online) {
      manual.current = false;
      return;
    }
    let cancelled = false;
    let timer: number;
    let count = 0;
    const done = (text: string) => {
      if (cancelled || !manual.current) return;
      manual.current = false;
      notify(text);
    };
    async function next() {
      try {
        const result = await api.invoke<{ updated: number; more: boolean }>(channels.voiceComicLocalEnrich);
        if (cancelled) return;
        count += result.updated;
        if (result.updated > 0) await reload();
        if (!cancelled && result.more) timer = window.setTimeout(next, 500);
        else done(count ? "作品资料已更新" : "本次没有新资料，已保留现有信息");
      } catch {
        done("暂时无法补全资料，已保留现有信息");
      }
    }
    timer = window.setTimeout(next, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [enabled, online, revision, request, notify]);
  return () => {
    if (!online) return notify("当前离线，联网后会自动补全资料");
    manual.current = true;
    notify("正在检查作品资料…");
    setRequest(n => n + 1);
  };
}
