import { ArrowsClockwise, Books, CheckCircle, DownloadSimple, SpinnerGap, WarningCircle } from "@phosphor-icons/react";
import { type ReactNode, useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from "react";
import { channels } from "../../main/ipc/channels";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import { isNasDownloadConfigured, nasInventoryNotice, normalizeNasWorkId, type NasDownloadConfig, type NasDownloadNativeConfig,
  type NasDownloadSource, type NasDownloadPreview, type NasWorkInventory } from "../../shared/nasDownload";
import { api } from "../api/client";
import { serverAccepted } from "../hooks/nasJobStatus";
import { nasDownloadError, useNasDownloadJobs } from "../hooks/useNasDownloadJobs";
import { NativeDownloadDialog, type NativeDownloadRoot } from "./NativeDownloadDialog";
import { canRetryNasJob, isFinishedNasJob, nasDownloadTargetKey, nasJobLabel, NasJobProgress, nasRetryLabel } from "./NasDownloadJobs";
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

// Only the controls move into the download menu. Progress and both dialogs
// remain mounted outside it, including while rotating or switching targets.
type RenderActions = (controls: ReactNode) => ReactNode;

export function NasSaveButton({ work, lookup, root, renderActions }: {
  work: WorkSummary; lookup?: KikoeruSource; root?: NativeDownloadRoot; renderActions?: RenderActions;
}) {
  const revision = useNasConnectionRevision();
  const [resume, setResume] = useState<{ scope: string; revision: number; config: NasDownloadNativeConfig }>();
  const source = getNasDownloadSource(work);
  if (!window.dlsitePlayer?.supportsNasDownload || !source) return renderActions?.(null) ?? null;
  // A new target invalidates previews and inventory. Only the work that
  // requested this directory can continue across that reset.
  const scope = JSON.stringify([source.sourceUrl, source.workId, root?.id, root?.path]);
  const chosen = resume?.scope === scope && resume.revision === revision ? resume.config : undefined;
  return <NasSaveControl key={JSON.stringify([scope, revision, Boolean(chosen)])}
    source={source} lookup={lookup} root={root} chosen={chosen} renderActions={renderActions} onSaved={config => {
      setResume({ scope, revision: nasRevision + 1, config });
      nasConnectionChanged(config);
    }} />;
}

function canDownload(checked: NasWorkInventory | null, lostJobId?: string): boolean {
  const notice = nasInventoryNotice(checked);
  if (notice) throw new Error(notice);
  if (checked?.state === "exists") return false;
  if (checked?.state !== "missing") throw new Error(checked?.message || "暂时无法确认自建库中是否有这部作品，请稍后重试。");
  return !checked.job || isFinishedNasJob(checked.job)
    || (checked.job.id === lostJobId && checked.job.state === "failed" && checked.job.resubmitRequired === true);
}

function NasSaveControl({ source, lookup, root, chosen, onSaved, renderActions }: {
  source: NasDownloadSource; lookup?: KikoeruSource; root?: NativeDownloadRoot;
  renderActions?: RenderActions;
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
  const controller = useNasDownloadJobs(configured, nasDownloadTargetKey(config), config);
  const job = controller.jobs?.find((candidate) => normalizeNasWorkId(candidate.workId) === source.workId) ?? inventory?.job;
  const busy = controller.busyIds.includes(job?.id ?? source.workId) || controller.busyIds.includes(source.workId);
  const historical = job && isFinishedNasJob(job);
  // A completed native job may outlive a deletion on another device. Only
  // a confirmed miss unlocks a fresh preview, never an automatic retry.
  const lostJobId = native && job?.state === "failed" && job.resubmitRequired ? job.id : undefined;
  const canSaveAgain = native && (historical || lostJobId) && inventory?.state === "missing";
  // An RJ match can appear before Kikoeru has indexed all selected tracks.
  // Native jobs confirm the selected media separately from the inventory check.
  const awaitingConfirmation = Boolean(native && job && !historical && !lostJobId);
  const pendingScan = job?.state === "scan_pending" && (awaitingConfirmation || inventory?.indexed !== true);
  const notice = nasInventoryNotice(inventory);
  const finished = inventory?.state === "exists" && !notice && !awaitingConfirmation && !pendingScan;
  const filesOnly = finished && inventory?.mediaStatus === "present" && inventory.indexed !== true;
  const retryable = job && canRetryNasJob(job, Boolean(native));
  const active = job && !finished && !historical && !retryable && !lostJobId;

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
      if (!canDownload(checked, lostJobId)) { setDialogOpen(false); controller.refresh(); return; }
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
      if (!canDownload(checked, lostJobId)) { setDialogOpen(false); controller.refresh(); return; }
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
  const controls = renderActions ?? ((actions: ReactNode) => actions);
  const role = renderActions ? "menuitem" : undefined;
  const buttonClass = renderActions ? "" : "work-detail-primary-action secondary ";
  const saveLabel = renderActions ? "保存到资源库" : "保存到自建库";
  const SaveIcon = renderActions ? Books : DownloadSimple;
  if (!configured && !root) return controls(null);
  if (!configured && !configError) {
    if (loading && !renderActions) return null;
    const exists = !!lookup?.found || lookup?.inventory?.state === "exists";
    return <>
      {controls(<div className="nas-save-actions">
        <button className={buttonClass + "nas-save-button"} type="button" role={role}
          onClick={() => setChoosing(true)} data-saved={exists || undefined} disabled={exists || loading}>
          {exists ? <CheckCircle aria-hidden="true" size={17} /> : <SaveIcon aria-hidden="true" size={17} />}
          {exists ? "已入库" : loading ? "检查中…" : saveLabel}
        </button>
      </div>)}
      {selectTarget}
    </>;
  }
  // When the inventory blocks an action, don't tell the user to press a
  // retry or reselect button that is currently replaced by the recheck.
  const showJob = job && !finished && !historical && !dialogOpen && (!inventoryIssue || active || jobsIssue);
  const refreshJob = active && !pendingScan && (job.error || !serverAccepted(job, !!native));
  const label = inspecting ? "正在检查自建库…" : busy ? "正在提交…" : configError ? "重新读取下载设置"
    : recheck ? (jobsIssue && showJob ? "刷新任务" : "重新检查库存") : filesOnly ? "已有文件" : finished ? "已入库"
    : lostJobId ? "重新选择文件" : retryable ? nasRetryLabel(job) : pendingScan ? "等待入库" : active ? nasJobLabel(job, !!native) : saveLabel;
  const progress = job && !finished && !historical && job.totalFiles > 0 ? `${job.completedFiles}/${job.totalFiles}` : null;
  const detail = inspecting || busy ? "" : [
    native && `Kikoeru 原生下载 · 根目录 ${native.rootFolderName} · ${native.serviceUrl}`,
    native && pendingScan && (native.watcherEnabled ? "等待 Kikoeru 自动扫描，重试时只复查入库状态。" : "播放器会通知 Kikoeru 扫描入库。"),
    configError, inventoryIssue, jobsIssue, !notice && !finished && job?.error,
    filesOnly && "已找到音视频文件，尚未确认 Kikoeru 收录。",
    retryable && !notice && !finished && nasJobLabel(job, !!native), progress && `${progress} 个文件`,
  ].filter(Boolean).join("\n");
  const refresh = () => {
    if (jobsIssue || native || refreshJob) { setRecheckingJobs(true); controller.refresh(); }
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
  const actions = (
    <>
      <div className="nas-save-actions">
        <button className={buttonClass + "nas-save-button"} type="button" role={role} onClick={activate}
          aria-label={label} aria-description={detail || undefined} title={detail ? `${label}\n${detail}` : label}
          data-saved={(finished && !warning) || undefined}
          disabled={inspecting || busy || !(configError || recheck || canSave)}>
          {spinning ? <SpinnerGap aria-hidden="true" className="work-detail-spin" size={iconSize} />
            : warning ? <WarningCircle aria-hidden="true" className="nas-save-warning" weight="fill" size={iconSize} />
            : finished ? <CheckCircle aria-hidden="true" size={iconSize} />
            : retryable ? <ArrowsClockwise aria-hidden="true" size={iconSize} />
            : <SaveIcon aria-hidden="true" size={iconSize} />}
          {inspecting ? "检查中…" : configError ? "重读设置" : label}
        </button>
        {(filesOnly || pendingScan || refreshJob) && !recheck && !configError ? (
          <button className={buttonClass + "nas-recheck"} type="button" role={role}
            aria-label={refreshJob ? "刷新任务" : "重新检查库存"} title={refreshJob ? "刷新任务" : "重新检查库存"}
            disabled={inspecting || busy} onClick={refresh}>
            <ArrowsClockwise aria-hidden="true" size={16} />
          </button>
        ) : null}
      </div>
      {native && recheck && !dialogOpen && <button type="button" role={role} className="nas-change-target"
        disabled={busy || inspecting} onClick={() => setChoosing(true)}>更换目录</button>}
    </>
  );
  return (
    <>
      {controls(actions)}
      {showJob && <NasJobProgress job={job} native={native} stale={!!jobsIssue} detail />}
      {!dialogOpen && (configError || jobsIssue || (inventoryIssue && !notice)) && <div className="nas-job-issue" role="alert">
        {configError && <p className="nas-download-error">{configError}</p>}
        {jobsIssue && <p className="nas-download-error">{jobsIssue}</p>}
        {inventoryIssue && !notice && <p className="nas-download-error">{inventoryIssue}</p>}
      </div>}
      {notice && lookup?.message !== notice && <span className="nas-inventory-notice" role="status">{notice}</span>}
      {dialogOpen && config && <div className="nas-save-selection" hidden={choosing}>
        <NasDownloadSelectionDialog config={config} reselect={!!lostJobId}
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
