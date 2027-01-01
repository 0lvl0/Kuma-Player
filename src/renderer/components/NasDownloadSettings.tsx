import { Database, PlugsConnected } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { isNasDownloadConfigured, type NasDownloadConfig, type NasDownloadConfigureInput, type NasDownloadStatus } from "../../shared/nasDownload";
import { api } from "../api/client";
import { nasDownloadError, useNasDownloadJobs } from "../hooks/useNasDownloadJobs";
import { readNasDownloadPreference, saveNasDownloadPreference } from "../nasDownloadPreference";
import { formatNasBytes, NasDownloadJobs, nasDownloadTargetKey } from "./NasDownloadJobs";
import { NativeDownloadForm } from "./NativeDownloadForm";
import { nasConnectionChanged, subscribeNasConnection } from "./NasSaveButton";
import { ServiceConnectionForm } from "./ServiceConnectionForm";
import { nasNextStep } from "./ServiceAddress";
import { SettingsHelp } from "./SettingsHelp";
import "./nas-download.css";

const modes = { native: "Kikoeru 原生下载", independent: "独立下载服务" } as const;
type Mode = keyof typeof modes;

export function NasDownloadSettings({ onSaved, quickSetup, kikoeru, kikoeruRootId }: {
  onSaved?: () => void;
  quickSetup?: boolean;
  kikoeru?: string;
  kikoeruRootId?: number;
}) {
  const [starting, setStarting] = useState(Boolean(quickSetup));
  const card = useRef<HTMLElement>(null);
  const [preference, setPreference] = useState(readNasDownloadPreference);
  const disabled = preference === false && !starting;
  const [config, setConfig] = useState<NasDownloadConfig | null>(null);
  const [status, setStatus] = useState<NasDownloadStatus | null>(null);
  const [busy, setBusy] = useState<"load" | "save" | "test" | null>(disabled ? null : "load");
  const [error, setError] = useState<string | null>(null);
  const [preferenceError, setPreferenceError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const mounted = useRef(false);
  const enabled = preference === true;
  const [draftMode, setDraftMode] = useState<Mode | null>(null);
  const native = config?.mode === "native" ? (status?.native ? { ...config, watcherEnabled: status.watcherEnabled } : config) : undefined;
  const independent = native ? {
    serviceUrl: native.independentServiceUrl, hasToken: native.independentHasToken, otherServiceUrls: native.otherServiceUrls,
  } : config;
  const savedMode = native ? "native" : config?.serviceUrl ? "independent" : null;
  const mode = draftMode ?? savedMode ?? (kikoeruRootId && kikoeru ? "native" : "independent");
  const editing = !!config && (enabled || (starting && !isNasDownloadConfigured(config)));
  const showJobs = enabled && isNasDownloadConfigured(config);
  const targetKey = nasDownloadTargetKey(config);
  const [revision, setRevision] = useState(0);
  const jobs = useNasDownloadJobs(showJobs, `${targetKey}:${revision}`);
  const locked = busy !== null || jobs.busyIds.length > 0;

  useEffect(() => {
    if (disabled) return;
    mounted.current = true;
    let cancelled = false;
    setBusy("load");
    setError(null);
    const apply = (saved: NasDownloadConfig) => {
      // A fresh, unconfigured profile disables this effect as soon as preference changes.
      setBusy(current => current === "load" ? null : current);
      setConfig(saved);
      setPreference(current => current ?? isNasDownloadConfigured(saved));
    };
    // A save started on a previous visit may finish after this screen reopens.
    const unsubscribe = subscribeNasConnection(saved => {
      cancelled = true;
      setRevision(value => value + 1);
      setDraftMode(null);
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
  }, [attempt, disabled]);

  useEffect(() => {
    if (starting && config) card.current?.scrollIntoView?.({ block: "center" });
  }, [starting, config]);

  const toggle = (next: boolean) => {
    try {
      saveNasDownloadPreference(next);
    } catch {
      setPreferenceError(true);
      return;
    }
    setPreferenceError(false);
    setPreference(next);
    setStarting(false);
    onSaved?.();
    setStatus(null);
    setError(null);
    if (!next) { setDraftMode(null); setConfig(null); }
  };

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
      // Older standalone profiles were implicitly enabled. A deliberate
      // native setup also opts this device into resuming its jobs at startup.
      if (isNasDownloadConfigured(saved) && (!enabled || (saved.mode === "native" && readNasDownloadPreference() !== true))) toggle(true);
      if (saved.status) setStatus(saved.status);
      else if (isNasDownloadConfigured(saved)) {
        await inspect().catch(cause => {
          if (mounted.current) setError(nasDownloadError("检测下载服务失败", cause));
        });
      }
    } catch (cause) {
      throw new Error(nasDownloadError(input.mode === "native" ? "保存原生下载目标失败" : "保存设置或连接下载服务失败", cause));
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
      <Database aria-hidden="true" size={20} weight="duotone" />自建库下载
    </h2>
    <SettingsHelp label="了解自建库下载">
      将 ASMR.ONE 作品保存到 Kikoeru。原生下载使用选定的作品根目录。使用独立服务时，保存目录和目标库由当前下载服务决定。切换浏览的资料库不会改变保存位置。
    </SettingsHelp>
    <label className="settings-toggle-field">
      <input type="checkbox" role="switch" className="visually-hidden" aria-label="启用自建库下载"
        checked={enabled} disabled={locked}
        onChange={event => toggle(event.target.checked)} />
      <span className="settings-toggle-state" aria-hidden="true" />
    </label>
  </div>;
  return (
    <div className="settings-section">
      <section ref={card} className="settings-card settings-connection-card" aria-labelledby="nas-download-heading">
        <div className="settings-connection-row nas-download-heading">
          {heading}
          {editing ? <div className="appearance-picker nas-download-modes" role="radiogroup" aria-label="下载方式">
              {(["native", "independent"] as const).map(value => <label key={value}>
                <input className="visually-hidden" type="radio" name="nasDownloadMode" value={value} checked={mode === value}
                  disabled={locked} onChange={() => { setDraftMode(value); edit(); }} />
                <span>{modes[value]}</span>
              </label>)}
            </div> : <span className="settings-field-hint">
              {busy === "load" ? "正在读取下载设置…" : config?.serviceUrl ? "已有连接，开启即可使用" : "通过 Kikoeru 原生下载或独立下载服务，将 ASMR.ONE 作品保存到自建库"}
            </span>}
        </div>
        {editing && independent && <>
          {savedMode && mode !== savedMode && <p className="settings-field-hint">
            当前仍使用{modes[savedMode]}。验证成功后才会切换。
          </p>}
          {mode === "native"
            ? <NativeDownloadForm key={JSON.stringify([kikoeruRootId, kikoeru, targetKey])} current={native}
              kikoeruRootId={kikoeruRootId} kikoeru={kikoeru} disabled={locked} enableOnSave={!enabled} onSave={save}
              onEdit={edit} testButton={testButton} />
            : <ServiceConnectionForm service="NAS" heading={<span className="settings-field-hint">下载服务</span>}
              settings={independent} inactive={!!native} startAdding={starting || !!native} enableOnSave={!enabled}
              kikoeru={kikoeru} onSetup={save} disabled={locked} onEdit={edit}>
              {independent.hasToken && (native
                ? <button type="button" disabled={locked} className="settings-save-button"
                  onClick={() => void save({ serviceUrl: independent.serviceUrl }).catch(cause => setError(cause.message))}>切换到独立服务</button>
                : testButton)}
            </ServiceConnectionForm>}
        </>}
        {preferenceError && <p className="settings-error" role="alert">自建库下载开关保存失败，请重试。</p>}
        {error ? <p className="nas-download-error" role="alert">{error}</p> : null}
        {!disabled && config === null && busy === null ? <button className="nas-download-secondary" type="button" onClick={() => setAttempt((value) => value + 1)}>重新读取下载设置</button> : null}
        {status ? <div className="nas-download-status" aria-label="下载服务状态">
          <dl>
            {status.native ? <div><dt>目录监控</dt><dd>{status.watcherEnabled ? "已开启" : "未开启"}</dd></div>
              : <div><dt>独立代理</dt><dd data-ok={status.proxyConfigured && status.proxyOnline}>{!status.proxyConfigured ? "未配置" : status.proxyOnline ? "正常" : "不可用"}</dd></div>}
            {!status.native && <div><dt>ASMR.ONE</dt><dd data-ok={status.sourceOnline}>{status.sourceOnline ? "可访问" : "不可访问"}</dd></div>}
            <div><dt>Kikoeru</dt><dd data-ok={status.kikoeruOnline}>{status.kikoeruOnline ? "已连接" : "未连接"}</dd></div>
            {!status.native && <div><dt>作品目录</dt><dd data-ok={status.libraryWritable}>{status.libraryWritable ? "可写入" : "不可写入"}</dd></div>}
            {!status.native && <div><dt>剩余空间</dt><dd>{formatNasBytes(status.freeBytes)}</dd></div>}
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
