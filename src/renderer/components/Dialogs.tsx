import { useRef, useState } from "react";
import type { ImportAction } from "../../shared/rendererApi";
import type { LibraryRootSummary, LibraryWorkDirectoryDepth } from "../../shared/types";
import { ModalDialog } from "./ModalDialog";

export type CollectionChange = { action: "rename"; name: string } | { action: "delete" };

export function ManageCollectionDialog({ name, initialDelete = false, onCancel, onSubmit }: {
  initialDelete?: boolean;
  name: string;
  onCancel: () => void;
  onSubmit: (change: CollectionChange) => Promise<void>;
}) {
  const [value, setValue] = useState(name);
  const [confirmDelete, setConfirmDelete] = useState(initialDelete);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canRename = !busy && value.trim() && value.trim() !== name;
  const submit = async (change: CollectionChange) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await onSubmit(change);
      onCancel();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "列表更新失败，请重试。");
      setBusy(false);
    }
  };

  return confirmDelete ? (
    <ModalDialog key="delete" role="alertdialog" busy={busy} onClose={onCancel}
      titleId="delete-collection-title" descriptionId="delete-collection-description">
      <h3 id="delete-collection-title">删除列表「{name}」？</h3>
      <p className="dialog-description" id="delete-collection-description">
        将永久删除此列表及其中的全部关联，包括当前未显示的作品。作品文件、播放进度和其他列表均会保留。
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button disabled={busy} onClick={onCancel} type="button">取消</button>
        <button disabled={busy} className="danger-button" onClick={() => void submit({ action: "delete" })} type="button">
          {busy ? "删除中…" : "确认删除"}
        </button>
      </div>
    </ModalDialog>
  ) : (
    <ModalDialog key="manage" busy={busy} onClose={onCancel} titleId="manage-collection-title">
      <h3 id="manage-collection-title">管理列表</h3>
      <input aria-label="列表名称" value={value} disabled={busy} onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229 && canRename) {
            void submit({ action: "rename", name: value.trim() });
          }
        }}
      />
      {error && <p role="alert">{error}</p>}
      <div className="dialog-actions">
        <button disabled={busy} onClick={() => { setError(""); setConfirmDelete(true); }} type="button">删除列表</button>
        <button disabled={busy} onClick={onCancel} type="button">取消</button>
        <button disabled={!canRename} onClick={() => void submit({ action: "rename", name: value.trim() })} type="button">
          {busy ? "保存中…" : "重命名"}
        </button>
      </div>
    </ModalDialog>
  );
}

export function LibraryDepthDialog({
  onCancel,
  onComicFolder,
  onSubmit,
}: {
  onCancel: () => void;
  onComicFolder?: () => void;
  onSubmit: (workDirectoryDepth: LibraryWorkDirectoryDepth) => void;
}) {
  const [workDirectoryDepth, setWorkDirectoryDepth] = useState<LibraryWorkDirectoryDepth | "comic">(1);

  return (
    <ModalDialog className="library-depth-dialog" onClose={onCancel} titleId="library-depth-dialog-title">
      <h3 id="library-depth-dialog-title">这个文件夹是什么？</h3>
      <p className="dialog-description">选择与文件夹结构匹配的类型，再选取路径。</p>
      <div className="library-depth-options">
        <label className={workDirectoryDepth === 1 ? "selected" : ""}>
          <input
            checked={workDirectoryDepth === 1}
            name="work-directory-depth"
            onChange={() => setWorkDirectoryDepth(1)}
            type="radio"
            value="1"
          />
          <span>
            <strong>主资料库：里面的每个子文件夹是一部作品</strong>
            <small>适合按作品分文件夹存放的音声，每部作品会单独显示。</small>
          </span>
        </label>
        <label className={workDirectoryDepth === 0 ? "selected" : ""}>
          <input
            checked={workDirectoryDepth === 0}
            name="work-directory-depth"
            onChange={() => setWorkDirectoryDepth(0)}
            type="radio"
            value="0"
          />
          <span>
            <strong>单部作品：选中的文件夹本身就是一部作品</strong>
            <small>文件夹内的音轨、图片和子目录会归到同一部作品。</small>
          </span>
        </label>
        {onComicFolder && <label className={workDirectoryDepth === "comic" ? "selected" : ""}>
          <input type="radio" name="work-directory-depth" value="comic"
            checked={workDirectoryDepth === "comic"} onChange={() => setWorkDirectoryDepth("comic")} />
          <span>
            <strong>本地音声漫画</strong>
            <small>自动合并同一作品的不同视频版本。</small>
          </span>
        </label>}
      </div>
      <div className="dialog-actions">
        <button onClick={onCancel} type="button">取消</button>
        <button onClick={() => workDirectoryDepth === "comic" ? onComicFolder?.() : onSubmit(workDirectoryDepth)}
          disabled={workDirectoryDepth === "comic" && !onComicFolder} type="button">选择文件夹</button>
      </div>
    </ModalDialog>
  );
}

export function UrlInputDialog({
  description,
  initialValue = "http://",
  placeholder = "http://nas.local:8888",
  title,
  onCancel,
  onSubmit,
}: {
  description?: string;
  initialValue?: string;
  placeholder?: string;
  title: string;
  onCancel: () => void;
  onSubmit: (url: string) => void;
}) {
  const [value, setValue] = useState(initialValue);

  return (
    <ModalDialog
      descriptionId={description ? "url-input-dialog-description" : undefined}
      onClose={onCancel}
      titleId="url-input-dialog-title"
    >
      <h3 id="url-input-dialog-title">{title}</h3>
      {description ? (
        <p className="dialog-description" id="url-input-dialog-description">{description}</p>
      ) : null}
      <input
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229 && value.trim()) onSubmit(value.trim());
        }}
        placeholder={placeholder}
        type="url"
        value={value}
      />
      <div className="dialog-actions">
        <button onClick={onCancel} type="button">取消</button>
        <button disabled={!value.trim()} onClick={() => onSubmit(value.trim())} type="button">确定</button>
      </div>
    </ModalDialog>
  );
}

export function ManageImportDialog({ root, onCancel, onSubmit }: {
  root: LibraryRootSummary;
  onCancel: () => void;
  onSubmit: (op: ImportAction) => Promise<void>;
}) {
  const hidden = root.status === "removed";
  const canForget = hidden && root.canForgetImport === true && (root.workCount === 0 || root.workCount === 1);
  const [confirm, setConfirm] = useState<"delete" | "forget" | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submit = async (op: ImportAction) => {
    if (busy) return;
    setBusy(true);
    try {
      await onSubmit(op);
      onCancel();
    } catch (cause) {
      setBusy(false);
      setError(cause instanceof Error ? cause.message : "操作失败，请重试。");
    }
  };
  const title = confirm === "forget" ? "仅移除失效记录？" : confirm === "delete" ? "永久删除应用内副本" : hidden ? "管理已隐藏的作品" : "隐藏本机作品";
  return <ModalDialog key={confirm ?? "manage"} className="import-dialog" role="alertdialog" titleId="import-title" descriptionId="import-description"
    busy={busy} onClose={onCancel}>
    <h3 id="import-title">{title}</h3>
    <p className="dialog-description" id="import-description">
      「{root.name}」{confirm === "forget"
        ? root.workCount === 1
          ? "的副本目录已缺失。移除记录会清理作品索引和本地编辑资料，不会删除任何文件。"
          : "将从「来源」中移除，不会删除任何文件。移除后无法再通过此记录恢复作品。"
        : confirm === "delete" ? "的应用内文件、编辑资料和播放进度将永久删除，收藏和列表关联也会移除。系统文件中的原件不受影响。"
        : canForget ? "未找到可恢复的音视频。可以重试恢复，或仅移除失效的导入记录。"
        : hidden
          ? "的副本仍占用本机空间。恢复后可从原有进度继续播放，无需重新导入。"
          : "将从资料库和播放列表中隐藏。文件、编辑资料和进度都会保留，仍占用本机空间。可在「本机 → 来源」中恢复或删除副本。"}
    </p>
    {root.lastScannedAt && <p className="dialog-description">上次扫描 {new Date(root.lastScannedAt).toLocaleString("zh-CN")}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="dialog-actions">
      <button type="button" disabled={busy} onClick={onCancel}>取消</button>
      {hidden && !confirm && (canForget || root.workCount > 0) &&
        <button type="button" disabled={busy} onClick={() => { setError(""); setConfirm(canForget ? "forget" : "delete"); }}>
          {canForget ? "仅移除记录" : "删除副本"}
        </button>}
      <button type="button" disabled={busy} className={confirm ? "danger-button" : undefined}
        onClick={() => void submit(confirm ?? (hidden ? "restore" : "hide"))}>
        {busy ? "处理中…" : confirm === "forget" ? "确认移除记录" : confirm === "delete" ? "确认永久删除" : hidden ? "恢复作品" : "隐藏作品"}
      </button>
    </div>
  </ModalDialog>;
}

export function ClearRootIndexDialog({
  root,
  onCancel,
  onConfirm,
}: {
  root: LibraryRootSummary;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <ModalDialog
      descriptionId="clear-root-index-dialog-description"
      initialFocusRef={cancelButtonRef}
      onClose={onCancel}
      role="alertdialog"
      titleId="clear-root-index-dialog-title"
    >
      <h3 id="clear-root-index-dialog-title">移除来源「{root.name}」的索引？</h3>
      <p className="dialog-description" id="clear-root-index-dialog-description">
        将移除该来源的 {root.workCount} 个作品索引及本地编辑的资料，不会删除磁盘或 NAS 上的文件。
        自建列表中的这些作品会暂时隐藏。保留列表归属和播放进度，按原路径重新添加并扫描后可恢复。
      </p>
      <div className="dialog-actions">
        <button onClick={onCancel} ref={cancelButtonRef} type="button">取消</button>
        <button className="danger-button" onClick={onConfirm} type="button">移除索引</button>
      </div>
    </ModalDialog>
  );
}

export function ClearPendingMetadataWorksDialog({
  count,
  onCancel,
  onConfirm,
}: {
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  return (
    <ModalDialog
      descriptionId="clear-pending-metadata-dialog-description"
      initialFocusRef={cancelButtonRef}
      onClose={onCancel}
      role="alertdialog"
      titleId="clear-pending-metadata-dialog-title"
    >
      <h3 id="clear-pending-metadata-dialog-title">清除 {count} 个待同步作品？</h3>
      <p className="dialog-description" id="clear-pending-metadata-dialog-description">
        {window.dlsitePlayer?.isTauri && "正在同步的作品会等本次请求结束，仍在排队的作品将取消同步。已同步或手动编辑的作品会保留。"}
        只会从资料库索引中移除这些作品，不会删除磁盘或 NAS 上的文件。
        自建列表中的这些作品会暂时隐藏。保留列表归属和播放进度，按原路径重新扫描后可恢复。
      </p>
      <div className="dialog-actions">
        <button onClick={onCancel} ref={cancelButtonRef} type="button">取消</button>
        <button className="danger-button" onClick={onConfirm} type="button">清除作品</button>
      </div>
    </ModalDialog>
  );
}
