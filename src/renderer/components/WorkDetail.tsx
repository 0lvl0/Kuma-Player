import { isMobileApp, useCompactMobileLayout } from "../hooks/useCompactMobileLayout";
import { isAsmrServerUrl, kikoeruImageUrl } from "../../shared/kikoeruProvider";
import type { offlineCoverage } from "../hooks/offlineCoverage";
import type { Transfer } from "../hooks/offlineTransfer";
import { isOfflineWorkId } from "../../shared/offline";
import {
  ArrowLeft,
  ArrowSquareOut,
  ArrowsClockwise,
  CalendarBlank,
  CaretDown,
  CaretRight,
  CheckCircle,
  Clock,
  ClosedCaptioning,
  Copy,
  DownloadSimple,
  File,
  FileImage,
  FilmSlate,
  Folder,
  FolderOpen,
  Images,
  MusicNote,
  PencilSimple,
  Play,
  SpinnerGap,
  WarningCircle,
  Waveform,
} from "@phosphor-icons/react";
import { createContext, memo, type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { queueMenuKeys } from "../queueWork";
import { naturalPlayback } from "../trackOrder";
import { DetailSection, DetailToolbar } from "./DetailToolbar";
import { DetailActionMenu } from "./DetailActionMenu";
import { OpenTrackActions } from "../mobile/MobileTrackActions";
import { useTrackWindow, type FolderWindow } from "../mobile/useTrackWindow";
import { audioExtensions } from "../../shared/mediaTypes";
import type { LibraryMediaItem, LibraryRootSummary, LibrarySubtitleItem } from "../../shared/types";
import fallbackCover from "../../../build/icon-source.png";
import type { WorkSummary } from "./types";
import { formatWorkDuration, getDlsiteProductPage, getWorkDisplayCode, getWorkTiming, normalizeWorkMetadata } from "./workMetadata";
import { AsmrPlaylistButton } from "./AsmrPlaylistEditor";
import { NasSaveButton } from "./NasSaveButton";
import { KikoeruSourceHint, type KikoeruSource } from "./KikoeruSourceHint";
import { KikoeruDeleteButton, type KikoeruDeleteResult, type KikoeruDeleteTarget } from "./KikoeruDeleteButton";
import { formatTrackDuration, formatTrackTitle } from "./PlaybackControls";
import { OfflineProgressBar } from "./OfflineProgressBar";
import { CachedAudioBadge, CachedWorkCheck, cachedAudioDescription, downloadedDescription } from "./CachedAudioBadge";
import { loadPlayback, resumeTarget } from "../playbackHistory";
import { useDetailPager } from "../hooks/useDetailPager";
import type { EditField, WorkDrafts, WorkEdit } from "../hooks/useWorkEdits";
import type { DetailSubtitleSelection } from "../hooks/usePlaybackSubtitles";
import { useDetailImageAnchor } from "../hooks/useDetailImageAnchor";
import { useCachedAudio } from "../hooks/useCachedAudio";
import { useWorkGallery } from "../hooks/useWorkGallery";
import { workImageBatch } from "../hooks/workImages";
import { isGatewayUrl } from "../tauri/mediaRecovery";
import { WorkImageTile } from "./WorkImageTile";
import { ArtworkReel } from "./ArtworkReel";
import "./work-detail-stage.css";
import "./work-track-groups.css";

export interface MediaSelection {
  folderQueue?: LibraryMediaItem[];
  imageOrder?: LibraryMediaItem[];
  resume?: boolean;
}

interface WorkDetailProps {
  kikoeruDeleteTarget?: KikoeruDeleteTarget;
  onKikoeruDeleted?: (result: KikoeruDeleteResult) => void;
  onDownload?: () => void;
  coverage?: ReturnType<typeof offlineCoverage>;
  needsCover?: boolean;
  transfer?: Transfer;
  playingOffline?: boolean;
  work: WorkSummary;
  locate?: { fromFiles: boolean };
  backToWork?: boolean;
  selfHostedSource?: KikoeruSource;
  nativeDownloadRoot?: LibraryRootSummary;
  onOpenSelfHosted?: (work: WorkSummary) => void;
  collectionAction?: ReactNode;
  lastPlayedRelativePath?: string;
  preparingPlayback?: boolean;
  onResolvePlayback?: () => void;
  onBack: () => void;
  onSelectMedia: (media: LibraryMediaItem, selection?: MediaSelection) => void;
  onSelectSubtitle: (subtitle: LibrarySubtitleItem) => void;
  subtitleFeedback?: string | null;
  subtitleSelection?: DetailSubtitleSelection;
  onRefreshMetadata?: () => void;
  isRefreshingMetadata?: boolean;
  onRefreshFiles?: () => void;
  isRefreshingFiles?: boolean;
  fileRefreshError?: string | null;
  onMetadataFilter?: (query: string) => void;
  onTagFilter?: (name: string) => void;
  onUpdateWork?: (data: WorkEdit) => void;
  drafts?: WorkDrafts;
  onDiscardEdit?: (field: EditField) => void;
  activeVideo?: LibraryMediaItem | null;
  activeAudio?: LibraryMediaItem | null;
  activeDurationSeconds?: number;
}

interface TreeNode {
  name: string;
  path: string;
  type: "directory" | "file";
  children?: TreeNode[];
  mediaItem?: LibraryMediaItem;
  subtitleItem?: LibrarySubtitleItem;
}

interface TrackGroup {
  key: string;
  start: number;
  directory: string;
  label: string;
  formats: string[];
  tracks: LibraryMediaItem[];
}

type DetailTab = "tracks" | "videos" | "images" | "subtitles" | "files";

const VISIBLE_TAG_COUNT = 8;

function buildTree(
  mediaFiles: LibraryMediaItem[],
  subtitleFiles: LibrarySubtitleItem[],
): TreeNode[] {
  const root: TreeNode[] = [];

  function insertFile(
    relativePath: string,
    item: LibraryMediaItem | LibrarySubtitleItem,
  ) {
    const parts = relativePath.split(/[/\\]/).filter(Boolean);
    let currentLevel = root;

    for (let index = 0; index < parts.length - 1; index += 1) {
      const directoryName = parts[index];
      const directoryPath = parts.slice(0, index + 1).join("/");
      const existing = currentLevel.find(
        (node) => node.name === directoryName && node.type === "directory",
      );

      if (existing) {
        existing.children ??= [];
        currentLevel = existing.children;
        continue;
      }

      const directoryNode: TreeNode = {
        name: directoryName,
        path: directoryPath,
        type: "directory",
        children: [],
      };
      currentLevel.push(directoryNode);
      currentLevel = directoryNode.children!;
    }

    const fileName = parts[parts.length - 1] ?? relativePath;
    const itemId = item.id?.trim();
    const fileNode: TreeNode = {
      name: fileName,
      path: itemId || `${"type" in item ? item.type : "subtitle"}:${relativePath}:${item.path}`,
      type: "file",
    };

    if ("type" in item) {
      fileNode.mediaItem = item;
    } else {
      fileNode.subtitleItem = item;
    }

    currentLevel.push(fileNode);
  }

  mediaFiles.forEach((media) => insertFile(media.relativePath, media));
  subtitleFiles.forEach((subtitle) => insertFile(subtitle.relativePath, subtitle));

  const names = new Intl.Collator("zh-CN", { numeric: true });
  function sortNodes(nodes: TreeNode[]): TreeNode[] {
    return [...nodes]
      .sort((a, b) => {
        if (a.type !== b.type) return a.type === "directory" ? -1 : 1;
        return names.compare(a.name, b.name);
      })
      .map((node) => ({
        ...node,
        children: node.children ? sortNodes(node.children) : undefined,
      }));
  }

  return sortNodes(root);
}

function treeImages(nodes: TreeNode[], images: LibraryMediaItem[] = []): LibraryMediaItem[] {
  for (const node of nodes) {
    if (node.children) treeImages(node.children, images);
    else if (node.mediaItem?.type === "image") images.push(node.mediaItem);
  }
  return images;
}

const trackSuffix = new RegExp(`\\.(${audioExtensions.join("|")}|wave)$`, "i");

function trackFileInfo(fileName: string) {
  const suffix = trackSuffix.exec(fileName);
  if (!suffix?.index) return { title: fileName };
  const format = suffix[1].toUpperCase();
  return { title: fileName.slice(0, suffix.index), format: format === "WAVE" ? "WAV" : format };
}

function groupAudioTracks(tracks: LibraryMediaItem[]): TrackGroup[] {
  const groups: TrackGroup[] = [];

  for (const [start, track] of tracks.entries()) {
    const segments = track.relativePath.split(/[/\\]/).filter(Boolean);
    const { format } = trackFileInfo(segments.pop() ?? "");
    const directory = segments.join("/");
    let group = groups[groups.length - 1];
    if (group?.directory !== directory) {
      group = { key: directory, start, directory, label: directory || "主目录", formats: [], tracks: [] };
      groups.push(group);
    }
    group.tracks.push(track);
    if (format && !group.formats.includes(format)) group.formats.push(format);
  }

  return groups;
}

function DetailEditInput({ label, initialValue, onSave, onCancel }: {
  label: string;
  initialValue: string;
  onSave: (value: string) => void;
  onCancel: () => void;
}) {
  // Compare against the value the user actually opened. A save or metadata
  // refresh can replace the props while the input still contains older text.
  const [original] = useState(initialValue);
  const finished = useRef(false);
  function finish(value?: string) {
    // Saving can move focus before React unmounts this input.
    if (finished.current) return;
    finished.current = true;
    if (value === undefined || value.trim() === original.trim()) onCancel();
    else onSave(value.trim());
  }

  return <input
    aria-label={label}
    autoFocus
    defaultValue={original}
    onBlur={event => finish(event.currentTarget.value)}
    onKeyDown={event => {
      if (event.key !== "Enter" && event.key !== "Escape") return;
      event.stopPropagation();
      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      // WebView2 can drop focusout. Commit the current text directly on Enter.
      finish(event.key === "Enter" ? event.currentTarget.value : undefined);
    }}
  />;
}

function EditFailure({ label, error, onRetry, onDiscard }: {
  label: string;
  error: string;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  return <div className="work-edit-feedback" role="alert">
    <span>{label}未保存，草稿已保留。{error}</span>
    <button type="button" onClick={onRetry}>重试保存{label}</button>
    <button type="button" onClick={onDiscard}>放弃{label}草稿</button>
  </div>;
}

function getFileName(relativePath: string): string {
  return relativePath.split(/[/\\]/).filter(Boolean).pop() ?? relativePath;
}

function getParentPath(relativePath: string): string {
  const parts = relativePath.split(/[/\\]/).filter(Boolean);
  return parts.length > 1 ? parts.slice(0, -1).join(" / ") : "主目录";
}

function getFileTypeLabel(node: TreeNode): string {
  if (node.mediaItem) {
    switch (node.mediaItem.type) {
      case "audio": return "音频";
      case "video": return "视频";
      case "image": return "图片";
    }
  }
  if (node.subtitleItem) return "字幕";
  return "文件";
}

function formatFileSize(bytes?: number): string | null {
  if (bytes == null || bytes < 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function mediaItemKey(media: LibraryMediaItem): string {
  return media.id ?? media.path ?? media.url;
}

function getFileActionLabel(node: TreeNode): string | undefined {
  if (node.mediaItem) {
    switch (node.mediaItem.type) {
      case "audio": return `播放音轨 ${node.name}`;
      case "video": return `播放视频 ${node.name}`;
      case "image": return `预览图片 ${node.name}`;
    }
  }
  return undefined;
}

// The file tree hides its metadata on narrow screens. Keep the state visible
// in the icon as well as the action text, without shifting the filename.
function subtitleRow(file: LibrarySubtitleItem, selection?: DetailSubtitleSelection) {
  const selected = file.path === selection?.path;
  const pending = file.path === selection?.pendingPath;
  const failed = file.path === selection?.failed?.path ? selection.failed.reason : undefined;
  const name = getFileName(file.relativePath);
  const action = pending ? "读取中" : failed ? "重试" : selected ? "已选用" : undefined;
  const label = pending ? `字幕 ${name}，读取中` : failed ? `字幕 ${name} ${failed}，重试`
    : selected ? `当前字幕 ${name}` : `加载字幕 ${name}`;
  const icon = pending ? <SpinnerGap className="work-detail-spin" aria-hidden="true" size={19} />
    : failed ? <WarningCircle aria-hidden="true" size={19} />
    : selected ? <CheckCircle aria-hidden="true" size={19} weight="fill" /> : null;
  return { action, icon, failed, name, props: { "aria-label": label, "aria-pressed": selected, "aria-busy": pending } };
}

function TreeNodeIcon({ isExpanded, node }: { isExpanded: boolean; node: TreeNode }) {
  const iconProps = { "aria-hidden": true, size: 19, weight: "duotone" as const };
  if (node.type === "directory") {
    return isExpanded ? <FolderOpen {...iconProps} /> : <Folder {...iconProps} />;
  }
  if (node.subtitleItem) return <ClosedCaptioning {...iconProps} />;
  if (node.mediaItem?.type === "audio") return <MusicNote {...iconProps} />;
  if (node.mediaItem?.type === "video") return <FilmSlate {...iconProps} />;
  if (node.mediaItem?.type === "image") return <FileImage {...iconProps} />;
  return <File {...iconProps} />;
}

interface TreeViewProps {
  nodes: TreeNode[];
  toggled: ReadonlySet<string>;
  onToggle: (path: string) => void;
  revealPath?: string;
  current?: LibraryMediaItem | null;
  activeDurationSeconds?: number;
  subtitleSelection?: DetailSubtitleSelection;
  level?: number;
  cachedAudio: ReadonlySet<LibraryMediaItem>;
  onSelectMedia: WorkDetailProps["onSelectMedia"];
  onSelectSubtitle: (subtitle: LibrarySubtitleItem) => void;
}

const TreeView = memo(function TreeView({
  nodes, level = 0, cachedAudio, onSelectMedia, onSelectSubtitle, subtitleSelection, revealPath, current, activeDurationSeconds, toggled, onToggle,
}: TreeViewProps) {
  const keys = useContext(MenuKeys);
  const downloaded = useContext(DownloadedFiles);
  const handleClick = (node: TreeNode) => {
    if (node.type === "directory") {
      onToggle(node.path);
    } else if (node.mediaItem?.type === "audio" || node.mediaItem?.type === "video") {
      // Each TreeView already owns exactly one folder, in the displayed order.
      const folderQueue = nodes.flatMap(({ mediaItem }) =>
        mediaItem?.type === "audio" || mediaItem?.type === "video" ? [mediaItem] : []);
      onSelectMedia(node.mediaItem, { folderQueue });
    } else if (node.mediaItem) {
      onSelectMedia(node.mediaItem);
    } else if (node.subtitleItem) {
      onSelectSubtitle(node.subtitleItem);
    }
  };

  return (
    <ul className="tree-list work-detail-tree-list" style={{ "--tree-level": level } as React.CSSProperties}>
      {nodes.map((node, index) => {
        const isExpanded = (level === 0 || Boolean(revealPath?.startsWith(node.path + "/"))) !== toggled.has(node.path);
        const isDirectory = node.type === "directory";
        const duration = formatTrackDuration(node.mediaItem?.durationMs, node.mediaItem === current ? activeDurationSeconds : undefined);
        const size = formatFileSize(node.mediaItem?.sizeBytes);
        const local = downloaded?.has((node.mediaItem ?? node.subtitleItem)?.relativePath ?? "");
        const cached = node.mediaItem && cachedAudio.has(node.mediaItem);
        const subtitle = node.subtitleItem && subtitleRow(node.subtitleItem, subtitleSelection);

        return (
          <li className="tree-item work-detail-tree-item" key={isDirectory ? node.path : index + ":" + node.path}>
            <button
              aria-expanded={isDirectory ? isExpanded : undefined}
              aria-current={node.mediaItem && node.mediaItem === current ? "true" : undefined}
              aria-description={local ? downloadedDescription : cached ? cachedAudioDescription : undefined}
              aria-label={isDirectory
                ? `${isExpanded ? "收起" : "展开"}文件夹 ${node.name}`
                : getFileActionLabel(node)}
              {...subtitle?.props}
              data-context-menu={isDirectory ? undefined : "文件操作"} data-context-copy={isDirectory ? undefined : node.name}
              data-context-action={node.subtitleItem ? "subtitle" : node.mediaItem?.type === "image" ? "preview"
                : node.mediaItem ? "play" : undefined}
              data-queue-item={node.mediaItem?.type === "audio" || node.mediaItem?.type === "video"
                ? keys?.get(node.mediaItem) ?? node.mediaItem.path : undefined}
              className={`tree-node work-detail-tree-node ${node.type}`}
              onClick={() => handleClick(node)}
              title={node.name}
              type="button"
            >
              <span className="tree-icon work-detail-tree-icon">
                {subtitle?.icon ?? <TreeNodeIcon isExpanded={isExpanded} node={node} />}
              </span>
              <span className="cached-audio-label">
                <span className="tree-name work-detail-tree-name">
                  {node.name}
                  {subtitle?.failed && <small className="work-detail-tree-error">{subtitle.failed}，点按重试</small>}
                </span>
                {local || cached ? <CachedAudioBadge downloaded={local} /> : null}
              </span>
              {isDirectory ? (
                <span className="tree-count work-detail-tree-meta">{node.children?.length ?? 0} 项</span>
              ) : (
                <span className="tree-type-label work-detail-tree-meta">
                  {subtitle?.action ?? [getFileTypeLabel(node), duration, size].filter(Boolean).join(" · ")}
                </span>
              )}
              {isDirectory ? (
                isExpanded
                  ? <CaretDown aria-hidden="true" className="work-detail-tree-caret" size={15} />
                  : <CaretRight aria-hidden="true" className="work-detail-tree-caret" size={15} />
              ) : null}
            </button>
            {isDirectory && isExpanded && node.children ? (
              <TreeView
                cachedAudio={cachedAudio}
                toggled={toggled}
                onToggle={onToggle}
                level={level + 1}
                current={current}
                activeDurationSeconds={activeDurationSeconds}
                subtitleSelection={subtitleSelection}
                revealPath={revealPath}
                nodes={node.children}
                onSelectMedia={onSelectMedia}
                onSelectSubtitle={onSelectSubtitle}
              />
            ) : null}
          </li>
        );
      })}
    </ul>
  );
});

function RefreshFilesButton({ busy, onRefresh, title }: {
  busy: boolean; onRefresh: () => void; title: string;
}) {
  // Finish the current turn even if the request resolves before the next paint.
  const [turning, setTurning] = useState(false);
  return (
    <button type="button" className="work-detail-tool-action work-detail-refresh" title={title}
      aria-busy={busy} disabled={busy} onClick={() => {
        setTurning(!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
        onRefresh();
      }}>
      <span aria-hidden="true" className={turning || busy ? "work-detail-spin" : undefined}
        onAnimationIteration={() => { if (!busy) setTurning(false); }}>
        <ArrowsClockwise size={18} />
      </span>
      刷新数据
    </button>
  );
}

function DetailHeaderContent({ children, actions, code }: {
  children: ReactNode; actions: ReactNode; code: ReactNode;
}) {
  const copy = <div className="work-detail-hero-copy">{children}</div>;
  if (!isMobileApp()) return <>{copy}{code}{actions}</>;
  // Keep the same parent for action dialogs across rotation and split view.
  return <>
    <div className="work-detail-column">{copy}{actions}</div>
    {code}
  </>;
}

function DetailTitle({ title }: { title: string }) {
  const id = useId();
  const heading = useRef<HTMLHeadingElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [truncated, setTruncated] = useState(false);

  useLayoutEffect(() => {
    const node = heading.current;
    if (!node) return;
    setExpanded(false);
    const measure = () => {
      // WebKit can report the clamped height even for scrollHeight. Measure
      // the full wrapped text at its current width before the next paint.
      const clamp = node.style.webkitLineClamp;
      node.style.webkitLineClamp = "unset";
      const line = parseFloat(getComputedStyle(node).lineHeight);
      const overflows = node.scrollHeight > 3 * line + 1;
      node.style.webkitLineClamp = clamp;
      setTruncated(overflows);
      if (!overflows) setExpanded(false);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(node);
    if (!observer) window.addEventListener("resize", measure);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [title]);

  return (
    <div className="work-detail-stage-title">
      <h1 id={id} ref={heading} title={title} data-context-menu="作品标题" data-context-copy={title} data-context-copy-label="复制标题" data-expanded={expanded || undefined}>{title}</h1>
      {truncated && (
        <button type="button" className="work-detail-title-toggle" aria-controls={id}
          aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          {expanded ? "收起标题" : "展开标题"}
          <CaretDown aria-hidden="true" size={14} weight="bold" />
        </button>
      )}
    </div>
  );
}

const DownloadedFiles = createContext<ReadonlySet<string> | undefined>(undefined);
const MenuKeys = createContext<ReturnType<typeof queueMenuKeys>>(undefined);

export function WorkDetail(props: WorkDetailProps) {
  // An input blur, an expanded folder or a late draft must belong to the
  // original work. Refreshing the same directory preserves its editor.
  return <MenuKeys.Provider value={queueMenuKeys(props.work)}>
    <DownloadedFiles.Provider value={props.coverage?.downloaded}>
      <WorkDetailContent key={props.work.id} {...props} />
    </DownloadedFiles.Provider>
  </MenuKeys.Provider>;
}

function WorkDetailContent({
  kikoeruDeleteTarget,
  onKikoeruDeleted,
  onDownload,
  needsCover,
  coverage,
  transfer,
  playingOffline,
  work,
  locate,
  backToWork,
  selfHostedSource,
  nativeDownloadRoot,
  onOpenSelfHosted,
  collectionAction,
  onBack,
  onSelectMedia,
  onSelectSubtitle,
  subtitleFeedback,
  subtitleSelection,
  onRefreshMetadata,
  isRefreshingMetadata = false,
  onRefreshFiles,
  isRefreshingFiles = false,
  fileRefreshError = null,
  onMetadataFilter,
  onTagFilter,
  onUpdateWork,
  drafts,
  onDiscardEdit,
  activeVideo,
  activeAudio,
  activeDurationSeconds,
  lastPlayedRelativePath,
  preparingPlayback = false,
  onResolvePlayback,
}: WorkDetailProps) {
  const tauri = window.dlsitePlayer?.isTauri === true;
  const compact = useCompactMobileLayout();
  const displayCode = getWorkDisplayCode(work);
  const titleDraft = drafts?.title;
  const creatorDraft = drafts?.creator;
  const savingTitle = titleDraft && !titleDraft.error;
  const savingCreator = creatorDraft && !creatorDraft.error;
  const title = (savingTitle ? titleDraft.value : work.title?.trim()) || displayCode || "未命名作品";
  const metadata = normalizeWorkMetadata(work);
  const { durationMs, releaseDate } = getWorkTiming(work);
  const circle = metadata.circle ?? work.creator;
  const offline = isOfflineWorkId(work.id);
  const source = offline ? null : getSourceLabel(work.sourceType);
  const language = getLanguageLabel(work.language);
  const dlsitePage = getDlsiteProductPage(displayCode);
  const [copyFeedback, setCopyFeedback] = useState<{ code: string; message: string } | null>(null);

  useEffect(() => {
    if (!copyFeedback) return;
    const timer = window.setTimeout(() => setCopyFeedback(null), 2000);
    return () => window.clearTimeout(timer);
  }, [copyFeedback]);

  const copyCode = async () => {
    if (!displayCode) return;
    try {
      await navigator.clipboard.writeText(displayCode);
      setCopyFeedback({ code: displayCode, message: "已复制" });
    } catch {
      setCopyFeedback({ code: displayCode, message: "复制失败，请重试" });
    }
  };
  // RJ 编号是本地扫描时识别出的元数据，不代表作品来自只读的在线来源。
  // 因此本地作品始终允许编辑，即使它恰好带有 RJ 编号。
  const canEdit = work.sourceType === "local" && Boolean(onUpdateWork);
  const audioFiles = useMemo(
    () => naturalPlayback(work.mediaFiles).filter((media) => media.type === "audio"),
    [work.mediaFiles],
  );
  const libraryRef = useRef<HTMLElement>(null);
  const cachedAudio = useCachedAudio(work.id, audioFiles, libraryRef);
  const imageFiles = useMemo(
    () => work.mediaFiles.filter((media) => media.type === "image"),
    [work.mediaFiles],
  );
  const videoFiles = useMemo(
    () => work.mediaFiles.filter((media) => media.type === "video"),
    [work.mediaFiles],
  );
  const trackGroups = useMemo(() => groupAudioTracks(audioFiles), [audioFiles]);
  // A restored native queue and a refreshed directory can contain distinct
  // objects for the same track. Reveal the row owned by this directory.
  const [requested] = useState(() => locate && (activeAudio ?? activeVideo));
  const target = useMemo(() => {
    if (!requested) return null;
    if (work.mediaFiles.includes(requested)) return requested;
    return work.mediaFiles.find(item => item.type === requested.type
      && item.relativePath === requested.relativePath && mediaItemKey(item) === mediaItemKey(requested));
  }, [work.mediaFiles, requested]);
  // Locating playback is an entry action. Remounting the track window after
  // a manual tab change must not seek to the playing row a second time.
  const [chosenTab, setActiveTab] = useState<DetailTab | null>(null);
  const initialTab = !requested ? null : locate?.fromFiles ? "files" : requested.type === "video" ? "videos" : "tracks";
  const revealed = useRef(false);
  useLayoutEffect(() => {
    if (chosenTab || !target || revealed.current) return;
    revealed.current = true;
    const library = libraryRef.current;
    if (library?.querySelector(".mobile-track-window")) return;
    const row = library?.querySelector<HTMLElement>('[role="tabpanel"] [aria-current="true"]');
    row?.scrollIntoView?.({ block: "center", inline: "nearest" });
  }, [chosenTab, target]);
  const [internalActiveVideo, setInternalActiveVideo] = useState<LibraryMediaItem | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);
  const [emptyTitle, setEmptyTitle] = useState(false);
  const [editingCreator, setEditingCreator] = useState(false);
  const selectedVideo = activeVideo !== undefined ? activeVideo : internalActiveVideo;

  function handleSaveTitle(value: string) {
    setEmptyTitle(!value);
    if (value) onUpdateWork?.({ stableId: work.id, title: value });
    setEditingTitle(false);
  }

  function handleSaveCreator(value: string) {
    onUpdateWork?.({ stableId: work.id, creator: value });
    setEditingCreator(false);
  }

  const categories: Array<{ id: DetailTab; label: string; count: number }> = [
    { id: "tracks", label: "音轨", count: audioFiles.length },
    { id: "videos", label: "视频", count: videoFiles.length },
    { id: "images", label: "图片", count: imageFiles.length },
    { id: "subtitles", label: "字幕", count: work.subtitleFiles.length },
    { id: "files", label: "文件", count: work.mediaFiles.length + work.subtitleFiles.length },
  ];
  const tabs = categories.filter(tab => tab.count > 0);
  // 远程目录可能延迟加载或在刷新时删掉选中的分类，键盘和内容面板始终跟随可见分类。
  const activeTab = tabs.find(tab => tab.id === (chosenTab ?? initialTab))?.id ?? tabs[0]?.id;
  // The covered work keeps its own tablist and selection.
  const tabId = (tab: DetailTab) => (backToWork ? "located-" : "") + "work-detail-" + tab;
  // Budget each pane separately. A large file tree must not evict an
  // otherwise small gallery (or force the tree to be built alongside it).
  const retain = tauri ? tabs.filter(tab => {
    if (window.dlsitePlayer?.isMobile) {
      return tab.id === "images" && tab.count <= 32 && imageFiles.every(image => isGatewayUrl(image.url));
    }
    return tab.count <= (tab.id === "images" ? workImageBatch : 96);
  }).map(tab => tab.id) : [];
  const imageOffset = useDetailImageAnchor(libraryRef, imageFiles, activeTab === "images");
  const { preview, prepared, switchTab } = useDetailPager(libraryRef, tabs, activeTab, setActiveTab, retain,
    id => id === "images" ? imageOffset() : undefined);

  // App playback updates can replace both callbacks. Keep prepared panes
  // subscribed to the current actions without redrawing all their rows.
  const select = useRef({ onSelectMedia, onSelectSubtitle, switchTab });
  useLayoutEffect(() => {
    select.current = { onSelectMedia, onSelectSubtitle, switchTab };
  }, [onSelectMedia, onSelectSubtitle, switchTab]);
  const handleSelectSubtitle = useCallback((subtitle: LibrarySubtitleItem) => select.current.onSelectSubtitle(subtitle), []);
  const handleSelectMedia = useCallback<WorkDetailProps["onSelectMedia"]>((media, selection) => {
    if (media.type === "video") {
      setInternalActiveVideo(media);
      select.current.switchTab("videos");
      libraryRef.current?.scrollIntoView?.({ block: "start" });
    }
    if (selection) select.current.onSelectMedia(media, selection);
    else select.current.onSelectMedia(media);
  }, []);

  // Keep explicit disclosure choices even when the rows or a parent unmount.
  const [toggledFolders, setToggledFolders] = useState<ReadonlySet<string>>(() => new Set());
  const toggleFolder = useCallback((path: string) => {
    setToggledFolders(previous => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  // Build only when the pane is first needed. Reuse its sorted model across
  // visits and cancelled swipes until this directory changes or closes.
  const getTree = useMemo(() => {
    let tree: TreeNode[] | undefined;
    return () => tree ??= buildTree(work.mediaFiles, work.subtitleFiles);
  }, [work.mediaFiles, work.subtitleFiles]);
  const handleTreeMedia = useCallback<WorkDetailProps["onSelectMedia"]>((media, selection) => {
    handleSelectMedia(media, media.type === "image" ? { imageOrder: treeImages(getTree()) } : selection);
  }, [handleSelectMedia, getTree]);

  const moveTab = (event: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const target = event.key === "ArrowRight" ? (index + 1) % tabs.length
      : event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length
      : event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : null;
    if (target === null) return;
    event.preventDefault();
    switchTab(tabs[target].id);
    document.getElementById(`${tabId(tabs[target].id)}-tab`)?.focus({ preventScroll: true });
  };

  const lastPath = lastPlayedRelativePath ?? work.lastPlayedRelativePath;
  const [cursor, setCursor] = useState<{ lastPath?: string; saved: Awaited<ReturnType<typeof loadPlayback>> }>();
  const playingThisWork = Boolean(activeAudio ?? activeVideo);
  const readHistory = Boolean(window.dlsitePlayer?.queueHistory && !playingThisWork);
  useEffect(() => {
    if (!readHistory) {
      setCursor(undefined);
      return;
    }
    let live = true;
    void loadPlayback(work, true).then(saved => {
      if (live) setCursor({ lastPath, saved });
    });
    return () => { live = false; };
  }, [work.id, readHistory, lastPath]);
  // A list checkpoint may name a different track from the saved queue.
  // Until the queue is known, a tap asks App to resolve it as a cancellable
  // playback request. Explicit row selections remain immediately available.
  const resolving = readHistory && (!cursor || cursor.lastPath !== lastPath);
  const resume = useMemo(
    () => resolving ? null : resumeTarget(work, activeAudio ?? activeVideo, lastPath, cursor?.saved),
    [work, activeAudio, activeVideo, lastPath, cursor, resolving],
  );
  const primary = resume?.track ?? audioFiles[0] ?? videoFiles[0];
  const secondary = tauri ? null : primary?.type === "video" ? audioFiles[0] : videoFiles[0];
  const playButton = (media: LibraryMediaItem, secondaryAction = false) => {
    const video = media.type === "video";
    const label = !secondaryAction && resume ? resume.label : video ? "播放第一个视频" : "播放第一轨";
    const Icon = video ? FilmSlate : Play;
    return (
      <button
        aria-label={`${label} ${getFileName(media.relativePath)}`}
        data-context-action={secondaryAction ? undefined : "play"}
        className={`work-detail-primary-action${secondaryAction ? " secondary" : ""}`}
        onClick={() => handleSelectMedia(media, !secondaryAction && resume ? { resume: true } : undefined)}
        title={media.relativePath}
        type="button"
      >
        <Icon aria-hidden="true" size={18} weight="fill" />
        {secondaryAction ? label : !resume ? "播放" : <>
          <span className="work-detail-resume-label">{label}</span>
          <span className="work-detail-resume-short">续播</span>
        </>}
      </button>
    );
  };

  const codeActions = displayCode && (
    <div className="work-detail-code-actions">
      <button aria-label={`复制番号 ${displayCode}`} className="work-detail-code-copy"
        onClick={copyCode} title="点击复制完整番号" type="button">
        <Copy aria-hidden="true" size={16} />
        {displayCode}
      </button>
      <span className="work-detail-code-feedback" role="status">
        {copyFeedback?.code === displayCode ? copyFeedback.message : ""}
      </span>
      {dlsitePage && (
        <a aria-label={`在 DLsite 打开 ${displayCode}`} className="work-detail-code-link"
          href={dlsitePage} rel="noreferrer" target="_blank" title="在 DLsite 打开">
          <ArrowSquareOut aria-hidden="true" size={16} />
          DLsite
        </a>
      )}
    </div>
  );
  const complete = coverage?.complete;
  const savedCount = coverage?.downloaded.size ?? 0;
  const refresh = onRefreshFiles && <RefreshFilesButton key={work.id} busy={isRefreshingFiles} onRefresh={onRefreshFiles}
    title={work.sourceType === "kikoeru" ? "重新读取服务器上的文件目录" : "重新读取作品文件"} />;
  const cacheAction = (inMenu = false) => {
    const role = inMenu ? "menuitem" : undefined;
    const className = inMenu ? undefined : "work-detail-tool-action";
    if (transfer) return <button type="button" role={role} className={className} data-caching aria-haspopup="dialog"
      aria-label="查看缓存进度" onClick={onDownload}>
      <SpinnerGap className="work-detail-spin" size={17} aria-hidden="true" />{inMenu ? "查看缓存进度" : "缓存中"}
      {!inMenu && <OfflineProgressBar progress={transfer} compact />}
    </button>;
    if (complete && !(tauri && needsCover)) return <button type="button" role={role}
      className={className} disabled data-fully-cached>
      <CheckCircle size={18} weight="fill" aria-hidden="true" />已全部缓存
    </button>;
    return <button type="button" role={role} className={className}
      aria-haspopup="dialog" title="选择要离线保存的文件" onClick={onDownload}
      disabled={!complete && !audioFiles.length && !videoFiles.length}>
      <DownloadSimple size={18} aria-hidden="true" />{complete ? "补存封面" : savedCount ? "继续缓存" : "缓存到本地"}
    </button>;
  };
  const downloadActions = (library: ReactNode) => library
    ? <DetailActionMenu label="下载" icon={DownloadSimple} progress={transfer && <OfflineProgressBar progress={transfer} compact />}>
      {cacheAction(true)}
      {library}
    </DetailActionMenu>
    : cacheAction();
  const actions = (
    <div className="work-detail-actions" data-context-menu="作品操作">
      {preparingPlayback || (primary && resolving) ? (
        <button type="button" className="work-detail-primary-action" onClick={onResolvePlayback}
          data-context-action={preparingPlayback ? undefined : "play"} disabled={!onResolvePlayback}
          title={preparingPlayback ? "正在准备播放，点击取消" : undefined}>
          {preparingPlayback || !onResolvePlayback
            ? <SpinnerGap className="work-detail-spin" aria-hidden="true" size={18} />
            : <Play aria-hidden="true" size={18} weight="fill" />}
          {preparingPlayback ? "取消准备" : onResolvePlayback ? "播放" : "读取中"}
        </button>
      ) : primary ? playButton(primary) : window.dlsitePlayer?.isMobile && isRefreshingFiles && (
        <button type="button" className="work-detail-primary-action" disabled>
          <SpinnerGap className="work-detail-spin" aria-hidden="true" size={18} />读取中
        </button>
      )}
      {tauri && collectionAction}
      {!tauri && (onDownload || refresh) && (
        <div className="work-detail-data-actions">
          {onDownload && cacheAction()}
          {refresh}
        </div>
      )}
      {secondary && playButton(secondary, true)}
      {!tauri && codeActions}
      <NasSaveButton work={work} lookup={selfHostedSource} root={nativeDownloadRoot}
        renderActions={tauri && onDownload ? downloadActions : undefined} />
      {!transfer && savedCount > 0 && !complete && <span className="work-detail-offline">
        已缓存 {savedCount} 项{coverage?.remaining ? `，还可补充 ${coverage.remaining} 项` : ""}
      </span>}
      {!tauri && !transfer && complete && needsCover && onDownload && <button className="work-detail-tool-action"
        type="button" onClick={onDownload} aria-haspopup="dialog">补存封面</button>}
    </div>
  );

  // The tracks shell owns folder disclosures even when a large list is
  // unloaded. Prepared desktop panes also retain their rows and image slots.
  const renderPanel = (tab: DetailTab | undefined) => {
    const current = tab === activeTab;
    const neighbour = preview && tab === preview.id && !current ? preview : undefined;
    const visible = current || !!neighbour;
    const mounted = visible || (!!tab && prepared.includes(tab));
    if (!mounted && tab !== "tracks") return null;
    return (
      <div key={tab ?? "empty"} className={mounted ? "work-detail-tab-panel" : undefined}
        data-detail-pane={tab && mounted && retain.includes(tab) ? tab : undefined}
        hidden={!visible} inert={!current} aria-hidden={!current || undefined}
        style={neighbour && { position: "absolute", insetInline: 0, top: neighbour.top, translate: `${neighbour.step * 100}% 0` }}
        aria-labelledby={current && tab ? `${tabId(tab)}-tab` : undefined}
        id={current && tab ? tabId(tab) : undefined}
        role={current && tab ? "tabpanel" : undefined}>
        {!tab && (isRefreshingFiles && window.dlsitePlayer?.isMobile
          ? <div className="mobile-track-pending" role="status">
            正在读取文件…
            <span aria-hidden="true" /><span aria-hidden="true" /><span aria-hidden="true" />
          </div>
          : <EmptyContent icon={<File aria-hidden="true" size={28} />}
            message={isRefreshingFiles ? "正在读取文件…" : fileRefreshError ? "未能读取文件目录。" : "未发现媒体文件。"} />)}
        {tab === "tracks" && <TrackBrowser visible={mounted} previewTop={neighbour?.top}
          activeAudio={activeAudio ? resume?.track : null} reveal={current && !chosenTab ? target : undefined}
          activeDurationSeconds={activeAudio ? activeDurationSeconds : undefined}
          cachedAudio={cachedAudio} playingOffline={playingOffline} groups={trackGroups} onSelectMedia={handleSelectMedia} />}
        {tab === "videos" ? (
          <VideoBrowser
            playingOffline={playingOffline}
            activeVideo={activeVideo ? resume?.track ?? null : selectedVideo}
            activeDurationSeconds={activeVideo ? activeDurationSeconds : undefined}
            onSelectVideo={handleSelectMedia}
            videos={videoFiles}
          />
        ) : null}
        {tab === "images" ? (
          <ImageGallery workId={work.id} images={imageFiles} onSelectMedia={handleSelectMedia} title={title} />
        ) : null}
        {tab === "subtitles" ? (
          <SubtitleList subtitles={work.subtitleFiles} onSelectSubtitle={handleSelectSubtitle} selection={subtitleSelection} />
        ) : null}
        {tab === "files" ? (
          <div className="file-tree-container work-detail-file-tree">
            <TreeView
              toggled={toggledFolders}
              onToggle={toggleFolder}
              revealPath={target?.relativePath.replaceAll("\\", "/")}
              current={playingThisWork ? resume?.track : selectedVideo}
              activeDurationSeconds={playingThisWork ? activeDurationSeconds : undefined}
              subtitleSelection={subtitleSelection}
              cachedAudio={cachedAudio}
              nodes={getTree()}
              onSelectMedia={handleTreeMedia}
              onSelectSubtitle={handleSelectSubtitle}
            />
          </div>
        ) : null}
      </div>
    );
  };

  return (
    <DetailSection className="detail-panel work-detail" aria-label="作品详情">
      <DetailToolbar>
        <button className="work-detail-back" data-page-back onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" size={18} weight="bold" />
          {compact ? "返回" : backToWork ? "返回上一部作品" : "返回作品库"}
        </button>
        <div className="work-detail-toolbar-actions">
          {tauri && refresh}
          {(!tauri || !collectionAction) && <AsmrPlaylistButton placement="detail" work={work} />}
          {window.dlsitePlayer?.supportsKikoeruDelete === true && kikoeruDeleteTarget && onKikoeruDeleted
            && work.sourceType === "kikoeru" && !isOfflineWorkId(work.id) && !work.rootPaths?.some(isAsmrServerUrl)
            && <KikoeruDeleteButton key={`${kikoeruDeleteTarget.rootId}:${kikoeruDeleteTarget.workId}`}
              target={kikoeruDeleteTarget} onDeleted={onKikoeruDeleted} />}
          {work.sourceType !== "kikoeru" && work.rjCode && onRefreshMetadata ? (
            <button
              className="metadata-refresh-btn work-detail-tool-action"
              disabled={isRefreshingMetadata}
              onClick={onRefreshMetadata}
              type="button"
            >
              {isRefreshingMetadata
                ? <SpinnerGap aria-hidden="true" className="work-detail-spin" size={17} />
                : <ArrowsClockwise aria-hidden="true" size={17} />}
              {isRefreshingMetadata ? "同步中..." : "同步元数据"}
            </button>
          ) : null}
        </div>
      </DetailToolbar>

      {fileRefreshError ? <p className="work-detail-refresh-error" role="alert">{fileRefreshError}</p> : null}
      {subtitleFeedback ? <p className="work-detail-subtitle-feedback" role="status">{subtitleFeedback}</p> : null}
      <div className="work-detail-content">
        {selfHostedSource && onOpenSelfHosted && <KikoeruSourceHint
          key={selfHostedSource.key} source={selfHostedSource} onOpen={onOpenSelfHosted} />}
        <header className="work-detail-hero" data-tauri-stage={tauri || undefined}>
          <WorkDetailCover key={work.id} work={work} title={title} />

          <DetailHeaderContent actions={tauri && actions} code={tauri && codeActions}>
            {editingTitle ? (
              <div className="edit-field work-detail-edit-field">
                <DetailEditInput label="作品标题" initialValue={titleDraft?.value ?? work.title ?? ""}
                  onSave={handleSaveTitle} onCancel={() => setEditingTitle(false)} />
              </div>
            ) : (
              <div className="work-detail-title-row">
                {tauri ? <DetailTitle key={work.id} title={title} /> : <h1 title={title}>{title}</h1>}
                {canEdit ? (
                  <button
                    aria-label="编辑标题"
                    className="edit-btn work-detail-edit-button"
                    onClick={() => { setEmptyTitle(false); setEditingTitle(true); }}
                    aria-busy={savingTitle}
                    type="button"
                  >
                    {savingTitle ? <SpinnerGap className="work-detail-spin" aria-hidden="true" size={17} /> : <PencilSimple aria-hidden="true" size={17} />}
                  </button>
                ) : null}
              </div>
            )}

            {emptyTitle && <div className="work-edit-feedback" role="alert">标题不能为空，已保留原名。</div>}
            {!editingTitle && titleDraft?.error && <EditFailure label="标题" error={titleDraft.error}
              onRetry={() => handleSaveTitle(titleDraft.value)} onDiscard={() => onDiscardEdit?.("title")} />}
            <div className="work-detail-byline">
              {offline && <CachedWorkCheck />}
              {editingCreator ? (
                <span className="edit-field-inline work-detail-edit-inline">
                  <DetailEditInput label="作品作者" initialValue={creatorDraft?.value ?? circle ?? ""}
                    onSave={handleSaveCreator} onCancel={() => setEditingCreator(false)} />
                </span>
              ) : circle || canEdit ? (
                <span className="work-detail-creator">
                  {circle && onMetadataFilter ? (
                    <button
                      aria-label={`按详情社团筛选 ${circle}`}
                      className="work-detail-creator-filter"
                      onClick={() => onMetadataFilter(circle)}
                      type="button"
                    >
                      {circle}
                    </button>
                  ) : (
                    circle
                  )}
                  {canEdit ? (
                    <button
                      aria-label="编辑作者"
                      className="edit-btn work-detail-edit-button"
                      onClick={() => setEditingCreator(true)}
                      aria-busy={savingCreator}
                      type="button"
                    >
                      {savingCreator ? <SpinnerGap className="work-detail-spin" aria-hidden="true" size={15} /> : <PencilSimple aria-hidden="true" size={15} />}
                    </button>
                  ) : null}
                </span>
              ) : null}
              {circle && (source || language) && <span aria-hidden="true">·</span>}
              {source && <span>{source}</span>}
              {source && language && <span aria-hidden="true">·</span>}
              {language && <span>{language}</span>}
              {durationMs || releaseDate ? (
                <div className="work-detail-stats" aria-label="作品媒体统计">
                  {durationMs ? <span title="总时长"><Clock aria-hidden="true" size={16} />{formatWorkDuration(durationMs, true)}</span> : null}
                  {releaseDate ? <span title="发售日期"><CalendarBlank aria-hidden="true" size={16} /><time dateTime={releaseDate}>{releaseDate}</time></span> : null}
                </div>
              ) : null}
            </div>

            {!editingCreator && creatorDraft?.error && <EditFailure label="作者" error={creatorDraft.error}
              onRetry={() => handleSaveCreator(creatorDraft.value)} onDiscard={() => onDiscardEdit?.("creator")} />}
            {metadata.voiceActors.length > 0 || metadata.genres.length > 0 ? (
              <div className="work-detail-metadata">
                {metadata.voiceActors.length > 0 ? (
                  <div className="work-detail-metadata-row">
                    <span className="work-detail-metadata-label">声优</span>
                    <span className="metadata-chip-list work-detail-chip-list">
                      {metadata.voiceActors.map((voiceActor) => (
                        <MetadataChip
                          ariaLabel={`按详情声优筛选 ${voiceActor}`}
                          key={voiceActor}
                          onSelect={onMetadataFilter}
                          value={voiceActor}
                        />
                      ))}
                    </span>
                  </div>
                ) : null}
                {metadata.genres.length > 0 ? (
                  <div className="work-detail-metadata-row">
                    <span className="work-detail-metadata-label">标签</span>
                    <DetailTags genres={metadata.genres} minimum={compact ? 3 : VISIBLE_TAG_COUNT}
                      onSelect={onTagFilter ?? onMetadataFilter} />
                  </div>
                ) : null}
              </div>
            ) : null}

            {!tauri && actions}
          </DetailHeaderContent>
        </header>

        <section className="work-detail-library" aria-label="作品内容" ref={libraryRef}>
          {activeTab && <div className="work-detail-tabs" role="tablist" aria-label="作品内容分类">
            {tabs.map((tab, index) => (
              <button
                aria-controls={tabId(tab.id)}
                aria-selected={activeTab === tab.id}
                className={activeTab === tab.id ? "active" : ""}
                id={`${tabId(tab.id)}-tab`}
                key={tab.id}
                onClick={event => switchTab(tab.id, event.currentTarget)}
                onKeyDown={(event) => moveTab(event, index)}
                role="tab"
                tabIndex={activeTab === tab.id ? 0 : -1}
                type="button"
              >
                {tab.label}
                <span>{tab.count}</span>
                {activeTab === tab.id && <i className="work-detail-tab-marker" aria-hidden="true" />}
              </button>
            ))}
          </div>}

          <div className="work-detail-viewport" style={preview && { minHeight: preview.height }}>
            <div className="work-detail-strip">
              {renderPanel("tracks")}
              {tabs.map(tab => tab.id !== "tracks" && renderPanel(tab.id))}
              {!activeTab && renderPanel(undefined)}
            </div>
          </div>
        </section>
      </div>
    </DetailSection>
  );
}

interface TrackPlaybackProps {
  reveal?: LibraryMediaItem | null;
  activeAudio?: LibraryMediaItem | null;
  activeDurationSeconds?: number;
  cachedAudio: ReadonlySet<LibraryMediaItem>;
  playingOffline?: boolean;
  onSelectMedia: (media: LibraryMediaItem) => void;
}

const TrackBrowser = memo(function TrackBrowser({ visible, previewTop, groups, ...playback }: TrackPlaybackProps & {
  visible: boolean;
  previewTop?: number;
  groups: TrackGroup[];
}) {
  // Keep folder choices and measured virtual row sizes between visits.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const container = useRef<HTMLDivElement>(null);
  const toggle = useCallback((key: string) => {
    // When the last folder shrinks below the viewport, keep the header under
    // the finger. Reserve only the portion already visible, never a full list.
    const list = container.current;
    const scroller = list?.closest<HTMLElement>(".detail-stack");
    if (list && scroller) {
      const bounds = list.getBoundingClientRect();
      const remaining = scroller.getBoundingClientRect().bottom - bounds.top;
      list.style.minHeight = Math.max(0, Math.min(bounds.height, Math.ceil(remaining))) + "px";
    }
    setCollapsed(previous => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  useLayoutEffect(() => {
    if (!collapsed.size) container.current?.style.removeProperty("min-height");
  }, [collapsed]);
  if (groups.length === 0) {
    return visible ? <EmptyContent icon={<MusicNote aria-hidden="true" size={28} />} message="这部作品还没有可播放音轨。" /> : null;
  }
  const last = groups[groups.length - 1];
  // A phone shows at most a few rows below the cover on entry. Keep short
  // albums simple while bounding the initial work for mid-sized albums too.
  const windowed = window.dlsitePlayer?.isMobile && last.start + last.tracks.length > 32 && typeof ResizeObserver !== "undefined";
  if (!visible && !windowed) return null;
  return (
    <div ref={container} className="work-detail-track-groups">
      {windowed
        ? <WindowedTracks visible={visible} previewTop={previewTop} groups={groups} collapsed={collapsed} onToggle={toggle} {...playback} />
        : groups.map(group => (
          <TrackFolder key={group.key} group={group} showHeading={!!group.directory || groups.length > 1}
            collapsed={collapsed.has(group.key)} onToggle={toggle} {...playback} />
        ))}
    </div>
  );
});

function WindowedTracks({ groups, collapsed, visible, previewTop, ...playback }: TrackPlaybackProps & {
  visible: boolean;
  previewTop?: number;
  groups: TrackGroup[];
  collapsed: ReadonlySet<string>;
  onToggle: (key: string) => void;
}) {
  const { sections, hostProps } = useTrackWindow(groups, collapsed, visible, previewTop, playback.reveal);
  if (!visible) return null;
  const last = groups[groups.length - 1];
  return <div className="mobile-track-window" data-wide-numbers={last.start + last.tracks.length >= 1000 || undefined} {...hostProps}>
    {Array.from(sections, ([group, section]) =>
      <TrackFolder key={group.key} group={group} showHeading={!!group.directory || groups.length > 1}
        collapsed={collapsed.has(group.key)} section={section} {...playback} />)}
  </div>;
}

const TrackFolder = memo(function TrackFolder({
  group, showHeading, collapsed, onToggle, activeAudio, activeDurationSeconds, cachedAudio, playingOffline, onSelectMedia, section,
}: TrackPlaybackProps & {
  group: TrackGroup;
  section?: FolderWindow;
  showHeading: boolean;
  collapsed: boolean;
  onToggle: (key: string) => void;
}) {
  const listId = useId();
  const openActions = useContext(OpenTrackActions);
  const folded = showHeading && collapsed;
  const currentTrack = folded && activeAudio && group.tracks.includes(activeAudio) && activeAudio;
  const FolderIcon = folded ? Folder : FolderOpen;
  const formatLabel = group.formats.length === 1 && group.formats[0] === group.label.toUpperCase();
  return (
    <section className="work-detail-track-group">
      {showHeading && (!section || section.heading) && (
        <button type="button" className="work-detail-group-heading" aria-expanded={!folded} aria-controls={listId}
          aria-description={!formatLabel && group.formats.length ? group.formats.join("、") : undefined}
          ref={section?.measure} data-index={section?.heading?.index} style={section?.heading && { top: section.heading.top }}
          onClick={() => onToggle(group.key)}>
          <span title={group.label}>
            <FolderIcon aria-hidden="true" size={19} weight="duotone" />
            <span className="work-detail-folder-label">
              {!formatLabel && group.formats.map(format =>
                <span key={format} aria-hidden="true" data-track-format={format}>{format}</span>)}
              <bdi data-track-format={formatLabel ? group.formats[0] : undefined}>{group.label}</bdi>
            </span>
          </span>
          {currentTrack && <span className="work-detail-group-current" title={getFileName(currentTrack.relativePath)}>
            <Waveform aria-hidden="true" size={18} weight="bold" />
            <span className="visually-hidden">当前音轨 {getFileName(currentTrack.relativePath)}</span>
          </span>}
          <small>{group.tracks.length} 条</small>
          <CaretRight className="work-detail-group-caret" aria-hidden="true" size={15} weight="bold" />
        </button>
      )}
      <ol id={listId} className="work-detail-track-list" start={group.start + 1} hidden={folded} role="list"
        aria-label={section ? group.label : undefined}
        data-track-actions={openActions ? "" : undefined}>
        {!folded && (section?.tracks ?? group.tracks).map((_, position) => {
          const row = section?.tracks[position];
          const index = row?.local ?? position;
          const track = group.tracks[index];
          return <TrackRow key={index + ":" + mediaItemKey(track)} group={group} index={index} current={track === activeAudio}
            durationSeconds={track === activeAudio ? activeDurationSeconds : undefined}
            playingOffline={track === activeAudio && playingOffline} cached={cachedAudio.has(track)} onSelectMedia={onSelectMedia} openActions={openActions}
            measure={section?.measure} rowIndex={row?.index} top={row?.top} />;
        })}
      </ol>
    </section>
  );
});

// Window positions are rebuilt on every range change. Pass only the
// coordinates so rows that stay in view can keep their controls and handlers.
const TrackRow = memo(function TrackRow({
  group, index, current, durationSeconds, cached, playingOffline, onSelectMedia, openActions, measure, rowIndex, top,
}: {
  group: TrackGroup;
  index: number;
  current: boolean;
  durationSeconds?: number;
  cached: boolean;
  playingOffline?: boolean;
  onSelectMedia: TrackPlaybackProps["onSelectMedia"];
  openActions: React.ContextType<typeof OpenTrackActions>;
  measure?: FolderWindow["measure"];
  rowIndex?: number;
  top?: number;
}) {
  const track = group.tracks[index];
  const local = useContext(DownloadedFiles)?.has(track.relativePath);
  const menuKey = useContext(MenuKeys)?.get(track) ?? track.path;
  const trackNumber = group.start + index + 1;
  const duration = formatTrackDuration(track.durationMs, durationSeconds);
  const size = formatFileSize(track.sizeBytes);
  const fileName = getFileName(track.relativePath);
  const { title, format } = trackFileInfo(fileName);
  return (
    <li ref={measure} data-index={rowIndex}
      style={measure && { top }} value={measure && trackNumber}
      aria-posinset={measure && index + 1} aria-setsize={measure && group.tracks.length}>
      <button
        aria-current={current ? "true" : undefined}
        aria-description={local ? downloadedDescription : cached ? cachedAudioDescription : undefined}
        aria-label={`播放音轨 ${fileName}`}
        data-queue-item={menuKey}
        className="work-detail-track-row"
        data-context-menu="音轨操作" data-context-action="play" data-context-copy={fileName}
        onTouchStart={openActions && (event => {
          if (event.touches.length === 1) {
            openActions({ path: menuKey, name: fileName, source: event.currentTarget }, event.touches[0]);
          }
        })}
        onContextMenu={openActions && (event => event.preventDefault())}
        onClick={() => onSelectMedia(track)}
        title={track.relativePath}
        type="button"
      >
        <span className="work-detail-track-number">{trackNumber.toString().padStart(2, "0")}</span>
        <span className="work-detail-track-play">
          {current ? <Waveform aria-hidden="true" size={18} weight="bold" /> : <Play aria-hidden="true" size={15} />}
        </span>
        <span className="work-detail-track-copy">
          <span className="cached-audio-label">
            {format && <span aria-hidden="true" data-track-format={format}>{format}</span>}
            <strong title={fileName}>{formatTrackTitle(title, trackNumber - 1)}</strong>
            {local || cached ? <CachedAudioBadge downloaded={local} playing={playingOffline} /> : null}
          </span>
          {group.directory ? <small>{getParentPath(track.relativePath)}</small> : null}
        </span>
        <span className="work-detail-track-meta">
          {duration ? <span>{duration}</span> : null}
          {size ? <span>{size}</span> : null}
        </span>
      </button>
      {openActions && <button type="button" className="mobile-track-more" aria-haspopup="dialog"
        aria-label={`更多音轨操作 ${fileName}`}
        data-queue-item={menuKey}
        onClick={event => openActions({ path: menuKey, name: fileName, source: event.currentTarget })} />}
    </li>
  );
});

const VideoBrowser = memo(function VideoBrowser({
  videos,
  playingOffline,
  activeVideo,
  activeDurationSeconds,
  onSelectVideo,
}: {
  videos: LibraryMediaItem[];
  playingOffline?: boolean;
  activeVideo: LibraryMediaItem | null;
  activeDurationSeconds?: number;
  onSelectVideo: (media: LibraryMediaItem) => void;
}) {
  const keys = useContext(MenuKeys);
  const downloaded = useContext(DownloadedFiles);
  if (videos.length === 0) {
    return <EmptyContent icon={<FilmSlate aria-hidden="true" size={28} />} message="这部作品没有可播放视频。" />;
  }

  return (
    <div className="work-detail-video-browser">
      <section className="work-detail-video-sidebar work-detail-video-sidebar-list-only" aria-label="视频列表">
        <header className="work-detail-video-list-heading">
          <span>视频列表</span>
          <small>{videos.length} 个</small>
        </header>
        <ol className="work-detail-video-list">
          {videos.map((video, index) => {
            const fileName = getFileName(video.relativePath);
            const isActive = video === activeVideo;
            const local = downloaded?.has(video.relativePath);
            const metadata = [formatTrackDuration(video.durationMs, isActive ? activeDurationSeconds : undefined), formatFileSize(video.sizeBytes)]
              .filter(Boolean)
              .join(" · ");
            return (
              <li key={index + ":" + mediaItemKey(video)}>
                <button
                  aria-current={isActive ? "true" : undefined}
                  aria-label={`播放视频 ${fileName}`}
                  aria-description={local ? downloadedDescription : undefined}
                  data-queue-item={keys?.get(video) ?? video.path}
                  data-context-menu="视频操作" data-context-action="play" data-context-copy={fileName}
                  className={`work-detail-video-row ${isActive ? "active" : ""}`}
                  onClick={() => onSelectVideo(video)}
                  type="button"
                >
                  <span className="work-detail-video-index">{(index + 1).toString().padStart(2, "0")}</span>
                  <span className="work-detail-video-row-icon">
                    {isActive
                      ? <Play aria-hidden="true" size={14} weight="fill" />
                      : <FilmSlate aria-hidden="true" size={17} />}
                  </span>
                  <span className="work-detail-video-row-copy">
                    <span className="cached-audio-label"><strong title={fileName}>{fileName}</strong>
                      {local && <CachedAudioBadge downloaded playing={isActive && playingOffline} />}</span>
                    <small>{isActive ? `正在播放${metadata ? ` · ${metadata}` : ""}` : metadata || getParentPath(video.relativePath)}</small>
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>
    </div>
  );
});

const WorkDetailCover = memo(function WorkDetailCover({ work, title }: { work: WorkSummary; title: string }) {
  const gallery = useWorkGallery(work);
  return (
    <div className="work-detail-cover-frame" onWheel={gallery.handleWheel}>
      {gallery.selected
        ? <ArtworkReel {...gallery} detailTitle={title} />
        : <img className="work-detail-cover" src={fallbackCover} alt={`${title} 封面`} />}
    </div>
  );
});

const ImageGallery = memo(function ImageGallery({
  workId,
  images,
  onSelectMedia,
  title,
}: {
  workId: string;
  images: LibraryMediaItem[];
  onSelectMedia: (media: LibraryMediaItem) => void;
  title: string;
}) {
  const downloaded = useContext(DownloadedFiles);
  if (images.length === 0) {
    return <EmptyContent icon={<Images aria-hidden="true" size={28} />} message="这部作品没有附带图片。" />;
  }

  return (
    <div className="work-detail-image-grid">
      {images.map((image, index) => {
        const fileName = getFileName(image.relativePath);
        return (
          <button
            aria-label={`预览图片 ${fileName}`}
            aria-description={downloaded?.has(image.relativePath) ? downloadedDescription : undefined}
            className="work-detail-image-card"
            data-context-menu="图片操作" data-context-action="preview" data-context-copy={fileName}
            key={image.id ?? image.path}
            onClick={() => onSelectMedia(image)}
            title={image.relativePath}
            type="button"
          >
            <span className="work-detail-image-preview">
              <WorkImageTile eager={images.length <= workImageBatch} alt={`${title} 图片 ${index + 1}：${fileName}`}
                url={kikoeruImageUrl(workId, image.url)} />
              <span className="work-detail-image-overlay"><Images aria-hidden="true" size={19} />预览</span>
            </span>
            <span className="work-detail-image-caption">
              <span className="cached-audio-label"><strong>{fileName}</strong>
                {downloaded?.has(image.relativePath) && <CachedAudioBadge downloaded />}</span>
              <small>{getParentPath(image.relativePath)}</small>
            </span>
          </button>
        );
      })}
    </div>
  );
});

const SubtitleList = memo(function SubtitleList({
  subtitles,
  onSelectSubtitle,
  selection,
}: {
  subtitles: LibrarySubtitleItem[];
  onSelectSubtitle: (subtitle: LibrarySubtitleItem) => void;
  selection?: DetailSubtitleSelection;
}) {
  const downloaded = useContext(DownloadedFiles);
  if (subtitles.length === 0) {
    return <EmptyContent icon={<ClosedCaptioning aria-hidden="true" size={28} />} message="这部作品没有可加载字幕。" />;
  }

  return (
    <ul className="work-detail-subtitle-list">
      {subtitles.map((subtitle) => {
        const row = subtitleRow(subtitle, selection);
        return (
          <li key={subtitle.id ?? subtitle.path}>
            <button
              {...row.props}
              aria-description={downloaded?.has(subtitle.relativePath) ? downloadedDescription : undefined}
              className="work-detail-subtitle-row"
              data-context-menu="字幕文件操作" data-context-action="subtitle" data-context-copy={row.name}
              onClick={() => onSelectSubtitle(subtitle)}
              title={subtitle.relativePath}
              type="button"
            >
              <span className="work-detail-subtitle-icon">{row.icon ?? <ClosedCaptioning aria-hidden="true" size={21} />}</span>
              <span>
                <span className="cached-audio-label"><strong>{row.name}</strong>
                  {downloaded?.has(subtitle.relativePath) && <CachedAudioBadge downloaded />}</span>
                <small>{row.failed && `${row.failed} · `}{getParentPath(subtitle.relativePath)}</small>
              </span>
              <span className="work-detail-subtitle-action">{row.action ?? "加载字幕"}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
});

function EmptyContent({ icon, message }: { icon: React.ReactNode; message: string }) {
  return (
    <div className="work-detail-empty" role="status">
      {icon}
      <p>{message}</p>
    </div>
  );
}

function DetailTags({ genres, minimum, onSelect }: {
  genres: string[]; minimum: number; onSelect?: (value: string) => void;
}) {
  const list = useRef<HTMLSpanElement>(null);
  const [limit, setLimit] = useState(minimum);
  const [expanded, setExpanded] = useState(false);
  // Metadata normalization returns new arrays even on playback updates.
  const labels = JSON.stringify(genres);
  useLayoutEffect(() => {
    const row = list.current!;
    if (genres.length <= minimum) return;
    const cover = row.closest(".work-detail-hero")!.querySelector(".work-detail-cover-frame")!;
    const copy = row.closest(".work-detail-hero-copy")!;
    const measure = () => {
      const bounds = row.getBoundingClientRect();
      if (!bounds.width) return;
      const art = cover.getBoundingClientRect();
      const space = art.right <= bounds.left ? art.bottom - bounds.top : 0;
      // Measure the same flex layout outside the grid flow, so the extra
      // rows can neither move the action bar nor enlarge their own budget.
      const sample = row.cloneNode(false) as HTMLElement;
      sample.classList.add("work-detail-tag-sample");
      sample.style.width = bounds.width + "px";
      const chips = genres.map(label => {
        const chip = row.firstElementChild!.cloneNode(false) as HTMLElement;
        chip.textContent = label;
        sample.append(chip);
        return chip;
      });
      row.after(sample);
      const bottom = Math.max(chips[minimum - 1].getBoundingClientRect().bottom,
        sample.getBoundingClientRect().top + space) + .5;
      // Try all labels before reserving any space for the count.
      let count = chips.findIndex(chip => chip.getBoundingClientRect().bottom > bottom);
      if (count < 0) count = genres.length;
      else {
        for (const chip of chips.slice(count)) chip.remove();
        const more = document.createElement("button");
        more.className = "metadata-chip clickable work-detail-more-tags";
        sample.append(more);
        while (count > minimum) {
          more.textContent = "+" + (genres.length - count);
          if (more.getBoundingClientRect().bottom <= bottom) break;
          chips[--count].remove();
        }
      }
      sample.remove();
      setLimit(count);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    for (const element of [row, cover, copy]) observer?.observe(element);
    if (!observer) window.addEventListener("resize", measure);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [labels, minimum, !!onSelect]);

  const visible = Math.max(minimum, limit);
  return <span className="metadata-chip-list work-detail-chip-list" ref={list}>
    {(expanded ? genres : genres.slice(0, visible)).map(genre =>
      <MetadataChip ariaLabel={`按详情标签筛选 ${genre}`} key={genre} onSelect={onSelect} value={genre} />)}
    {genres.length > visible && <button aria-expanded={expanded} className="metadata-chip clickable work-detail-more-tags"
      onClick={() => setExpanded(!expanded)} type="button">
      {expanded ? "收起" : `+${genres.length - visible}`}
    </button>}
  </span>;
}

function MetadataChip({
  ariaLabel,
  onSelect,
  value,
}: {
  ariaLabel: string;
  onSelect?: (query: string) => void;
  value: string;
}) {
  if (!onSelect) return <span className="metadata-chip">{value}</span>;

  return (
    <button
      aria-label={ariaLabel}
      className="metadata-chip clickable"
      onClick={() => onSelect(value)}
      type="button"
    >
      {value}
    </button>
  );
}

function getSourceLabel(sourceType: WorkSummary["sourceType"]): string | null {
  switch (sourceType) {
    case "local": return "本地资料库";
    case "kikoeru":
    case "dlsite": return null;
    case "generic_folder": return "本地文件夹";
    case "single_file": return "本地文件";
    case "manual": return "手动添加";
  }
}

function getLanguageLabel(language: string): string | null {
  const normalized = language.toLowerCase();
  if (normalized === "ja" || normalized === "jp") return "日语";
  if (normalized === "zh" || normalized.startsWith("zh-")) return "中文";
  if (normalized === "en" || normalized.startsWith("en-")) return "英语";
  if (normalized === "ko" || normalized.startsWith("ko-")) return "韩语";
  if (normalized === "mixed") return "多语言";
  if (normalized === "unknown") return null;
  return language;
}
