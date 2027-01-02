import { Database, PlugsConnected } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { isNasDownloadConfigured, type NasDownloadConfig, type NasDownloadConfigureInput, type NasDownloadStatus } from "../../shared/nasDownload";
import { api } from "../api/client";
import { nasDownloadError, useNasDownloadJobs } from "../hooks/useNasDownloadJobs";
import { formatNasBytes, NasDownloadJobs, nasDownloadTargetKey } from "./NasDownloadJobs";
import { nasConnectionChanged, subscribeNasConnection } from "./NasSaveButton";
import { ServiceConnectionForm } from "./ServiceConnectionForm";
import { nasNextStep } from "./ServiceAddress";
import { SettingsHelp } from "./SettingsHelp";
import "./nas-download.css";

export function NasDownloadSettings({ kikoeru, kikoeruRootId, focusJob }: {
  focusJob?: string;
  kikoeru?: string;
  kikoeruRootId?: number;
}) {
  const [config, setConfig] = useState<NasDownloadConfig | null>(null);
  const [status, setStatus] = useState<NasDownloadStatus | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | "test" | null>("load");
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(false);
  const native = config?.mode === "native" ? config : undefined;
  const independent = native ? {
    serviceUrl: native.independentServiceUrl, hasToken: native.independentHasToken, otherServiceUrls: native.otherServiceUrls,
  } : config;
  const showJobs = isNasDownloadConfigured(config) && (!native || (!!kikoeru && native.kikoeruRootId === kikoeruRootId));
  const targetKey = nasDownloadTargetKey(config);
  const [revision, setRevision] = useState(0);
  const [restoredRevision, setRestoredRevision] = useState(-1);
  const jobs = useNasDownloadJobs(showJobs, `${targetKey}:${revision}`, config);
  const locked = busy !== null || jobs.busyIds.length > 0;
  const revealed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!focusJob || !showJobs || !jobs.jobs || revealed.current === focusJob) return;
    const row = Array.from(document.querySelectorAll<HTMLElement>("[data-nas-job-id]"))
      .find(el => el.dataset.nasJobId === focusJob);
    (row ?? document.getElementById("nas-download-jobs-heading"))?.scrollIntoView?.({ block: "center" });
    revealed.current = focusJob;
  }, [focusJob, showJobs, jobs.jobs]);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    setBusy("load");
    setError(null);
    const apply = (saved: NasDownloadConfig) => {
      setBusy(current => current === "load" ? null : current);
      setConfig(saved);
    };
    // A save started on a previous visit may finish after this screen reopens.
    const unsubscribe = subscribeNasConnection(saved => {
      cancelled = true;
      setRevision(value => value + 1);
      setStatus(null);
      setError(null);
      apply(saved);
    });
    void api.invoke<NasDownloadConfig>(channels.nasDownloadConfig).then((saved) => {
      if (!cancelled) apply(saved);
    }).catch((cause: unknown) => {
      if (cancelled) return;
      setBusy(null);
      setError(nasDownloadError("读取下载服务配置失败", cause));
    });
    return () => { cancelled = true; mounted.current = false; unsubscribe(); };
  }, [attempt]);

  const inspect = async () => {
    const next = await api.invoke<NasDownloadStatus>(channels.nasDownloadStatus);
    if (mounted.current) setStatus(next);
  };
  const save = async (input: NasDownloadConfigureInput) => {
    setBusy("save"); setError(null); setStatus(null);
    try {
      const saved = await api.invoke<NasDownloadConfig & { status?: NasDownloadStatus }>(channels.nasDownloadConfigure, input);
      nasConnectionChanged(saved);
      if (!mounted.current) return;
      // Reset the form's previous save feedback without removing saved credentials.
      if (input.mode === "default") setRestoredRevision(revision + 1);
      if (saved.status) setStatus(saved.status);
      else if (isNasDownloadConfigured(saved)) {
        await inspect().catch(cause => {
          if (mounted.current) setError(nasDownloadError("检测下载服务失败", cause));
        });
      }
    } catch (cause) {
      throw new Error(nasDownloadError(input.mode === "default" ? "恢复原生下载失败" : "保存设置或连接下载服务失败", cause));
    } finally { if (mounted.current) setBusy(null); }
  };
  const test = async () => {
    if (busy) return;
    setBusy("test"); setError(null); setStatus(null);
    try {
      await inspect();
      if (mounted.current && jobs.error) jobs.refresh();
    }
    catch (cause) { if (mounted.current) setError(nasDownloadError("检测下载服务失败", cause)); }
    finally { if (mounted.current) setBusy(null); }
  };
  const edit = () => { setStatus(null); setError(null); };
  const testButton = <button className="settings-secondary-button" type="button" disabled={locked}
    aria-label="检测下载服务" onClick={() => void test()}>
    <PlugsConnected aria-hidden="true" size={16} />{busy === "test" ? "检测中…" : "检测"}
  </button>;
  const heading = <div className="settings-service-heading">
    <h2 className="settings-card-title" id="nas-download-heading">
      <Database aria-hidden="true" size={20} weight="duotone" />独立下载服务
    </h2>
    <SettingsHelp label="了解独立下载服务">
      默认使用 Kikoeru 原生下载。在 ASMR.ONE 作品详情点「下载 → 保存到资源库」即可选择目录。
      添加独立服务后，保存位置由该服务决定。恢复原生下载会保留独立服务的地址和令牌。
    </SettingsHelp>
  </div>;
  return (
    <div className="settings-section">
      <section className="settings-card settings-connection-card" aria-labelledby="nas-download-heading">
        {independent ? <ServiceConnectionForm key={restoredRevision} service="NAS" heading={heading}
          settings={independent} inactive={!!native} kikoeru={kikoeru} onSetup={save} disabled={locked} onEdit={edit}>
          {independent.hasToken && (native
            ? <button type="button" disabled={locked} className="settings-save-button"
              onClick={() => void save({ serviceUrl: independent.serviceUrl }).catch(cause => setError(cause.message))}>切换到独立服务</button>
            : <>
              {testButton}
              <button type="button" disabled={locked} className="settings-secondary-button"
                title="保留独立服务的地址和令牌，下次保存时选择 Kikoeru 目录"
                onClick={() => void save({ mode: "default" }).catch(cause => setError(cause.message))}>恢复原生下载</button>
            </>)}
        </ServiceConnectionForm> : <div className="settings-connection-row">
          {heading}
          {busy === "load" && <span className="settings-field-hint">正在读取下载设置…</span>}
        </div>}
        {restoredRevision === revision && <p className="settings-connection-feedback" role="status">
          已恢复原生下载。独立服务的地址和令牌已保留。
        </p>}
        {error ? <p className="nas-download-error" role="alert">{error}</p> : null}
        {config === null && busy === null ? <button className="nas-download-secondary" type="button" onClick={() => setAttempt((value) => value + 1)}>重新读取下载设置</button> : null}
        {status && !status.native ? <div className="nas-download-status" aria-label="下载服务状态">
          <dl>
            <div><dt>独立代理</dt><dd data-ok={status.proxyConfigured && status.proxyOnline}>{!status.proxyConfigured ? "未配置" : status.proxyOnline ? "正常" : "不可用"}</dd></div>
            <div><dt>ASMR.ONE</dt><dd data-ok={status.sourceOnline}>{status.sourceOnline ? "可访问" : "不可访问"}</dd></div>
            <div><dt>Kikoeru</dt><dd data-ok={status.kikoeruOnline}>{status.kikoeruOnline ? "已连接" : "未连接"}</dd></div>
            <div><dt>作品目录</dt><dd data-ok={status.libraryWritable}>{status.libraryWritable ? "可写入" : "不可写入"}</dd></div>
            <div><dt>剩余空间</dt><dd>{formatNasBytes(status.freeBytes)}</dd></div>
          </dl>
          <p className="settings-field-hint">{nasNextStep(status)}</p>
          {status.message ? <p className="nas-download-muted">{status.message}</p> : null}
        </div> : null}
      </section>
      {showJobs && <NasDownloadJobs key={targetKey} targetKey={targetKey}
        native={native} controller={jobs} switching={busy === "save"} />}
    </div>
  );
}
