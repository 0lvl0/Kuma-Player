import { isAsmrServerUrl, kikoeruImageUrl } from "../../shared/kikoeruProvider";
import { audioExtensions, videoExtensions } from "../../shared/mediaTypes";
import { FavoriteButton } from "./WorkFavorites";
import { memo, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ClosedCaptioning, FilmStrip, Headphones, MusicNotes, PlayCircle, Playlist } from "@phosphor-icons/react";
import type { WorkSummary } from "./types";
import type { CollectionSummary } from "./types";
import { isWorkMetadataPending, normalizeWorkMetadata } from "./workMetadata";
import { WorkCoverBadges } from "./WorkCoverBadges";
import { CachedWorkCheck } from "./CachedAudioBadge";
import { OfflineCardBadge, useOfflineCard } from "./OfflineCardBadge";
import { isVoiceComicWork } from "../voiceComicAppCatalog";
import { isLocalComicId } from "../../shared/voiceComics";
import { isOfflineWorkId } from "../../shared/offline";
import { CardArtwork, localCardPreview } from "./CardArtwork";
import { ComicCover } from "./ComicCover";

interface WorkCardProps {
  footer?: ReactNode;
  work: WorkSummary;
  matchedAudio?: string;
  compactTrack?: boolean;
  distinguishSource?: boolean;
  recent?: boolean;
  checked?: boolean;
  showProgress?: boolean;
  eagerCover?: boolean;
  keepCover?: boolean;
  onSelect: (work: WorkSummary) => void;
  onMetadataFilter?: (query: string) => void;
  collections?: CollectionSummary[];
  collectionIds?: number[];
  activeCollectionId?: number | null;
  onAddToCollection?: (collectionId: number, work: WorkSummary) => void;
  onRemoveFromCollection?: (collectionId: number, work: WorkSummary) => void;
}

// Use the private preview endpoint only for card artwork. Keep the original
// path on the work itself for the player, gallery, and detail views.
function gridArtwork(work: WorkSummary, full: string) {
  return work.sourceType === "local" ? localCardPreview(full) : kikoeruImageUrl(work.id, full);
}

function normalizeProgress(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(100, value <= 1 ? value * 100 : value);
}

function cardMedia(work: WorkSummary, recent: boolean) {
  const path = recent && work.lastPlayedRelativePath;
  if (path) {
    const file = work.mediaFiles.find(item => item.relativePath === path);
    if (file?.type === "audio" || file?.type === "video") return file.type;
    // Recent index cards carry the last path, without loading the file manifest.
    const extension = /\.([^./\\]+)$/.exec(path)?.[1].toLowerCase();
    if (audioExtensions.some(ext => ext === extension)) return "audio";
    if (videoExtensions.some(ext => ext === extension)) return "video";
  }
  if (work.videoCount) return work.audioCount ? "mixed" : "video";
  return work.audioCount ? "audio" : null;
}

const mediaBadges = {
  audio: { icon: Headphones, label: "音声" },
  video: { icon: FilmStrip, label: "视频" },
  comic: { icon: FilmStrip, label: "漫画" },
  mixed: { icon: PlayCircle, label: "音视频" },
};

export const WorkCard = memo(function WorkCard({
  footer,
  work,
  matchedAudio,
  compactTrack,
  distinguishSource,
  recent,
  checked,
  showProgress = false,
  eagerCover = false,
  keepCover = false,
  onSelect,
  onMetadataFilter,
  collections = [],
  collectionIds = [],
  activeCollectionId = null,
  onAddToCollection,
  onRemoveFromCollection,
}: WorkCardProps) {
  const popupId = useId();
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [collectionId, setCollectionId] = useState("");
  const displayId = work.rjCode?.trim() || work.externalId?.trim() || sourceTypeLabel(work.sourceType);
  const title = work.title?.trim() || displayId;
  const progress = showProgress ? normalizeProgress(work.progress) : 0;
  const progressLabel = progress > 0 ? `播放进度 ${Math.round(progress)}%` : undefined;
  const cached = useOfflineCard(work.id);
  const description = [matchedAudio && `音轨 · ${matchedAudio}`, progressLabel, cached && "有缓存"]
    .filter(Boolean).join("，") || undefined;
  const progressLine = progress > 0 ? (
    <span aria-hidden="true" className="recent-cover-progress" style={{ width: `${progress}%` }} />
  ) : null;
  const metadata = normalizeWorkMetadata(work);
  const circle = metadata.circle ?? work.creator;
  const visibleGenres = window.dlsitePlayer?.isMobile ? [] : metadata.genres.slice(0, 6);
  // Desktop tags wrap to different heights. Keep the rows in flow and
  // release only the offscreen artwork, including comics in local lists.
  const mac = window.dlsitePlayer?.isTauri && window.dlsitePlayer.platform === "darwin";
  const recycle = mac && !keepCover;
  // Keep the current page lightweight even with hundreds of saved lists.
  const availableCollections = anchor ? collections.filter(c => !collectionIds.includes(c.id)) : [];
  const selecting = checked !== undefined;
  const hasCollections = !selecting && collections.length > 0;
  const closeMenu = () => {
    setAnchor(null);
    anchor?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (!anchor) return;
    const popup = menu.current;
    if (!popup || !hasCollections) { setAnchor(null); return; }
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = popup;
      const left = Math.min(rect.right - width, window.innerWidth - width - 8);
      const top = rect.bottom + 6 + height < window.innerHeight - 8 ? rect.bottom + 6 : rect.top - height - 6;
      popup.style.left = `${Math.max(8, left)}px`;
      popup.style.top = `${Math.max(8, top)}px`;
    };
    const outside = ({ target }: PointerEvent | FocusEvent) => {
      if (target instanceof Node && !popup.contains(target) && !anchor.contains(target)) setAnchor(null);
    };
    place();
    (popup.querySelector<HTMLElement>("select, button:enabled") ?? popup).focus({ preventScroll: true });
    const listeners = new AbortController();
    const { signal } = listeners;
    document.addEventListener("pointerdown", outside, { signal });
    document.addEventListener("focusin", outside, { signal });
    window.addEventListener("resize", place, { signal });
    window.addEventListener("scroll", place, { signal, capture: true });
    return () => listeners.abort();
  }, [anchor, hasCollections, activeCollectionId]);
  const voiceComic = isVoiceComicWork(work);
  const asmr = work.sourceType === "kikoeru" && work.rootPaths?.some(isAsmrServerUrl);
  const offline = isOfflineWorkId(work.id);
  const sourceKey = voiceComic ? "comic" : asmr ? "asmr" : offline ? "offline" : work.sourceType;
  const source = isLocalComicId(work.id) ? "本地音声漫画" : sourceTypeLabel(sourceKey);
  const sourceLabel = offline ? <CachedWorkCheck /> : recent ? <b className="recent-source">{source}</b> : source;
  const language = voiceComic ? voiceComicEditionLabel(work)
    : offline && work.language === "unknown" ? null : languageLabel(work.language);
  const byline = [language, circle].filter(Boolean).join(" · ");
  const separator = offline ? " " : " · ";
  const meta = work.metadataJson;
  const comic = voiceComic || (offline && [meta?.workType, meta?.work_type, meta?.work_type_string, ...metadata.genres]
    .some(value => typeof value === "string" && /^(?:MNG|comic|voice-comic|音声漫画|漫画|マンガ)$/i.test(value.trim())));
  const media = (recent || offline) && (comic ? "comic" : cardMedia(work, !!recent));
  const badge = media && mediaBadges[media];
  const MediaIcon = badge ? badge.icon : MusicNotes;
  const actionTitle = distinguishSource ? `${title} · ${source}` : title;

  return (
    <article
      // Keep compact search results in place between input blur and the
      // click on a title or cache badge outside the cover button.
      tabIndex={window.dlsitePlayer?.isMobile ? -1 : undefined}
      data-recent-source={recent || offline ? sourceKey : undefined}
      style={mac ? { contain: "layout style" } : undefined}
      className="work-card" data-context-menu="作品操作" data-context-copy={title} data-context-copy-label="复制标题"
      onClick={(event) => {
        if (event.target instanceof Element && !event.target.closest("button, select, [popover]")) {
          onSelect(work);
        }
      }}
    >
      <button aria-label={`${selecting ? "选择" : "打开"}作品 ${actionTitle}`} aria-description={description}
        role={selecting ? "checkbox" : undefined} aria-checked={checked}
        className="work-card-main" data-context-action={selecting ? undefined : "details"} onClick={() => onSelect(work)} type="button">
        <div className="cover">
          {voiceComic && work.coverPath ? <ComicCover key={work.coverPath}
            url={isLocalComicId(work.id) ? localCardPreview(work.coverPath) : work.coverPath}
            title={title} layout="fill" fit="cover" recycle={recycle} />
            : work.coverPath
              ? <CardArtwork alt="" eager={eagerCover} url={gridArtwork(work, work.coverPath)} recycle={recycle} />
              : <span className="work-art-placeholder"><MediaIcon aria-hidden="true" size={46} weight="duotone" />无封面</span>}
          {work.hasSubtitles && <span className="fs-caption-badge" aria-label="有字幕" title={window.dlsitePlayer?.isTauri ? undefined : "有字幕"}>
            <ClosedCaptioning aria-hidden="true" size={17} weight="fill" />
          </span>}
          <WorkCoverBadges work={work} />
          {selecting && <span className="recent-check" aria-hidden="true">
            {checked && <Check size={17} weight="bold" />}
          </span>}
          {progressLine}
        </div>
      </button>
      {badge && <span className="recent-media-badge" data-caption={work.hasSubtitles || undefined}>
        <MediaIcon size={14} weight="bold" aria-hidden="true" />{badge.label}
      </span>}
      {!selecting && <FavoriteButton work={work} label={actionTitle} />}
      <div className="work-card-body">
        <div className="work-card-title-row">
          <strong title={title}>{cached && <OfflineCardBadge />}{title}</strong>
          {hasCollections && (
            <button type="button" className="work-collection-trigger" data-context-action="lists"
              aria-controls={anchor ? popupId : undefined} aria-expanded={!!anchor} aria-haspopup="dialog"
              onClick={event => setAnchor(anchor ? null : event.currentTarget)}
              aria-label={`管理列表 ${actionTitle}`} title="管理列表">
              <Playlist size={17} weight={collectionIds.length ? "fill" : "regular"} aria-hidden="true" />
            </button>
          )}
        </div>
        {matchedAudio ? <small title={matchedAudio}>
          <span>{sourceLabel}{separator}</span>{!compactTrack && "音轨 · "}{matchedAudio}
        </small> : <small>
          {sourceLabel}{byline && separator}{byline}
        </small>}
        {footer}
        {isWorkMetadataPending(work) ? (
          <span aria-label={`${title}元数据状态`} className="work-metadata-status missing">待同步</span>
        ) : null}
        {visibleGenres.length > 0 ? (
          <div className="work-tag-list" aria-label="作品标签">
            {visibleGenres.map((genre) => selecting ? <span className="work-tag-chip" key={genre}>{genre}</span> : (
              <button
                aria-label={`按标签筛选 ${genre}`}
                className="work-tag-chip"
                key={genre}
                onClick={() => onMetadataFilter?.(genre)}
                type="button"
              >
                {genre}
              </button>
            ))}
          </div>
        ) : null}
        {anchor && hasCollections ? createPortal(
          <div ref={menu} id={popupId} role="dialog" tabIndex={-1} data-back-popover
            className="work-collection-controls" aria-label={`${actionTitle} 列表操作`}
            onClick={event => event.stopPropagation()}
            onKeyDown={event => {
              if (event.key === "Escape" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                closeMenu();
              }
            }}>
            <b title={actionTitle}>管理列表 · {actionTitle}</b>
            {availableCollections.length > 0 ? (
              <div>
                <select aria-label={`${actionTitle} 加入列表`} value={collectionId} onChange={(event) => setCollectionId(event.target.value)}>
                  <option value="" disabled>选择列表</option>
                  {availableCollections.map((collection) => (
                    <option key={collection.id} value={collection.id}>{collection.name}</option>
                  ))}
                </select>
                <button
                  aria-label={`将 ${actionTitle} 加入所选列表`}
                  disabled={!availableCollections.some((collection) => String(collection.id) === collectionId)}
                  onClick={() => {
                    onAddToCollection?.(Number(collectionId), work);
                    setCollectionId("");
                    closeMenu();
                  }}
                  type="button"
                >
                  加入
                </button>
              </div>
            ) : (
              <small>已加入全部列表</small>
            )}
            {activeCollectionId && (
              <button
                className="remove-collection-item"
                aria-label={`从当前列表移除 ${actionTitle}`}
                onClick={() => { closeMenu(); onRemoveFromCollection?.(activeCollectionId, work); }}
                type="button"
              >
                从当前列表移除
              </button>
            )}
          </div>,
          anchor.closest(".app-shell") ?? document.body,
        ) : null}
      </div>
    </article>
  );
});

function voiceComicEditionLabel(work: WorkSummary): string | null {
  const mediaId = work.metadataJson?.voiceComicLastPlayedMediaId;
  if (typeof mediaId !== "string" || !mediaId) return null;
  const editions = work.metadataJson?.voiceComicEditions;
  const translated = editions !== null && typeof editions === "object" && !Array.isArray(editions)
    && Object.prototype.hasOwnProperty.call(editions, mediaId) && (editions as Record<string, unknown>)[mediaId] === "translated";
  return translated ? "汉化版" : "日文原版";
}

function sourceTypeLabel(sourceType: WorkSummary["sourceType"] | "comic" | "asmr" | "offline"): string {
  const labels = {
    comic: "远程音声漫画",
    asmr: "ASMR.ONE",
    offline: "已缓存",
    local: "本地",
    dlsite: "DLsite",
    kikoeru: "Kikoeru",
    generic_folder: "普通文件夹",
    single_file: "单文件",
    manual: "手动",
  };
  return labels[sourceType];
}

function languageLabel(language: string): string {
  const labels: Record<string, string> = {
    ja: "日文",
    zh: "中文",
    en: "英文",
    ko: "韩文",
    mixed: "多语言",
    unknown: "未知语言",
  };
  return labels[language] ?? language;
}
