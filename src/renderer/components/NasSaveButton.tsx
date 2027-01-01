import { ArrowsClockwise, CheckCircle, DownloadSimple, SpinnerGap, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { channels } from "../../main/ipc/channels";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import { isNasDownloadConfigured, nasInventoryNotice, normalizeNasWorkId, type NasDownloadConfig, type NasDownloadNativeConfig,
  type NasDownloadSource, type NasDownloadPreview, type NasWorkInventory } from "../../shared/nasDownload";
import { api } from "../api/client";
import { nasDownloadError, useNasDownloadJobs } from "../hooks/useNasDownloadJobs";
import { NativeDownloadDialog, type NativeDownloadRoot } from "./NativeDownloadDialog";
import { canRetryNasJob, isFinishedNasJob, nasDownloadStateLabels, nasDownloadTargetKey, nasRetryLabel } from "./NasDownloadJobs";
import type { WorkSummary } from "./types";
import { getWorkDisplayCode } from "./workMetadata";
import type { KikoeruSource } from "./KikoeruSourceHint";
import { NasDownloadSelectionDialog } from "./NasDownloadSelectionDialog";
import "./nas-download.css";

// Invalidate cached inventory and active controls even if the user has
// left settings. A token change can select a different account at the same URL.
let nasRevision = 0;
type ConnectionListener = (config: NasDownloadConfig) => void;
const nasListeners = new Set<ConnectionListener>();

export function subscribeNasConnection(listener: ConnectionListener) {
  nasListeners.add(listener);
  return () => { nasListeners.delete(listener); };
}

export function nasConnectionChanged(saved: NasDownloadConfig) {
  nasRevision++;
  nasListeners.forEach(listener => listener(saved));
}

export function useNasConnectionRevision(enabled = true) {
  return useSyncExternalStore(subscribeNasConnection, () => enabled ? nasRevision : 0);
}

export function getNasDownloadSource(work: WorkSummary): NasDownloadSource | null {
  if (work.sourceType !== "kikoeru") return null;
  const sourceUrl = work.rootPaths?.find(isAsmrServerUrl);
  const workId = normalizeNasWorkId(getWorkDisplayCode(work));
  if (!sourceUrl || !workId) return null;
  return { workId, sourceUrl };
}

export function NasSaveButton({ work, lookup, root }: { work: WorkSummary; lookup?: KikoeruSource; root?: NativeDownloadRoot }) {
  const revision = useNasConnectionRevision();
  const [resume, setResume] = useState<{ scope: string; revision: number; config: NasDownloadNativeConfig }>();
  const source = getNasDownloadSource(work);
  if (!window.dlsitePlayer?.supportsNasDownload || !source) return null;
  // A new target invalidates previews and inventory. Only the work that
  // requested this directory can continue across that reset.
  const scope = JSON.stringify([source.sourceUrl, source.workId, root?.id, root?.path]);
  const chosen = resume?.scope === scope && resume.revision === revision ? resume.config : undefined;
  return <NasSaveControl key={JSON.stringify([scope, revision, Boolean(chosen)])}
    source={source} lookup={lookup} root={root} chosen={chosen} onSaved={config => {
      setResume({ scope, revision: nasRevision + 1, config });
      nasConnectionChanged(config);
    }} />;
}

function canDownload(checked: NasWorkInventory | null): boolean {
  const notice = nasInventoryNotice(checked);
  if (notice) throw new Error(notice);
  if (checked?.state === "exists") return false;
  if (checked?.state !== "missing") throw new Error(checked?.message || "暂时无法确认自建库中是否有这部作品，请稍后重试。");
  return !checked.job || isFinishedNasJob(checked.job);
}

function NasSaveControl({ source, lookup, root, chosen, onSaved }: {
  source: NasDownloadSource; lookup?: KikoeruSource; root?: NativeDownloadRoot;
  chosen?: NasDownloadNativeConfig; onSaved: (target: NasDownloadNativeConfig) => void;
}) {
  const [config, setConfig] = useState<NasDownloadConfig | null>(chosen ?? null);
  const [loading, setLoading] = useState(!chosen);
  const [choosing, setChoosing] = useState(false);
  const resume = useRef(Boolean(chosen));
  const [configError, setConfigError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [localInventory, setInventory] = useState<NasWorkInventory | null>(null);
  const [localChecking, setChecking] = useState(true);
  const inventory = lookup ? lookup.inventory : localInventory;
  const checking = lookup ? lookup.checking : localChecking;
  const [recheckingJobs, setRecheckingJobs] = useState(false);
  const [localError, setInventoryError] = useState<string | null>(null);
  const inventoryError = lookup ? lookup.error && nasDownloadError("检查自建库失败", lookup.error) : localError;
  const [dialogOpen, setDialogOpen] = useState(Boolean(chosen));
  const [preview, setPreview] = useState<NasDownloadPreview | null>(null);
  const [preparing, setPreparing] = useState(Boolean(chosen));
  const [submitting, setSubmitting] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const mounted = useRef(false);
  const previewRequest = useRef(0);
  const inventoryRequest = useRef(0);
  const pending = useRef(false);
  const native = config?.mode === "native" && config.kikoeruRootId === root?.id ? config : undefined;
  const configured = isNasDownloadConfigured(config) && (config?.mode !== "native" || !!native);
  const controller = useNasDownloadJobs(configured, nasDownloadTargetKey(config));
  const job = controller.jobs?.find((candidate) => normalizeNasWorkId(candidate.workId) === source.workId) ?? inventory?.job;
  const busy = controller.busyIds.includes(job?.id ?? source.workId) || controller.busyIds.includes(source.workId);
  const historical = job && isFinishedNasJob(job);
  // A completed native job may outlive a deletion on another device. Only
  // a confirmed miss unlocks a fresh preview, never an automatic retry.
  const canSaveAgain = native && historical && inventory?.state === "missing";
  // An RJ match can appear before Kikoeru has indexed all selected tracks.
  // Native jobs confirm the selected media separately from the inventory check.
  const awaitingConfirmation = Boolean(native && job && !historical);
  const pendingScan = job?.state === "scan_pending" && (awaitingConfirmation || inventory?.indexed !== true);
  const notice = nasInventoryNotice(inventory);
  const finished = inventory?.state === "exists" && !notice && !awaitingConfirmation && !pendingScan;
  const filesOnly = finished && inventory?.mediaStatus === "present" && inventory.indexed !== true;
  const retryable = job && canRetryNasJob(job, Boolean(native));
  const active = job && !finished && !historical && !retryable;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; previewRequest.current++; };
  }, []);

  const checkInventory = async () => {
    if (lookup) return lookup.check().catch(() => null);
    const request = ++inventoryRequest.current;
    setChecking(true); setInventoryError(null);
    try {
      const result = await api.invoke<NasWorkInventory>(channels.nasDownloadInventory, { workId: source.workId });
      if (mounted.current && inventoryRequest.current === request) setInventory(result);
      return result;
    } catch (cause) {
      if (mounted.current && inventoryRequest.current === request) {
        setInventory(null);
        setInventoryError(nasDownloadError("检查自建库失败", cause));
      }
      return null;
    } finally { if (mounted.current && inventoryRequest.current === request) setChecking(false); }
  };

  useEffect(() => { if (configured && !lookup) void checkInventory(); }, [configured]);
  useEffect(() => {
    if (configured && historical && (!lookup || inventory?.job?.state !== job?.state)) void checkInventory();
  }, [configured, job?.id, job?.state]);

  // Only a user-initiated refresh should keep the spinner up during a jobs poll.
  useEffect(() => {
    if (!checking && !controller.refreshing) setRecheckingJobs(false);
  }, [checking, controller.refreshing]);

  useEffect(() => {
    if (chosen) return;
    let cancelled = false;
    setLoading(true);
    void api.invoke<NasDownloadConfig>(channels.nasDownloadConfig).then((saved) => {
      if (!cancelled) { setConfig(saved); setConfigError(null); }
    }).catch((cause: unknown) => {
      if (!cancelled) setConfigError(nasDownloadError("读取下载服务配置失败", cause));
    }).finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [attempt, chosen]);

  const prepare = async (freshInventory?: NasWorkInventory) => {
    if (pending.current || loading || busy || !configured) return;
    pending.current = true;
    const request = ++previewRequest.current;
    setDialogOpen(true); setPreparing(true); setPreview(null); setSelectionError(null);
    try {
      const checked = freshInventory ?? await checkInventory();
      if (!mounted.current || request !== previewRequest.current) return;
      if (!canDownload(checked)) { setDialogOpen(false); return; }
      const result = await api.invoke<NasDownloadPreview>(channels.nasDownloadPreview, source);
      if (mounted.current && request === previewRequest.current) setPreview(result);
    } catch (cause) {
      if (mounted.current && request === previewRequest.current) setSelectionError(nasDownloadError("读取下载内容失败", cause));
    } finally {
      if (request === previewRequest.current) {
        pending.current = false;
        if (mounted.current) setPreparing(false);
      }
    }
  };
  const confirm = async (selectedPaths: string[]) => {
    if (!preview || !selectedPaths.length || pending.current || busy) return;
    pending.current = true; setSubmitting(true); setSelectionError(null);
    try {
      const checked = await checkInventory();
      if (!mounted.current) return;
      if (!canDownload(checked)) { setDialogOpen(false); return; }
      const result = await controller.perform("enqueue", { ...source, manifestId: preview.manifestId, selectedPaths });
      if (mounted.current && result) setDialogOpen(false);
    } catch (cause) {
      if (mounted.current) setSelectionError(nasDownloadError("提交自建库下载失败", cause));
    } finally {
      pending.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };
  const inspecting = loading || recheckingJobs || (configured && checking);
  const inventoryIssue = inventoryError || notice || (inventory?.state === "unknown" ? inventory.message || "暂时无法确认自建库中是否有这部作品。"
    : historical && !finished && !canSaveAgain ? "历史任务已结束，但当前库存未确认存在这部作品。" : null);
  const jobsIssue = !dialogOpen && controller.error;
  // A previously committed scan can still be retried on a legacy service.
  // It verifies the published files and never starts another download.
  const legacyScan = pendingScan && inventory?.state === "exists" && !inventory.mediaStatus;
  const recheck = Boolean((inventoryIssue && !legacyScan) || jobsIssue);
  const warning = Boolean(configError || recheck || (!finished && (job?.error || job?.state === "failed")));
  const canSave = configured && !finished && (canSaveAgain || (job ? retryable : inventory?.state === "missing"));
  const continueSelection = useEffectEvent(() => {
    // The freshly selected folder has its own uncached inventory query.
    if (canSave && !retryable && !recheck && !controller.error && inventory) void prepare(inventory);
    else { setDialogOpen(false); setPreparing(false); }
  });
  useEffect(() => {
    if (!resume.current || checking || controller.refreshing || (!controller.jobs && !controller.error)) return;
    resume.current = false;
    continueSelection();
  }, [checking, controller.refreshing, controller.jobs, controller.error]);

  const selectTarget = root && choosing && <NativeDownloadDialog root={root} workId={source.workId}
    current={native} onClose={() => setChoosing(false)} onSaved={onSaved} />;
  if (!configured && !root) return null;
  if (!configured && !configError) {
    if (loading) return null;
    const exists = !!lookup?.found || lookup?.inventory?.state === "exists";
    return <>
      <div className="nas-save-actions">
        <button className="work-detail-primary-action secondary nas-save-button" type="button"
          onClick={() => setChoosing(true)} data-saved={exists || undefined} disabled={exists}>
          {exists ? <CheckCircle aria-hidden="true" size={17} /> : <DownloadSimple aria-hidden="true" size={17} />}
          {exists ? "已入库" : "保存到自建库"}
        </button>
      </div>
      {selectTarget}
    </>;
  }
  const label = inspecting ? "正在检查自建库…" : busy ? "正在提交…" : configError ? "重新读取下载设置"
    : recheck ? "重新检查库存" : filesOnly ? "已有文件" : finished ? "已入库"
    : retryable ? nasRetryLabel(job) : pendingScan ? "等待入库" : active ? nasDownloadStateLabels[job.state] : "保存到自建库";
  const progress = job && !finished && !historical && job.totalFiles > 0 ? `${job.completedFiles}/${job.totalFiles}` : null;
  const detail = inspecting || busy ? "" : [
    native && `Kikoeru 原生下载 · 根目录 ${native.rootFolderName} · ${native.serviceUrl}`,
    native && pendingScan && (native.watcherEnabled ? "等待 Kikoeru 自动扫描，重试时只复查入库状态。" : "播放器会通知 Kikoeru 扫描入库。"),
    configError, inventoryIssue, jobsIssue, !notice && !finished && job?.error,
    filesOnly && "已找到音视频文件，尚未确认 Kikoeru 收录。",
    retryable && !notice && !finished && nasDownloadStateLabels[job.state], progress && `${progress} 个文件`,
  ].filter(Boolean).join("\n");
  const refresh = () => {
    if (jobsIssue || native) { setRecheckingJobs(true); controller.refresh(); }
    void checkInventory();
  };
  const activate = () => {
    if (configError) setAttempt((value) => value + 1);
    else if (recheck) refresh();
    else if (retryable) void controller.perform("retry", { jobId: job.id });
    else void prepare();
  };
  const spinning = inspecting || busy || (active && !warning);
  const iconSize = 17;
  return (
    <>
      <div className="nas-save-actions">
        <button className="work-detail-primary-action secondary nas-save-button" type="button" onClick={activate}
          aria-label={label} aria-description={detail || undefined} title={detail ? `${label}\n${detail}` : label}
          data-saved={(finished && !warning) || undefined}
          data-progress={warning || inspecting || busy ? undefined : progress}
          disabled={inspecting || busy || !(configError || recheck || canSave)}>
          {spinning ? <SpinnerGap aria-hidden="true" className="work-detail-spin" size={iconSize} />
            : warning ? <WarningCircle aria-hidden="true" className="nas-save-warning" weight="fill" size={iconSize} />
            : finished ? <CheckCircle aria-hidden="true" size={iconSize} />
            : retryable ? <ArrowsClockwise aria-hidden="true" size={iconSize} />
            : <DownloadSimple aria-hidden="true" size={iconSize} />}
          {inspecting ? "检查中…" : configError ? "重读设置" : label}
        </button>
        {(filesOnly || pendingScan) && !recheck && !configError ? (
          <button className="work-detail-primary-action secondary nas-recheck" type="button" aria-label="重新检查库存"
            title="重新检查库存" disabled={inspecting || busy} onClick={refresh}>
            <ArrowsClockwise aria-hidden="true" size={16} />
          </button>
        ) : null}
      </div>
      {notice && lookup?.message !== notice && <span className="nas-inventory-notice" role="status">{notice}</span>}
      {native && recheck && !dialogOpen && <button type="button" className="nas-change-target"
        disabled={busy || inspecting} onClick={() => setChoosing(true)}>更换目录</button>}
      {dialogOpen && config && <div className="nas-save-selection" hidden={choosing}>
        <NasDownloadSelectionDialog config={config}
          onChangeTarget={native && !preparing ? () => setChoosing(true) : undefined}
          preview={preview} preparing={preparing} submitting={submitting || busy}
          error={selectionError || controller.error} onRetry={() => void prepare()} onConfirm={(paths) => void confirm(paths)}
          onClose={() => {
            if (submitting || busy) return;
            resume.current = false;
            previewRequest.current++;
            pending.current = false;
            setPreparing(false);
            setDialogOpen(false);
          }} />
      </div>}
      {selectTarget}
    </>
  );
}
