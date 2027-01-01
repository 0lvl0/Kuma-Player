import { useState, type ReactNode } from "react";
import { channels } from "../../main/ipc/channels";
import type { NasDownloadNativeConfig, NasDownloadNativeInput, NasDownloadNativeTargets } from "../../shared/nasDownload";
import { api } from "../api/client";
import { nasDownloadError } from "../hooks/useNasDownloadJobs";

interface NativeDownloadFormProps {
  current?: NasDownloadNativeConfig;
  kikoeru?: string;
  kikoeruRootId?: number;
  disabled: boolean;
  enableOnSave: boolean;
  onSave: (input: NasDownloadNativeInput) => Promise<void>;
  onEdit: () => void;
  testButton: ReactNode;
}

// The browsing connection is only a candidate. Keep showing the saved target
// until the host has verified the new server, account and writable directory.
export function NativeDownloadForm({ current, kikoeru, kikoeruRootId, disabled, enableOnSave, onSave, onEdit, testButton }: NativeDownloadFormProps) {
  const [targets, setTargets] = useState<NasDownloadNativeTargets | null>(null);
  const [directory, setDirectory] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = disabled || busy;
  const read = async () => {
    if (!kikoeruRootId || locked) return;
    onEdit();
    setBusy(true);
    setError("");
    setTargets(null);
    try {
      const next = await api.invoke<NasDownloadNativeTargets>(channels.nasDownloadNativeTargets, { kikoeruRootId });
      const previous = current?.kikoeruRootId === kikoeruRootId ? current.rootFolderName : "";
      setDirectory(next.libraries.includes(previous) ? previous : next.libraries.length === 1 ? next.libraries[0] : "");
      setTargets(next);
    } catch (cause) {
      setError(nasDownloadError("读取可用目录失败", cause));
    } finally { setBusy(false); }
  };
  const save = async () => {
    if (!kikoeruRootId || !directory || !targets?.libraries.includes(directory) || locked) return;
    setError("");
    try {
      await onSave({ mode: "native", kikoeruRootId, rootFolderName: directory });
      setTargets(null);
    } catch (cause) { setError(cause instanceof Error ? cause.message : "保存原生下载目标失败，请重试。"); }
  };
  const watcherEnabled = targets?.watcherEnabled ?? current?.watcherEnabled;
  const showServer = !current || targets || current.kikoeruRootId !== kikoeruRootId || current.serviceUrl !== kikoeru;
  const readButton = <button className="settings-secondary-button" type="button" disabled={locked} onClick={() => void read()}>
    {busy ? "读取中…" : targets || error ? "重新读取目录" : current ? "更换目录" : "读取可用目录"}
  </button>;
  return <form className="settings-section" aria-label="Kikoeru 原生下载设置" aria-busy={locked}
    onSubmit={event => { event.preventDefault(); void save(); }}>
    {current && <div className="settings-connection-row">
      <span className="settings-field-hint">当前保存位置</span>
      <div className="nas-native-target"><bdi>{current.serviceUrl}</bdi><strong>{current.rootFolderName}</strong></div>
      {!targets && <div className="settings-connection-actions">{!busy && testButton}{!showServer && readButton}</div>}
    </div>}
    {kikoeruRootId && kikoeru ? <>
      {showServer && <div className="settings-connection-row">
        <span className="settings-field-hint">{current ? "从当前连接选择" : "Kikoeru 服务器"}</span>
        <bdi className="nas-native-target">{targets?.serverUrl ?? kikoeru}</bdi>
        {readButton}
      </div>}
      {targets && (targets.libraries.length ? <label>作品根目录
        <select name="rootFolderName" value={directory} title={directory || undefined} required disabled={locked}
          onChange={event => { setDirectory(event.target.value); setError(""); }}>
          <option value="" disabled>请选择本地目录</option>
          {targets.libraries.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </label> : <p role="alert" className="settings-error">没有可用的本地目录，请检查 Kikoeru 的根目录和当前账号的下载权限。</p>)}
    </> : <p className="settings-field-hint">请先在设置中连接 Kikoeru 并登录有下载权限的账号，再选择作品根目录。也可以使用独立下载服务。</p>}
    {watcherEnabled == null
      ? <p className="settings-field-hint">由 Kikoeru 直接下载，仅列出当前账号有权限的本地目录。</p>
      : <p className="settings-field-hint">{watcherEnabled
        ? "Kikoeru 已开启目录监控，下载完成后等待自动入库。"
        : "Kikoeru 未开启目录监控，播放器会在下载完成后通知 Kikoeru 扫描入库。"}</p>}
    {error && <p className="settings-error" role="alert">{error}</p>}
    {targets && <div className="settings-card-footer">
      {targets.libraries.length > 0 && <button type="submit" className="settings-save-button" disabled={locked || !directory}>
        {enableOnSave ? "验证并启用" : "保存下载设置"}
      </button>}
      <button className="settings-secondary-button" type="button" disabled={locked}
        onClick={() => { setTargets(null); setError(""); }}>取消</button>
    </div>}
  </form>;
}
