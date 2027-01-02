import { ArrowClockwise, ArrowSquareOut, Check, FilmSlate, FolderOpen, FolderSimple, GearSix, MagnifyingGlass, Play, Tag, X } from "@phosphor-icons/react";
import { onlineManager } from "@tanstack/react-query";
import { type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ComicPaging } from "../hooks/usePagedVoiceComics";
import { ScrollFeedEnd } from "../hooks/useScrollFeed";
import { LibraryPlaceholder } from "./LibraryPlaceholder";
import { ComicTagPicker } from "./ComicTagPicker";
import type { VoiceComicDlsiteTag } from "../../shared/voiceComics";
import { ModalDialog } from "./ModalDialog";
import { editionLabels, formatDuration, pageLayout, productCode, tagKey, useOfficialComicTags, versionFileLabels, withComicTags } from "./comicPresentation";
import { ComicCover } from "./ComicCover";
import { localCardPreview } from "./CardArtwork";
import { ComicSourceChooser, ComicSourceManager, ComicSourceSwitcher, LocalComicSources, type LocalComicControls } from "./LocalComicSources";
import { CatalogGrid } from "./CatalogGrid";
import { catalogSelection, remountPosition, revealCard, useCatalogSnapshot, type CatalogPosition } from "../hooks/useCatalogSnapshot";
import { FavoriteButton } from "./WorkFavorites";
import { LibraryPageHeader, LibrarySearch } from "./LibraryPageHeader";
import { getDlsiteProductPage } from "./workMetadata";
import "./voice-comic-library.css";

export type { LocalComicControls } from "./LocalComicSources";

export interface VoiceComicVersion {
  id: string;
  title: string;
  format: string;
  edition: "translated" | "original";
  durationMs: number | null;
  mediaUrl?: string;
}

export interface VoiceComicWork {
  id: string;
  title: string;
  code: string | null;
  circle: string | null;
  coverUrl: string | null;
  durationMs: number | null;
  addedAt: string;
  tags: string[];
  versions: VoiceComicVersion[];
}

export interface VoiceComicLibraryViewProps {
  local?: LocalComicControls;
  paging?: ComicPaging;
  onOpenDetail?: (id: string) => void;
  returnPosition?: RefObject<CatalogPosition | null>;
  works?: VoiceComicWork[];
  layout?: "desktop" | "web";
  unconnectedArt?: string;
  preview?: boolean;
  onShowPreview?: () => void;
  onOpenSettings?: () => void;
  onPlay?: (work: VoiceComicWork, version: VoiceComicVersion) => void;
  onLoadDlsiteTags?: (code: string) => Promise<VoiceComicDlsiteTag[]>;
  connectionError?: string | null;
  onReconnect?: () => void;
  scan?: {
    start: () => void;
    emptyScan?: { id: string; workCount: number; confirm: () => void };
    disabled: boolean;
    scanUnavailable: boolean;
    message: string | null;
    error: string | null;
  };
  closeOnPlay?: boolean;
  emptyTitle?: string;
  emptyDescription?: string;
}

const emptyWorks: VoiceComicWork[] = [];
type Filter = "all" | "translated" | "original";

function MobileComicSummary({ local, count, failed }: {
  local: LocalComicControls; count: ReactNode; failed: boolean;
}) {
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline());
  return <span className="comic-library-summary">
    {local.active ? <span>{local.roots.length} 个文件夹</span>
      : !online || failed ? <span className="fs-connection fs-offline">{online ? "连接失败" : "离线"}</span>
      : <span className="fs-connection fs-online"><i aria-hidden="true" />已连接</span>}
    {count}
  </span>;
}

export function VoiceComicLibraryView({
  layout = "desktop", unconnectedArt, paging, onOpenDetail, returnPosition, local,
  works = emptyWorks, preview = false, onShowPreview, onOpenSettings, onPlay, onLoadDlsiteTags,
  scan: serverScan, connectionError: serverError, onReconnect, closeOnPlay = false, emptyTitle, emptyDescription,
}: VoiceComicLibraryViewProps) {
  const mobile = local?.mobile ?? window.dlsitePlayer?.isMobile;
  const [managing, setManaging] = useState(false);
  const firstSource = local && !local.hasServer && !local.roots.length;
  const mobileControls = mobile && layout === "desktop" && local;
  const mobileSource = mobileControls && !firstSource ? local : undefined;
  const localLibrary = local?.active ? local : undefined;
  const scan = localLibrary || firstSource ? undefined : serverScan;
  const connectionError = localLibrary || firstSource ? null : serverError;
  const desktop = layout === "desktop";
  const [localQuery, changeQuery] = useState("");
  const [confirmingScan, setConfirmingScan] = useState<string | null>(null);
  const keepIndex = useRef<HTMLButtonElement>(null);
  const [localFilter, changeFilter] = useState<Filter>("all");
  const [localTag, changeTag] = useState<string | null>(null);
  const [localOfficial, changeOfficial] = useState(() => new Map<string, VoiceComicDlsiteTag[]>());
  const [localSort, changeSort] = useState<"added" | "name">("added");
  const query = paging?.filters.query ?? localQuery;
  const filter = paging?.filters.edition ?? localFilter;
  const activeTag = paging ? paging.filters.tag : localTag;
  const sort = paging?.filters.sort ?? localSort;
  const setQuery = (value: string) => paging ? paging.change({query: value}) : changeQuery(value);
  const setFilter = (value: Filter) => paging ? paging.change({edition: value}) : changeFilter(value);
  const setActiveTag = (value: string | null) => paging ? paging.change({tag: value}) : changeTag(value);
  const officialTags = paging?.official ?? localOfficial;
  const setOfficialTags = paging?.setOfficial ?? changeOfficial;
  const scroll = useRef<HTMLDivElement>(null);
  useCatalogSnapshot(scroll, ".voice-comic-card", returnPosition);
  const key = paging?.scrollFeed.resetKey;
  const positions = paging?.positions;
  const rows = useRef({ key, works });
  const restore = remountPosition(scroll, returnPosition) ?? (key ? positions?.get(key) : undefined);
  useLayoutEffect(() => {
    const list = scroll.current;
    const previous = rows.current;
    rows.current = { key, works };
    // A scan can insert rows above a live (including covered) grid. Keep the
    // same work at the same offset without measuring every mounted card.
    if (!list || !key || key !== previous.key || previous.works === works || !list.scrollTop) return;
    const extent = list.firstElementChild as HTMLElement | null;
    const columns = Number(extent?.dataset.columns);
    const pitch = Number(extent?.dataset.rowPitch);
    if (!columns || !pitch) return;
    const row = Math.floor(list.scrollTop / pitch);
    const id = previous.works[row * columns]?.id;
    if (!id || works[row * columns]?.id === id) return;
    const next = works.findIndex(work => work.id === id);
    if (next >= 0) list.scrollTop += (Math.floor(next / columns) - row) * pitch;
  }, [key, works]);
  useLayoutEffect(() => {
    const list = scroll.current;
    if (!list || paging?.pending) return;
    // Focus belongs to the page we came from even when this host doesn't
    // keep a separate history of filter positions.
    const target = remountPosition(scroll, returnPosition);
    const saved = key ? positions?.get(key) : undefined;
    list.scrollTop = target?.top ?? (saved && rows.current.works.some(work => work.id === saved.id) ? saved.top : 0);
    if (target && returnPosition) {
      returnPosition.current = null;
      const card = Array.from(list.querySelectorAll<HTMLButtonElement>(".voice-comic-card"))
        .find(button => button.dataset.workId === target.id);
      card?.focus({ preventScroll: true });
      if (card) revealCard(list, card.getBoundingClientRect());
    }
    if (!key || !positions) return;
    const remember = () => {
      const top = list.scrollTop;
      const extent = list.firstElementChild as HTMLElement | null;
      const columns = Number(extent?.dataset.columns);
      const pitch = Number(extent?.dataset.rowPitch);
      const index = pitch && columns ? Math.floor(top / pitch) * columns : 0;
      const id = rows.current.works[index]?.id;
      positions.delete(key);
      if (id && top > 0) {
        positions.set(key, { top, id });
        if (positions.size > 8) positions.delete(positions.keys().next().value!);
      }
    };
    list.addEventListener("scroll", remember, { passive: true });
    return () => list.removeEventListener("scroll", remember);
  }, [key, positions, paging?.pending, returnPosition]);
  const [selection, setSelection] = useState<{ workId: string; versionId: string | null } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const dialogId = useId();
  const tagLabels = useMemo(() => {
    const labels = new Map<string, string>();
    for (const tags of officialTags.values()) {
      for (const tag of tags) labels.set(tagKey(tag.original), tag.label);
    }
    return labels;
  }, [officialTags]);
  const displayWorks = useMemo(() => works.map(work => withComicTags(work, officialTags)), [works, officialTags]);
  const selectedWork = displayWorks.find((work) => work.id === selection?.workId);
  const selectedCode = preview ? null : productCode(selectedWork);
  const dlsitePage = getDlsiteProductPage(selectedCode, "maniax");
  const productLink = dlsitePage ? (
    <a className="voice-comic-dlsite-link" href={dlsitePage} rel="noreferrer" target="_blank"
      aria-label={`在 DLsite 打开 ${selectedCode}`}>
      在 DLsite 打开 <ArrowSquareOut aria-hidden="true" size={16} />
    </a>
  ) : null;
  const selectedVersion = selectedWork?.versions.find((version) => version.id === selection?.versionId)
    ?? selectedWork?.versions[0];
  const fileLabels = selectedWork ? versionFileLabels(selectedWork.versions) : [];
  const playbackHint = !selectedVersion ? "这部作品尚无可播放版本。"
    : !onPlay ? "等待连接漫画服务后，即可播放所选版本。" : null;
  useOfficialComicTags(dlsitePage && !localLibrary ? selectedCode : null, onLoadDlsiteTags, setOfficialTags);
  const paged = Boolean(paging);
  const filteredWorks = useMemo(() => {
    if (paged) return displayWorks;
    const terms = query.trim().toLocaleLowerCase("zh-CN").split(/\s+/).filter(Boolean);
    const activeKey = activeTag ? tagKey(activeTag) : null;
    return displayWorks.filter((work) => {
      if (filter !== "all" && !work.versions.some((version) => version.edition === filter)) return false;
      if (activeKey && !work.tags.some((tag) => tagKey(tag) === activeKey)) return false;
      const localized = work.tags.map((tag) => tagLabels.get(tagKey(tag)));
      const text = [work.title, work.code, work.circle, ...work.tags, ...localized].join(" ").toLocaleLowerCase("zh-CN");
      return terms.every((term) => text.includes(term));
    }).sort((left, right) => {
      if (sort === "added") {
        const difference = (Date.parse(right.addedAt) || 0) - (Date.parse(left.addedAt) || 0);
        if (difference) return difference;
      }
      return left.title.localeCompare(right.title, "zh-CN", { numeric: true });
    });
  }, [displayWorks, query, filter, sort, activeTag, tagLabels, paged]);
  const previousTag = useRef(restore ? activeTag : null);
  useEffect(() => {
    if (activeTag && !mobile && previousTag.current !== activeTag) searchRef.current?.focus();
    previousTag.current = activeTag;
  }, [activeTag, mobile]);
  const clearFilters = () => { setQuery(""); setFilter("all"); setActiveTag(null); };
  const tagLabel = (tag: string) => tagLabels.get(tagKey(tag)) ?? tag;

  const hasWorks = works.length > 0 || Boolean(paging?.available);
  const showBrowse = !firstSource && (hasWorks || (mobile && paging?.pending));
  const hasFilters = Boolean(query.trim() || activeTag || filter !== "all");
  const waitingForFilter = paging?.waitingForNetwork && (hasFilters || sort !== "catalog");
  const tags = selectedWork && (
    <div className="voice-comic-tags" role="group" aria-label="作品标签">
      {selectedWork.tags.length ? selectedWork.tags.map((tag) => <button key={tag} type="button" className="voice-comic-tag-chip"
        aria-label={`按标签筛选 ${tagLabel(tag)}`} title={tagLabel(tag) === tag ? undefined : tag}
        onClick={() => { setActiveTag(tag); setQuery(""); setSelection(null); }}>
        {tagLabel(tag)}
      </button>) : <p>暂无作品标签</p>}
    </div>
  );
  const scanFeedback = scan?.error || scan?.message;
  const emptyScan = scan?.emptyScan;
  const localFeedback = !managing && local && !local.loading && (local.error || local.message ||
    (local.pending ? "正在读取本地音声漫画…" : null));
  const emptyLocal = localLibrary && !works.length && !paging?.pending && !hasFilters;
  const count = <span aria-live="polite">
    {paging ? paging.waitingForNetwork ? "等待联网" : paging.retainingGrid && !connectionError ? "正在筛选…"
      : paging.pending ? "正在加载…" : paging.total == null
      ? `已加载 ${works.length} 部作品` : `${paging.total} 部作品`
      : <>{hasFilters ? `显示 ${filteredWorks.length} / ` : ""}{works.length} 部作品</>}
  </span>;

  const inlineSource = local && !firstSource && !mobileSource ? local : undefined;
  const summary = mobileSource && !paging?.waitingForNetwork && !paging?.pending && !paging?.retainingGrid
    ? <MobileComicSummary local={mobileSource} failed={!!connectionError}
        count={connectionError && !hasWorks ? null : count} />
    : count;

  return <section className="voice-comic-page catalog-page" aria-label="音声漫画作品库"
    data-comic-sources={local ? true : undefined} data-mobile-source={mobileSource ? true : undefined}>
    <LibraryPageHeader
      title="音声漫画"
      switcher={mobileSource && <ComicSourceSwitcher mobile local={mobileSource} onOpenSettings={onOpenSettings} />}
      searchList={desktop && showBrowse ? scroll : undefined}
      meta={mobileSource ? summary : !local && (showBrowse || scan || preview) ? <>
        {showBrowse || scan ? count : null}
        {preview ? <span role="status">示例作品 · 仅用于预览界面</span> : null}
      </> : undefined}
      actions={mobileControls ? <button type="button" className="comic-source-settings"
        aria-haspopup="dialog" aria-expanded={managing} onClick={() => setManaging(true)}>
        <GearSix size={20} aria-hidden="true" />来源设置
      </button> : local || scan || (connectionError && onReconnect) ? <>
        {connectionError && onReconnect ? <button type="button" className="library-header-action" onClick={onReconnect}>
          <ArrowClockwise aria-hidden="true" size={16} />重新连接远程音声漫画
        </button> : null}
        {scan ? <button type="button" className="library-header-action" disabled={scan.disabled}
          title={scan.scanUnavailable ? "当前服务未开放扫描接口。" : undefined}
          aria-describedby={scanFeedback ? `${dialogId}-scan` : undefined} onClick={scan.start}>
          <FolderSimple aria-hidden="true" size={16} />{scan.scanUnavailable ? "扫描远程目录（服务未开放）" : "扫描远程目录"}
        </button> : null}
        {local && <button type="button" className="comic-manage-sources" aria-label="管理来源" title="管理来源"
          aria-haspopup="dialog" aria-expanded={managing} onClick={() => setManaging(true)}>
          <GearSix size={21} aria-hidden="true" />
        </button>}
      </> : undefined}
      search={showBrowse || inlineSource ? <>
        {inlineSource && <LocalComicSources local={inlineSource} onOpenSettings={onOpenSettings}
          onManage={() => setManaging(true)} count={count} />}
        {showBrowse && <LibrarySearch value={query} onChange={setQuery} inputRef={searchRef}
          label="搜索音声漫画" placeholder="搜索标题、编号、社团或标签" />}
      </> : undefined}
      controls={showBrowse ? <>
        <div className="library-header-segments" role="group" aria-label="作品筛选">
          {([["all", "全部"], ["translated", "汉化版"], ["original", "日文原版"]] as const).map(([value, label]) =>
            <button type="button" key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
        </div>
        <select aria-label="作品排序" title="作品排序" value={sort} onChange={(event) => paging
          ? paging.change({ sort: event.target.value as ComicPaging["filters"]["sort"] })
          : changeSort(event.target.value as "added" | "name")}>
          {paging && <option value="catalog">资料库顺序</option>}
          <option value="added">最近添加</option>
          <option value="name">名称</option>
        </select>
        {paging && <button type="button" className="library-header-action fs-tag-trigger"
          aria-haspopup="dialog" aria-expanded={paging.tagsOpen} data-filtered={activeTag ? true : undefined}
          onClick={() => paging.setTagsOpen(true)}>
          <Tag size={16} aria-hidden="true" weight={activeTag ? "fill" : "regular"} />标签{activeTag ? " 1" : ""}
        </button>}
      </> : undefined}
      notice={localFeedback || connectionError || scanFeedback || activeTag || waitingForFilter ? <>
        {localFeedback && <span role={local?.error ? "alert" : "status"}>{localFeedback}</span>}
        {connectionError ? <span role="alert">{connectionError}</span> : null}
        {scanFeedback ? <span id={`${dialogId}-scan`} role={scan?.error ? "alert" : "status"}>{scanFeedback}</span> : null}
        {emptyScan && <button type="button" className="library-header-action" aria-haspopup="dialog"
          onClick={() => setConfirmingScan(emptyScan.id)}>清空索引…</button>}
        {waitingForFilter && <><span role="status">
          {paging.retainingGrid ? "暂时显示原列表，联网后自动筛选。" : "联网后自动筛选。"}
        </span><button type="button" className="library-header-action" onClick={paging.cancelFilter}>取消筛选</button></>}
        {activeTag ? <div className="voice-comic-active-tag" role="group" aria-label="当前标签筛选">
          <span>标签筛选</span>
          <button type="button" className="voice-comic-tag-chip" aria-label={`清除标签筛选 ${tagLabel(activeTag)}`}
            onClick={() => { setActiveTag(null); if (!mobile) searchRef.current?.focus(); }}>
            {tagLabel(activeTag)}<X aria-hidden="true" size={13} />
          </button>
        </div> : null}
      </> : undefined}
    />
    {managing && local && <ComicSourceManager local={local} onOpenSettings={onOpenSettings}
      scan={scan} onReconnect={connectionError ? onReconnect : undefined} onClose={() => setManaging(false)} />}
    {paging?.tagsOpen && <ComicTagPicker paging={paging} />}
    {emptyScan && confirmingScan === emptyScan.id && <ModalDialog
      role="alertdialog" initialFocusRef={keepIndex} titleId={`${dialogId}-empty-title`}
      descriptionId={`${dialogId}-empty-description`} onClose={() => setConfirmingScan(null)}>
      <h3 id={`${dialogId}-empty-title`}>确认远程目录已清空？</h3>
      <p className="dialog-description" id={`${dialogId}-empty-description`}>
        如果远程服务暂时断开，请保留原列表。确认后会重新扫描，仍未发现作品时才会清空服务端的 {emptyScan.workCount} 部作品索引，所有连接的设备都会受影响。原文件和播放记录会保留。
      </p>
      <div className="dialog-actions">
        <button type="button" ref={keepIndex} onClick={() => setConfirmingScan(null)}>保留原列表</button>
        <button type="button" className="danger-button" onClick={() => {
          setConfirmingScan(null);
          emptyScan.confirm();
        }}>确认清空索引</button>
      </div>
    </ModalDialog>}
    <div className="voice-comic-library" ref={scroll}>
      {firstSource && local ? local.loading ? <div className="voice-comic-empty" role="status">正在读取音声漫画来源…</div>
        : <ComicSourceChooser local={local} onOpenSettings={onOpenSettings} />
      : emptyLocal && localLibrary ? <div className="voice-comic-empty comic-local-empty">
        <FolderOpen aria-hidden="true" size={44} weight="duotone" />
        <h2>{localLibrary.pending ? "正在读取本地音声漫画…" : "没有找到可播放的音声漫画"}</h2>
        {mobileControls ? <p>在「来源设置」中添加文件夹或重新扫描。</p>
          : <button type="button" className="voice-comic-primary-button" disabled={localLibrary.pending} onClick={localLibrary.add}>
            添加文件夹
          </button>}
      </div> : paging?.waitingForNetwork && !works.length ? <div className="voice-comic-empty" role="status">
        网络已断开，联网后自动读取作品。
      </div> : paging?.pending && mobile ? <LibraryPlaceholder label="正在加载漫画作品…" comic />
        : paging?.pending ? <div className="voice-comic-empty" role="status">
        {hasFilters || sort !== "catalog" ? "正在检索漫画资料库…" : "正在加载作品…"}
      </div> : works.length === 0 && (!hasWorks || connectionError || (!hasFilters && sort === "catalog")) ? <div className="voice-comic-empty">
        {unconnectedArt ? <img className="library-connection-art" alt="" src={unconnectedArt} />
          : <FilmSlate aria-hidden="true" size={42} weight="light" />}
        <h2>{emptyTitle ?? (preview ? "暂无示例作品" : "尚未连接漫画资料库")}</h2>
        <p>{emptyDescription ?? (preview ? "添加示例作品后，可以在这里预览封面和版本选择。"
          : "连接后，作品封面和视频版本会显示在这里。")}</p>
        {!local && onOpenSettings ? <button type="button" className="voice-comic-primary-button" onClick={onOpenSettings}>
          设置远程音声漫画
        </button> : null}
        {!preview && onShowPreview ? <button type="button" className="voice-comic-primary-button" onClick={onShowPreview}>
          查看示例作品
        </button> : null}
      </div> : filteredWorks.length ? <CatalogGrid className="voice-comic-grid" items={filteredWorks} key={key}
        restore={restore}>
        {(work, index, total) => {
          const editions = (["translated", "original"] as const)
            .filter((edition) => work.versions.some((version) => version.edition === edition));
          const facts = [work.code || "自定义作品", formatDuration(work.durationMs), `${work.versions.length} 个版本`].filter(Boolean);
          const editionText = editions.map((edition) => editionLabels[edition]).join("、");
          const cover = localLibrary && work.coverUrl ? localCardPreview(work.coverUrl) : work.coverUrl;
          const card = <button type="button" className="voice-comic-card" data-context-action="details" data-work-id={work.id} key={work.id}
            aria-label={`查看作品 ${work.title}`}
            aria-description={desktop ? [editionText, ...facts].filter(Boolean).join(" · ") : editionText || undefined}
            title={desktop && !window.dlsitePlayer?.isTauri ? `${work.title}\n${facts.join(" · ")}` : undefined}
            onClick={() => {
              if (onOpenDetail) {
                if (returnPosition) returnPosition.current = catalogSelection(scroll, work.id, index);
                onOpenDetail(work.id);
                return;
              }
              setSelection({
                workId: work.id,
                versionId: (filter === "all" ? work.versions[0] : work.versions.find((version) => version.edition === filter))?.id ?? null,
              });
            }}>
            <ComicCover key={cover} url={cover} title={work.title}
              className={localLibrary && !cover ? "comic-library-artwork" : undefined}>
              {local && work.versions.length > 1 && <span className="comic-version-count" aria-hidden="true">
                {work.versions.length} 个版本
              </span>}
              {editions.length > 0 && <span className="voice-comic-card-editions" aria-hidden="true">
                {editions.map((edition) => <span key={edition} title={window.dlsitePlayer?.isTauri ? undefined : editionLabels[edition]}>
                  {edition === "translated" ? "中" : "日"}
                </span>)}
              </span>}
            </ComicCover>
            {!desktop && <span className="voice-comic-card-facts">
              {facts.map((fact, index) => <span key={index}>{fact}</span>)}
            </span>}
            <strong className="voice-comic-card-title" title={desktop ? undefined : work.title}>{work.title}</strong>
            <span className="voice-comic-card-circle">{work.circle || "社团未收录"}</span>
          </button>;
          return desktop ? <article className="voice-comic-work" key={work.id}
            aria-posinset={total ? index + 1 : undefined} aria-setsize={total}
            data-context-menu="作品操作" data-context-copy={work.title} data-context-copy-label="复制标题">
            {card}
            <FavoriteButton work={work} />
          </article> : card;
        }}
      </CatalogGrid> : <div className="voice-comic-empty" role="status">
        <MagnifyingGlass aria-hidden="true" size={34} weight="light" />
        <h2>没有找到匹配的作品</h2>
        <p>试试其他关键词，或清除筛选条件。</p>
        <button type="button" onClick={clearFilters}>清除筛选</button>
      </div>}
      {paging && !paging.retainingGrid && works.length > 0 && <ScrollFeedEnd loaded={works.length} feed={paging.scrollFeed} />}
    </div>

    {selectedWork ? <ModalDialog titleId={`${dialogId}-title`} descriptionId={playbackHint ? `${dialogId}-help` : undefined}
      className="voice-comic-dialog" onClose={() => setSelection(null)}>
      <div className="voice-comic-dialog-body">
        <button type="button" className="voice-comic-close-button" aria-label="关闭作品详情" onClick={() => setSelection(null)}>
          <X aria-hidden="true" size={17} weight="bold" />
        </button>
        <div className="voice-comic-detail">
          <ComicCover key={selectedWork.coverUrl} url={selectedWork.coverUrl} title={selectedWork.title} layout="compact" immediate />
          <div className="voice-comic-detail-copy">
            <div className="voice-comic-detail-source">
              {preview ? <span>示例作品</span> : null}
              <span>{selectedWork.code || "自定义作品"}</span>
              {desktop && productLink}
            </div>
            <h2 id={`${dialogId}-title`}>{selectedWork.title}</h2>
            <p>{[selectedWork.circle || "社团未收录", formatDuration(selectedWork.durationMs)].filter(Boolean).join(" · ")}</p>
            {!mobile && tags}
          </div>
        </div>
        {mobile && tags}
        {selectedWork.versions.length ? <fieldset className="voice-comic-version-list">
          <legend>选择版本 <span aria-hidden="true">{selectedWork.versions.length}</span></legend>
          {selectedWork.versions.map((version, index) => {
            const edition = editionLabels[version.edition];
            const layout = pageLayout(version.title);
            const duration = formatDuration(version.durationMs);
            return <label className="voice-comic-version" key={version.id} title={version.title}>
              <input type="radio" name={`${dialogId}-version`} value={version.id}
                aria-label={[edition, layout, version.title, version.format, duration].filter(Boolean).join(" · ")}
                checked={selectedVersion?.id === version.id}
                onChange={() => setSelection({ workId: selectedWork.id, versionId: version.id })} />
              <Check aria-hidden="true" size={12} weight="bold" />
              <strong>{edition}{layout ? <span>{layout}</span> : null}</strong>
              <span className="voice-comic-version-file">{fileLabels[index]}</span>
              <small>{version.format}</small>
              <span className="voice-comic-version-time">{duration ?? "—"}</span>
            </label>;
          })}
        </fieldset> : null}
      </div>
      <div className="voice-comic-dialog-footer">
        {!desktop && productLink}
        {playbackHint ? <p id={`${dialogId}-help`}>{playbackHint}</p> : null}
        <button type="button" className="voice-comic-primary-button" disabled={!onPlay || !selectedVersion}
          aria-describedby={playbackHint ? `${dialogId}-help` : undefined} onClick={() => {
            if (onPlay && selectedVersion) {
              onPlay(selectedWork, selectedVersion);
              if (closeOnPlay) setSelection(null);
            }
          }}>
          <Play aria-hidden="true" size={17} weight="fill" />播放所选版本
        </button>
      </div>
    </ModalDialog> : null}
  </section>;
}
