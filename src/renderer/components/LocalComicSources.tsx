import { ArrowsClockwise, CaretRight, FolderOpen, HardDrives, Plus, X } from "@phosphor-icons/react";
import { type ReactNode, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { LocalComicRoot } from "../../shared/voiceComics";
import libraryArt from "../assets/kuma-cloud-library.webp";
import { ModalDialog } from "./ModalDialog";
import type { VoiceComicLibraryViewProps } from "./VoiceComicLibraryView";

export interface LocalComicControls {
  active: boolean;
  hasServer: boolean;
  serverName?: string;
  loading?: boolean;
  mobile?: boolean;
  roots: readonly LocalComicRoot[];
  pending: boolean;
  message?: string | null;
  error?: string | null;
  select: (local: boolean) => void;
  add: () => void;
  refresh: () => void;
  remove: (id: number) => void;
  onlineMetadata?: boolean;
  setOnlineMetadata?: (enabled: boolean) => void;
  onRefreshMetadata?: () => void;
}

interface SourcesProps {
  local: LocalComicControls;
  onOpenSettings?: () => void;
}

export function LocalComicMetadata({ local }: { local: LocalComicControls }) {
  const description = useId();
  const { setOnlineMetadata } = local;
  if (!setOnlineMetadata) return null;
  return <label className="settings-toggle-field comic-metadata">
    <span>
      <strong>在线补全资料</strong>
      <small id={description}>按作品编号从 DLsite 补全标题、封面和标签。</small>
    </span>
    <input type="checkbox" role="switch" className="visually-hidden" aria-label="在线补全资料"
      aria-describedby={description} checked={local.onlineMetadata !== false} disabled={local.pending}
      onChange={event => setOnlineMetadata(event.target.checked)} />
    <span className="settings-toggle-state" aria-hidden="true" />
  </label>;
}

export function ComicSourceChooser({ local, onOpenSettings }: SourcesProps) {
  const id = useId();
  return <div className="comic-source-start">
    <img src={libraryArt} alt="" />
    <h2 id={id}>已部署音声漫画服务吗？</h2>
    <div role="group" aria-labelledby={id} className="comic-source-choices">
      <button type="button" aria-label="本地音声漫画" aria-describedby={`${id}-local`}
        disabled={local.pending} onClick={local.add}>
        <FolderOpen size={24} aria-hidden="true" />
        <span><strong>本地音声漫画</strong><small id={`${id}-local`}>没有，直接选择文件夹</small></span>
        <CaretRight size={18} aria-hidden="true" />
      </button>
      <button type="button" aria-label="远程音声漫画" aria-describedby={`${id}-remote`}
        disabled={local.pending || !onOpenSettings} onClick={onOpenSettings}>
        <HardDrives size={24} aria-hidden="true" />
        <span><strong>远程音声漫画</strong><small id={`${id}-remote`}>有，填写服务地址和密钥</small></span>
        <CaretRight size={18} aria-hidden="true" />
      </button>
    </div>
  </div>;
}

export function ComicSourceSwitcher({ local, onOpenSettings, mobile }: SourcesProps & { mobile?: boolean }) {
  const { roots, active, pending } = local;
  // Adding a source selects it only once the picker or connection succeeds.
  return <div className={mobile ? "library-switcher" : "comic-source-switch"} data-group={mobile ? "comics" : undefined}
    role="group" aria-label="音声漫画来源">
    <button type="button" aria-pressed={active} disabled={pending}
      data-requires-setup={mobile && !roots.length || undefined}
      onClick={() => !active && (roots.length ? local.select(true) : local.add())}>
      {mobile && active && <span className="library-switcher-marker" aria-hidden="true" />}
      {!mobile && <FolderOpen size={18} aria-hidden="true" />}本地音声漫画
    </button>
    <button type="button" aria-pressed={!active} disabled={pending || (!local.hasServer && !onOpenSettings)}
      data-requires-setup={mobile && !local.hasServer || undefined}
      onClick={() => active && (local.hasServer ? local.select(false) : onOpenSettings?.())}>
      {mobile && !active && <span className="library-switcher-marker" aria-hidden="true" />}
      {!mobile && <HardDrives size={18} aria-hidden="true" />}远程音声漫画
    </button>
  </div>;
}

export function LocalComicSources({ local, onOpenSettings, onManage, count }: SourcesProps & {
  onManage: () => void;
  count: ReactNode;
}) {
  const { roots, active, pending } = local;
  const Icon = active ? FolderOpen : HardDrives;
  const name = active ? (roots.length === 1 ? roots[0].name : `${roots.length} 个文件夹`)
    : local.serverName || "远程音声漫画";
  return <div className="comic-source-bar">
    <ComicSourceSwitcher local={local} onOpenSettings={onOpenSettings} />
    <div className="comic-current-source">
      <Icon size={20} aria-hidden="true" />
      <strong title={name}>{name}</strong>
      {count}
      {active ? <button type="button" aria-haspopup="dialog" onClick={onManage}>
        {roots.length === 1 ? "更换文件夹" : "管理文件夹"}
      </button> : onOpenSettings && <button type="button" disabled={pending} onClick={onOpenSettings}>更换服务</button>}
    </div>
  </div>;
}

interface ManagerProps extends SourcesProps {
  onClose: () => void;
  scan?: VoiceComicLibraryViewProps["scan"];
  onReconnect?: () => void;
}

export function ComicSourceManager(props: ManagerProps) {
  return createPortal(<ComicFolders {...props} />, document.body);
}

function SourceAction({ label, children, disabled, onClick }: {
  label: string; children: ReactNode; disabled?: boolean; onClick: () => void;
}) {
  const hint = useId();
  return <div className="comic-source-action">
    <button type="button" disabled={disabled} aria-describedby={hint} onClick={onClick}>{label}</button>
    <small id={hint}>{children}</small>
  </div>;
}

function ComicFolders({ local, onOpenSettings, onClose, scan, onReconnect }: ManagerProps) {
  const id = useId();
  const done = useRef<HTMLButtonElement>(null);
  const [removing, setRemoving] = useState<number | null>(null);
  const folder = local.roots.find(root => root.id === removing);
  const mobile = local.mobile ?? window.dlsitePlayer?.isMobile;
  const { onRefreshMetadata } = local;
  const run = (action: () => void) => { onClose(); action(); };
  if (folder) return <ModalDialog key="remove" className="comic-folders" role="alertdialog"
    titleId={id} descriptionId={`${id}-message`} onClose={() => setRemoving(null)}>
    <h3 id={id}>移除「{folder.name}」？</h3>
    <p className="dialog-description" id={`${id}-message`}>
      {folder.path && <small>{folder.path}</small>}
      {(folder.imported ?? mobile)
        ? "会删除 Kuma 中的作品索引和导入的本机副本。原文件夹和文件会保留。"
        : "仅从漫画库移除这个文件夹的索引。原文件夹和文件会保留。"}
    </p>
    <div className="dialog-actions">
      <button type="button" onClick={() => setRemoving(null)}>取消</button>
      <button type="button" className="danger-button" disabled={local.pending}
        onClick={() => run(() => local.remove(folder.id))}>确认移除</button>
    </div>
  </ModalDialog>;

  const folders = <ul>
    {local.roots.map(root => <li key={root.id}>
      <div>
        <strong title={root.name}>{root.name}</strong>
        {root.path && <small>{root.path}</small>}
      </div>
      <span>{root.workCount} 部</span>
      <button type="button" aria-label={`移除 ${root.name}`} disabled={local.pending} onClick={() => setRemoving(root.id)}>
        {mobile ? "移除" : <X size={16} aria-hidden="true" />}
      </button>
    </li>)}
  </ul>;
  const metadata = <>
    <LocalComicMetadata local={local} />
    {(local.error || local.message) && <small role={local.error ? "alert" : "status"}>{local.error || local.message}</small>}
  </>;

  if (mobile) {
    const remoteSettings = (onOpenSettings || scan || onReconnect) && <section key="remote">
      <h4>远程音声漫画</h4>
      {local.hasServer && local.serverName && <small>当前服务 · {local.serverName}</small>}
      {onReconnect && <SourceAction label="重新连接" onClick={() => run(onReconnect)}>
        使用当前服务地址重试，不修改已保存的连接。
      </SourceAction>}
      {onOpenSettings && <SourceAction label={local.hasServer ? "更换服务" : "连接服务"}
        disabled={local.pending} onClick={() => run(onOpenSettings)}>
        {local.hasServer ? "切换已保存的服务，或添加新连接。" : "填写服务地址和访问密钥，浏览远程作品。"}
      </SourceAction>}
      {scan && <SourceAction label="扫描远程目录" disabled={scan.disabled || scan.scanUnavailable} onClick={() => run(scan.start)}>
        {scan.scanUnavailable ? "当前服务未开放扫描，请联系管理员。"
          : scan.disabled && scan.message ? scan.message
          : "扫描服务器上的文件，更新所有设备共用的漫画目录。"}
      </SourceAction>}
    </section>;
    const localSettings = <section key="local">
      <h4>本地音声漫画</h4>
      <SourceAction label="添加文件夹" disabled={local.pending} onClick={() => run(local.add)}>
        将所选文件夹中的漫画复制到本机，保留原文件。
      </SourceAction>
      {local.roots.length > 0 && <>
        {folders}
        <SourceAction label="重新扫描" disabled={local.pending} onClick={() => run(local.refresh)}>
          只检查已导入的本机副本。要导入新作品，请重新添加文件夹。
        </SourceAction>
      </>}
      {metadata}
      {local.roots.length > 0 && local.onlineMetadata !== false && onRefreshMetadata &&
        <SourceAction label="更新作品信息" disabled={local.pending} onClick={() => run(onRefreshMetadata)}>
          从 DLsite 更新已导入作品的资料，保留本机文件名。
        </SourceAction>}
    </section>;
    return <ModalDialog key="folders" className="comic-folders comic-source-panel" titleId={id} initialFocusRef={done} onClose={onClose}>
      <div className="comic-folder-heading">
        <h3 id={id}>来源设置</h3>
        <button ref={done} type="button" onClick={onClose}>完成</button>
      </div>
      <div className="comic-source-content">
        {local.active ? localSettings : remoteSettings}
        {local.active ? remoteSettings : localSettings}
      </div>
    </ModalDialog>;
  }

  return <ModalDialog key="folders" className="comic-folders" titleId={id} initialFocusRef={done} onClose={onClose}>
    <div className="comic-folder-heading">
      <h3 id={id}>管理来源</h3>
      <button ref={done} type="button" onClick={onClose}>完成</button>
    </div>
    <div className="comic-folder-heading comic-folder-section">
      <h4><FolderOpen size={18} aria-hidden="true" />本地音声漫画</h4>
      <button type="button" disabled={local.pending} onClick={() => run(local.add)}>
        <Plus size={16} aria-hidden="true" />添加文件夹
      </button>
    </div>
    {local.roots.length > 0 && <>
      {folders}
      <div className="comic-folder-tools">
        <button type="button" disabled={local.pending} onClick={() => run(local.refresh)}>
          <ArrowsClockwise size={16} aria-hidden="true" />重新扫描
        </button>
        {local.onlineMetadata !== false && onRefreshMetadata && <button type="button" disabled={local.pending}
          onClick={() => run(onRefreshMetadata)}>更新作品信息</button>}
      </div>
    </>}
    {metadata}
    {onOpenSettings && <div className="comic-folder-heading comic-folder-section">
      <h4><HardDrives size={18} aria-hidden="true" />远程音声漫画</h4>
      <button type="button" disabled={local.pending} onClick={() => run(onOpenSettings)}>
        {local.hasServer ? "更换服务" : "连接服务"}<CaretRight size={15} aria-hidden="true" />
      </button>
    </div>}
  </ModalDialog>;
}
