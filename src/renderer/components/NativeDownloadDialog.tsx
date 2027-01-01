import { X } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { isNasDownloadConfigured, type NasDownloadNativeConfig, type NasDownloadNativeTargets } from "../../shared/nasDownload";
import type { LibraryRootSummary } from "../../shared/types";
import { api } from "../api/client";
import { nasDownloadError } from "../hooks/useNasDownloadJobs";
import { ModalDialog } from "./ModalDialog";

export type NativeDownloadRoot = Pick<LibraryRootSummary, "id" | "path">;

export function NativeDownloadDialog({ root, workId, current, onSaved, onClose }: {
  root: NativeDownloadRoot;
  workId: string;
  current?: NasDownloadNativeConfig;
  onSaved: (target: NasDownloadNativeConfig) => void;
  onClose: () => void;
}) {
  const [targets, setTargets] = useState<NasDownloadNativeTargets>();
  const [folder, setFolder] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    setTargets(undefined);
    setFolder("");
    setError("");
    void api.invoke<NasDownloadNativeTargets>(channels.nasDownloadNativeTargets, { kikoeruRootId: root.id })
      .then(result => {
        if (cancelled) return;
        const { libraries } = result;
        if (!libraries.length) throw new Error("没有可用的本地音声库，请检查 Kikoeru 的目录和账号权限。");
        setTargets(result);
        setFolder(current && libraries.includes(current.rootFolderName) ? current.rootFolderName
          : libraries.length === 1 ? libraries[0] : "");
      }).catch(cause => {
        if (!cancelled) setError(nasDownloadError("读取可用目录失败", cause));
      });
    return () => { cancelled = true; };
  }, [root.id, current, attempt]);

  const save = async () => {
    if (saving || !folder || !targets?.libraries.includes(folder)) return;
    setError("");
    setSaving(true);
    try {
      const saved = await api.invoke<NasDownloadNativeConfig>(channels.nasDownloadConfigure,
        { mode: "native", kikoeruRootId: root.id, rootFolderName: folder });
      if (!isNasDownloadConfigured(saved) || saved.mode !== "native" || saved.kikoeruRootId !== root.id
          || saved.rootFolderName !== folder) throw new Error("保存位置已变更，请重新选择。");
      onSaved(saved);
    } catch (cause) {
      setError(nasDownloadError("保存目录失败", cause));
      setSaving(false);
    }
  };

  return <ModalDialog titleId="native-target-title" descriptionId="native-target-description"
    className="nas-selection-dialog native-target-dialog" busy={saving} onClose={onClose}>
    <div className="nas-selection-heading">
      <h3 id="native-target-title">选择保存位置</h3>
      <button className="nas-selection-close" type="button" aria-label="关闭保存位置选择" disabled={saving} onClick={onClose}>
        <X size={20} aria-hidden="true" />
      </button>
    </div>
    <p className="nas-selection-work">Kikoeru 原生下载 · {workId}</p>
    <p id="native-target-description">选择音声库，下次保存时会沿用这个目录。<br />
      <bdi>{targets?.serverUrl ?? root.path}</bdi>
    </p>
    {targets ? <label className="native-target-field">作品根目录
      <select name="rootFolderName" value={folder} title={folder || undefined} disabled={saving}
        onChange={event => { setFolder(event.target.value); setError(""); }}>
        <option value="" disabled>请选择本地目录</option>
        {targets.libraries.map(name => <option key={name} value={name}>{name}</option>)}
      </select>
    </label> : !error && <p className="nas-selection-loading" role="status">正在读取可用目录…</p>}
    {error && <p role="alert" className="nas-download-error">{error}</p>}
    <div className="nas-selection-footer">
      <button type="button" className="nas-download-secondary" disabled={saving} onClick={onClose}>取消</button>
      {error && <button className="nas-download-secondary" type="button" onClick={() => setAttempt(value => value + 1)}>重新读取目录</button>}
      {targets && <button type="button" className="nas-selection-confirm" disabled={!folder || saving} onClick={() => void save()}>
        {saving ? "正在验证…" : "继续选择文件"}
      </button>}
    </div>
  </ModalDialog>;
}
