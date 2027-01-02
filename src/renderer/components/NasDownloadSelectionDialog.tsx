import { CaretDown, CaretRight, Folder, File, X } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { NasDownloadConfig, NasDownloadEntry, NasDownloadPreview } from "../../shared/nasDownload";
import { ModalDialog } from "./ModalDialog";
import { NativeDownloadTarget } from "./NasDownloadJobs";

interface EntryNode { path: string; name: string; entry?: NasDownloadEntry; children: Map<string, EntryNode>; leaves: string[] }

export function buildTree(entries: NasDownloadEntry[]) {
  const root: EntryNode = { path: "", name: "", children: new Map(), leaves: [] };
  for (const entry of entries) {
    let parent = root;
    for (const name of entry.path.split("/")) {
      let child = parent.children.get(name);
      if (!child) {
        child = { path: parent.path ? `${parent.path}/${name}` : name, name, children: new Map(), leaves: [] };
        parent.children.set(name, child);
      }
      parent = child;
    }
    parent.entry = entry;
  }
  const collect = (node: EntryNode): string[] => {
    node.leaves = node.children.size ? [...node.children.values()].flatMap(collect) : [node.path];
    return node.leaves;
  };
  collect(root);
  return root;
}

export function bytesLabel(bytes: number) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

interface TreeProps {
  node: EntryNode; selected: Set<string>; toggle: (paths: string[], checked: boolean) => void; depth: number;
  unavailable?: ReadonlyMap<string, string>;
  missingSize?: (path: string) => ReactNode;
}

const pageSize = 100;

export function EntryList({ node, selected, toggle, depth, unavailable, missingSize }: TreeProps) {
  const [page, setPage] = useState(0);
  const children = useMemo(() => [...node.children.values()], [node]);
  const pageCount = Math.ceil(children.length / pageSize);
  return <ul>
    {pageCount > 1 ? <li className="nas-selection-row">
      <label>分段显示
        <select aria-label={`切换${node.path || "根目录"}的显示范围`} value={page} onChange={(event) => setPage(Number(event.target.value))}>
          {Array.from({ length: pageCount }, (_, index) =>
            <option value={index} key={index}>{index * pageSize + 1}–{Math.min(children.length, (index + 1) * pageSize)}</option>)}
        </select>
        共 {children.length} 项
      </label>
    </li> : null}
    {children.slice(page * pageSize, (page + 1) * pageSize).map((child) =>
      <EntryRow key={child.path} node={child} selected={selected} toggle={toggle} depth={depth} unavailable={unavailable} missingSize={missingSize} />)}
  </ul>;
}

function EntryRow({ node, selected, toggle, depth, unavailable, missingSize }: TreeProps) {
  const [expanded, setExpanded] = useState(depth === 0 && node.leaves.length <= pageSize);
  const checkbox = useRef<HTMLInputElement>(null);
  const leaves = unavailable ? node.leaves.filter(path => !unavailable.has(path)) : node.leaves;
  const count = leaves.filter((path) => selected.has(path)).length;
  const checked = leaves.length > 0 && count === leaves.length;
  const mixed = count > 0 && !checked;
  const directory = node.children.size > 0 || node.entry?.type === "directory";
  useEffect(() => { if (checkbox.current) checkbox.current.indeterminate = mixed; }, [mixed]);
  return <li>
    <div className="nas-selection-row" style={{ paddingLeft: unavailable ? `min(${6 + depth * 16}px, 20%)` : `${10 + depth * 20}px` }}>
      {node.children.size ? <button className="nas-selection-expand" type="button" aria-label={`${expanded ? "收起" : "展开"} ${node.path}`}
        aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        {expanded ? <CaretDown size={16} /> : <CaretRight size={16} />}
      </button> : <span className="nas-selection-expand-spacer" />}
      <label title={node.path}>
        <input ref={checkbox} type="checkbox" aria-label={`选择 ${node.path}`} checked={checked} disabled={!leaves.length}
          onChange={(event) => toggle(leaves, event.target.checked)} />
        {directory ? <Folder size={18} aria-hidden="true" /> : <File size={18} aria-hidden="true" />}
        <span className="nas-selection-name">{node.name}</span>
      </label>
      <span className="nas-selection-size">{directory ? (leaves.length ? `${count}/${leaves.length} 项` : "无可选项")
        : unavailable?.get(node.path) ?? (node.entry?.size == null
          ? missingSize?.(node.path) ?? "大小未知" : bytesLabel(node.entry.size))}</span>
    </div>
    {expanded && node.children.size ? <EntryList node={node} selected={selected} toggle={toggle} depth={depth + 1} unavailable={unavailable} missingSize={missingSize} /> : null}
  </li>;
}

function Selection({ preview, submitting, native, reselect, onConfirm }: {
  preview: NasDownloadPreview; submitting: boolean; native: boolean; reselect: boolean; onConfirm: (paths: string[]) => void;
}) {
  const tree = useMemo(() => buildTree(preview.entries), [preview.entries]);
  const [selected, setSelected] = useState(() => new Set(reselect ? [] : tree.leaves));
  const files = preview.entries.filter((entry) => entry.type === "file" && selected.has(entry.path));
  const size = files.reduce((total, file) => total + (file.size ?? 0), 0);
  const unknown = files.filter((file) => file.size === null).length;
  const toggle = (paths: string[], checked: boolean) => setSelected((previous) => {
    const next = new Set(previous);
    for (const path of paths) { if (checked) next.add(path); else next.delete(path); }
    return next;
  });
  const selectedPaths = (node: EntryNode): string[] => {
    if (node.entry?.type === "directory" && node.leaves.every((path) => selected.has(path))) return [node.path];
    if (node.children.size) return [...node.children.values()].flatMap(selectedPaths);
    return selected.has(node.path) ? [node.path] : [];
  };
  return <>
    <p className="nas-selection-work" title={preview.title}>{preview.workId} · {preview.title}</p>
    <div className="nas-selection-toolbar">
      <span>{native ? "请至少选择一个音频或视频文件" : "勾选需要保存的文件夹或文件"}</span>
      <div className="nas-download-actions">
        <button className="nas-download-secondary" type="button" disabled={submitting} onClick={() => setSelected(new Set(tree.leaves))}>全选</button>
        <button className="nas-download-secondary" type="button" disabled={submitting} onClick={() => setSelected(new Set())}>全不选</button>
      </div>
    </div>
    <div className="nas-selection-tree">
      <fieldset className="nas-selection-fieldset" disabled={submitting} aria-label="下载内容">
        <EntryList node={tree} selected={selected} toggle={toggle} depth={0} />
      </fieldset>
    </div>
    <div className="nas-selection-footer">
      <p aria-live="polite">已选 <strong>{files.length}</strong> / {preview.totalFiles} 个文件 · {bytesLabel(size)}
        {unknown ? <small>另有 {unknown} 个文件大小未知</small> : null}</p>
      <button className="nas-selection-confirm" type="button" disabled={submitting || files.length === 0}
        onClick={() => onConfirm(selectedPaths(tree))}>{submitting ? "正在检查并提交…" : "保存所选内容"}</button>
    </div>
  </>;
}

export function NasDownloadSelectionDialog({ config, preview, preparing, submitting, error, onClose, onRetry, onConfirm, onChangeTarget, reselect = false }: {
  config: NasDownloadConfig; reselect?: boolean;
  preview: NasDownloadPreview | null; preparing: boolean; submitting: boolean; error: string | null;
  onClose: () => void; onRetry: () => void; onConfirm: (paths: string[]) => void;
  onChangeTarget?: () => void;
}) {
  return <ModalDialog titleId="nas-selection-title" descriptionId="nas-selection-description"
    className="nas-selection-dialog" busy={submitting} onClose={onClose}>
    <div className="nas-selection-heading">
      <h3 id="nas-selection-title">选择下载内容</h3>
      <button className="nas-selection-close" type="button" aria-label="关闭下载内容选择" disabled={submitting} onClick={onClose}><X size={20} /></button>
    </div>
    <p id="nas-selection-description">
      {config.mode === "native" ? <>
        <NativeDownloadTarget config={config} />
        {onChangeTarget && <button type="button" className="nas-change-target" disabled={submitting}
          onClick={onChangeTarget}>更换目录</button>}<br />
        {config.watcherEnabled ? "目录监控已开启，Kikoeru 会自动扫描入库。" : "目录监控未开启，重开播放器后扫描入库。"}
      </> : <>
        下载服务地址 <bdi>{config.serviceUrl}</bdi><br />
        所选文件将保存到此下载服务配置的 Kikoeru 自建库。
      </>}
      <span className="nas-submit-hint" role="status">{submitting
        ? "正在提交，请等待服务端确认，暂时不要退出播放器。"
        : "提交后请等待服务端确认。"}</span>
    </p>
    {preparing ? <p className="nas-selection-loading" role="status">正在检查库存并读取作品文件…</p> : null}
    {error ? <div className="nas-selection-feedback"><p className="nas-download-error" role="alert">{error}</p>
      <button className="nas-download-secondary" type="button" disabled={preparing || submitting} onClick={onRetry}>重新读取文件列表</button></div> : null}
    {preview && !preparing ? <Selection key={preview.manifestId} preview={preview} native={config.mode === "native"} reselect={reselect} submitting={submitting} onConfirm={onConfirm} /> : null}
  </ModalDialog>;
}
