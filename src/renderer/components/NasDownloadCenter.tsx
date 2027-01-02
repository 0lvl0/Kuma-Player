import { CheckCircle, CloudArrowDown, WarningCircle, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { channels } from "../../main/ipc/channels";
import { isNasDownloadConfigured, normalizeNasWorkId, type NasDownloadConfig, type NasDownloadJob } from "../../shared/nasDownload";
import { api } from "../api/client";
import { nasDownloadTargetKey, nasJobSummary, serverAccepted } from "../hooks/nasJobStatus";
import { NasJobsContext, useNasJobController } from "../hooks/useNasDownloadJobs";
import { readPreference, rememberPreference } from "../uiPreferences";
import { subscribeNasConnection } from "./NasSaveButton";
import "./download-notice.css";

const pendingKey = "nasDownload.tracking.v1";
type Stage = "submitted" | "waiting" | "accepted" | "saved" | "retry";
type Receipt = { target: string; id: string; stage: Stage; workId: string; missingSince?: number };
type Notice = { target: string; id: string; workId: string; status: string; detail: string; kind: "working" | "success" | "warning" };

// Persist only jobs this device submitted or explicitly retried. A server
// can list years of history and tasks belonging to other clients.
function readReceipts(): Receipt[] {
  try {
    const rows: unknown = JSON.parse(readPreference(pendingKey) || "[]");
    return Array.isArray(rows) ? rows.filter(row => typeof row?.target === "string"
      && typeof row.id === "string" && typeof row.workId === "string" && typeof row.stage === "string") : [];
  } catch { return []; }
}

export function jobFeedback(job: NasDownloadJob, native: boolean, previous: Stage): {
  stage?: Stage; notice?: Omit<Notice, "target" | "id">;
} {
  const workId = normalizeNasWorkId(job.workId) ?? job.workId;
  const summary = nasJobSummary(job, native);
  if (job.state === "exists" || job.state === "paused") return {};
  if (job.state === "failed" || (job.state === "scan_pending" && job.error && job.retryInSeconds == null)) {
    const scan = job.state === "scan_pending";
    const automatic = !scan && job.retryInSeconds != null;
    const detail = job.resubmitRequired ? "服务端找不到原任务，请回作品详情核对并重新选择文件。"
      : scan ? "入库尚未确认，请检查服务端后重试入库。"
      : automatic ? "服务端将自动重试，也可在任务中手动重试。" : "请在下载任务中检查原因并重试。";
    return {
      stage: automatic ? "retry" : undefined,
      notice: automatic && previous === "retry" ? undefined : {
        workId, status: scan ? "入库待处理" : "下载未完成", detail: `${summary}。${detail}`, kind: "warning",
      },
    };
  }
  if (job.state === "scan_pending" && native) {
    return { stage: "accepted", notice: previous === "submitted" && !job.error ? {
      workId, status: "正在核对入库", detail: "只检查入库状态，不会重复下载文件。", kind: "working",
    } : undefined };
  }
  if (job.state === "completed" || job.state === "scan_pending") {
    const stage = job.state === "scan_pending" ? "saved" : undefined;
    const uncertain = native && job.succeededFiles !== job.totalFiles;
    return { stage, notice: previous === "saved" ? undefined : {
      workId, status: uncertain ? "音视频已入库" : "已下载完成",
      detail: summary + (stage ? " · 等待入库" : ""), kind: "success",
    } };
  }
  if (!serverAccepted(job, native)) {
    return { stage: "waiting", notice: previous === "submitted" ? {
      workId, status: "正在核对提交结果", detail: "尚未收到服务端确认，请勿重复提交。", kind: "working",
    } : undefined };
  }
  if (job.error) return { stage: previous };
  return { stage: "accepted", notice: previous === "submitted" || previous === "waiting" ? {
    workId, status: "已提交下载",
    detail: "可以关闭此页或退出播放器，服务端会继续下载。",
    kind: "working",
  } : undefined };
}

function DownloadNotice({ item, dismiss, open }: { item: Notice; dismiss: () => void; open: () => void }) {
  const [held, setHeld] = useState(false);
  const notice = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shell = document.querySelector(".app-shell");
    const workspace = shell?.querySelector(":scope > .workspace");
    if (!shell || !workspace || !notice.current) return;
    const panel = notice.current;
    // The workspace ends above both the mini player and tabs, including safe
    // areas. An expanded player has its own controls over that workspace.
    let controls: HTMLElement | null = null;
    const align = () => {
      // The mobile audio sheet slides up from below the viewport. Its controls'
      // layout position is stable even while the sheet is being translated.
      const edge = controls?.parentElement?.matches(".mobile-player")
        ? controls.offsetTop
        : controls?.getBoundingClientRect().top ?? workspace.getBoundingClientRect().bottom;
      panel.style.setProperty("--download-offset", `${Math.max(0, window.innerHeight - edge)}px`);
    };
    const size = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(align);
    size?.observe(workspace);
    const trackPlayer = () => {
      if (controls) size?.unobserve(controls);
      controls = workspace.querySelector(":scope > .mobile-player > .mobile-transport, :scope > .video-immersive .now-playing-video-controls");
      if (controls) size?.observe(controls);
      align();
    };
    const player = new MutationObserver(trackPlayer);
    player.observe(workspace, { childList: true });
    player.observe(shell, { attributeFilter: ["class", "data-preview"] });
    window.addEventListener("resize", align);
    trackPlayer();
    return () => { size?.disconnect(); player.disconnect(); window.removeEventListener("resize", align); };
  }, []);
  useEffect(() => {
    if (held) return;
    const timer = window.setTimeout(dismiss, item.kind === "warning" ? 10000 : 6000);
    return () => window.clearTimeout(timer);
  }, [item, held, dismiss]);
  const Icon = item.kind === "working" ? CloudArrowDown : item.kind === "warning" ? WarningCircle : CheckCircle;
  return createPortal(<div ref={notice} className="download-notice" data-kind={item.kind}
    onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)}
    onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
    <Icon size={22} weight="fill" aria-hidden="true" />
    <div role={item.kind === "warning" ? "alert" : "status"}>
      <strong>{item.workId} · {item.status}</strong><span>{item.detail}</span>
    </div>
    <button type="button" onClick={dismiss} aria-label="关闭下载通知"><X size={17} /></button>
    {item.kind === "warning" && <button type="button" className="download-notice-action" onClick={open}>查看任务</button>}
  </div>, document.body);
}

// Do not consume a receipt while a modal or a backgrounded WebView
// prevents its notification from being seen.
function canNotify() {
  return !document.hidden && !Array.from(document.querySelectorAll('[aria-modal="true"]'))
    .some(element => !element.closest('[hidden], [aria-hidden="true"]'));
}

function useNoticeVisibility(active: boolean) {
  const [visible, setVisible] = useState(canNotify);
  useLayoutEffect(() => {
    if (!active) return;
    const check = () => setVisible(canNotify());
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["hidden", "aria-hidden", "aria-modal"] });
    document.addEventListener("visibilitychange", check);
    check();
    return () => { observer.disconnect(); document.removeEventListener("visibilitychange", check); };
  }, [active]);
  return visible;
}

// The owner lives above all pages. Closing details drops a subscription,
// not the receipt or the in-flight submission.
export function NasDownloadCenter({ children, rootId, account, onOpenJobs }: {
  children: ReactNode; rootId?: number; account?: string; onOpenJobs: (jobId: string) => void;
}) {
  const [config, setConfig] = useState<NasDownloadConfig | null>(null);
  const [revision, setRevision] = useState(0);
  const [readers, setReaders] = useState(0);
  const [writing, setWriting] = useState(0);
  const [receipts, setReceipts] = useState(readReceipts);
  const latest = useRef(receipts);
  const [item, setItem] = useState<Notice | null>(null);
  const target = nasDownloadTargetKey(config);
  const native = config?.mode === "native";
  const valid = isNasDownloadConfigured(config) && (!native || config.kikoeruRootId === rootId);
  const following = useMemo(() => new Set(receipts.filter(r => r.target === target).map(r => r.id)), [receipts, target]);
  const enabled = valid && !!(readers || writing || following.size);
  const controller = useNasJobController(enabled, JSON.stringify([target, revision, native && account]), readers ? undefined : following);
  const watch = useCallback((saved: NasDownloadConfig) => {
    setConfig(saved);
    setReaders(n => n + 1);
    return () => setReaders(n => n - 1);
  }, []);
  const save = useCallback((next: Receipt[]) => {
    latest.current = next;
    rememberPreference(pendingKey, JSON.stringify(next));
    setReceipts(next);
  }, []);

  useEffect(() => {
    let current = true;
    const unsubscribe = subscribeNasConnection(saved => {
      current = false;
      setRevision(r => r + 1);
      setConfig(saved);
      setItem(null);
    });
    if (window.dlsitePlayer?.supportsNasDownload && (rootId || latest.current.length)) {
      const resume = rootId ? { resume: true, kikoeruRootId: rootId } : undefined;
      void api.invoke<NasDownloadConfig>(channels.nasDownloadConfig, resume).then(saved => {
        if (current && saved && latest.current.some(r => r.target === nasDownloadTargetKey(saved))) setConfig(saved);
      }).catch(() => {}); // Opening settings can retry a failed configuration read.
    }
    return () => { current = false; unsubscribe(); };
  }, [rootId]);

  const perform: typeof controller.perform = useCallback(async (kind, input) => {
    setWriting(n => n + 1);
    try {
      const result = await controller.perform(kind, input);
      if (result?.id) {
        const next = latest.current.filter(r => r.target !== target || r.id !== result.id);
        setItem(previous => previous?.id === result.id ? null : previous);
        if (result.state !== "paused" && result.state !== "exists") {
          const rechecking = kind === "retry" && !native && result.state === "scan_pending";
          next.push({ target, id: result.id, workId: normalizeNasWorkId(result.workId) ?? result.workId, stage: rechecking ? "saved" : "submitted" });
        }
        save(next);
      }
      return result;
    } finally { setWriting(n => n - 1); }
  }, [controller.perform, native, save, target]);

  const { jobs, error, refreshing, refresh } = controller;
  const visible = useNoticeVisibility(!!item || following.size > 0);
  useEffect(() => {
    const wake = () => {
      if (!document.hidden && enabled && following.size) refresh();
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [enabled, following, refresh]);

  useEffect(() => {
    if (!enabled || !following.size || refreshing || writing) return;
    // A failed read does not mean the download failed. Reconcile by ID,
    // never by replaying the submission.
    if (error) {
      const timer = window.setTimeout(refresh, 15000);
      return () => window.clearTimeout(timer);
    }
    if (!jobs || !visible || !canNotify()) return;
    const byId = new Map(jobs.map(job => [job.id, job]));
    let changed = false;
    let missing = false;
    let message: Notice | undefined;
    const next = latest.current.flatMap(receipt => {
      if (receipt.target !== target) return [receipt];
      const job = byId.get(receipt.id);
      const now = Date.now();
      if (!job && (receipt.missingSince == null || now - receipt.missingSince < 30000)) {
        missing = true;
        if (receipt.missingSince != null) return [receipt];
        changed = true;
        return [{ ...receipt, missingSince: now }];
      }
      // Leave other receipts pending until their own message can be shown.
      // If the current task finishes, replace its progress notice immediately.
      const { stage, notice } = job ? jobFeedback(job, native, receipt.stage) : {
        stage: undefined, notice: { kind: "warning" as const, workId: receipt.workId, status: "未找到原下载任务",
          detail: "请刷新任务并核对自建库，尚未确认下载结果。" },
      };
      if (notice && (message || (item && item.id !== receipt.id))) return [receipt];
      if (stage === receipt.stage && receipt.missingSince == null) return [receipt];
      changed = true;
      if (notice) message = { id: receipt.id, target, ...notice };
      return stage ? [{ target, id: receipt.id, workId: receipt.workId, stage }] : [];
    });
    if (changed) save(next);
    if (message) setItem(message);
    if (missing) {
      const timer = window.setTimeout(refresh, 10000);
      return () => window.clearTimeout(timer);
    }
  }, [enabled, visible, following, refreshing, writing, error, jobs, native, target, refresh, save, item]);

  const dismiss = useCallback(() => setItem(null), []);
  useLayoutEffect(dismiss, [dismiss, target, native && rootId, native && account]);
  return <NasJobsContext.Provider value={{ key: enabled ? target : "", watch, controller: { ...controller, perform } }}>
    {children}
    {visible && item && valid && item.target === target && <DownloadNotice key={item.id + item.kind}
      item={item} dismiss={dismiss} open={() => { dismiss(); onOpenJobs(item.id); }} />}
  </NasJobsContext.Provider>;
}
