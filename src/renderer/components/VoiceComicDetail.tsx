import { ArrowLeft, ArrowSquareOut, Play } from "@phosphor-icons/react";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import type { ComicPaging } from "../hooks/usePagedVoiceComics";
import { ComicCover } from "./ComicCover";
import { FavoriteButton } from "./WorkFavorites";
import type { VoiceComicLibraryViewProps, VoiceComicVersion, VoiceComicWork } from "./VoiceComicLibraryView";
import { editionLabels, formatDuration, pageLayout, productCode, sharedVersionFolder, tagKey, useOfficialComicTags, withComicTags } from "./comicPresentation";
import { getDlsiteProductPage } from "./workMetadata";
import "./voice-comic-detail.css";

interface Props {
  work: VoiceComicWork;
  paging: ComicPaging;
  collectionAction: ReactNode;
  onBack: () => void;
  onTag: (tag: string) => void;
  onPlay: (work: VoiceComicWork, version: VoiceComicVersion) => void;
  onLoadDlsiteTags: VoiceComicLibraryViewProps["onLoadDlsiteTags"];
  lastVersionId?: string;
}

export function VoiceComicDetail({ work, paging, collectionAction, onBack, onTag, onPlay, onLoadDlsiteTags, lastVersionId }: Props) {
  const back = useRef<HTMLButtonElement>(null);
  const code = productCode(work);
  const product = getDlsiteProductPage(code, "maniax");
  useOfficialComicTags(product ? code : null, onLoadDlsiteTags, paging.setOfficial);
  const { title, tags, versions } = withComicTags(work, paging.official);
  const labels = new Map(paging.official.get(code ?? "")?.map(tag => [tagKey(tag.original), tag.label]));
  const folder = sharedVersionFolder(versions);
  const duration = formatDuration(work.durationMs);
  useLayoutEffect(() => {
    // iOS keeps one detail scroll view alive between successive works.
    const list = back.current?.closest<HTMLElement>(".detail-stack");
    if (list) list.scrollTop = 0;
    if (!window.dlsitePlayer?.isMobile) back.current?.focus({ preventScroll: true });
  }, [work.id]);

  return <section aria-label="音声漫画详情" className="work-detail comic-work-detail"
    onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.stopPropagation();
        onBack();
      }
    }}>
    <div className="work-detail-toolbar">
      <button ref={back} className="work-detail-back" data-page-back type="button" onClick={onBack}>
        <ArrowLeft size={18} weight="bold" aria-hidden="true" />返回音声漫画
      </button>
      {collectionAction}
    </div>
    <div className="comic-work-content">
      <div className="comic-work-hero">
        <div className="comic-work-art">
          <ComicCover key={work.coverUrl} url={work.coverUrl} title={title} layout="fill" immediate />
          <FavoriteButton work={work} />
        </div>
        <div className="comic-work-info">
          <div className="comic-work-source">
            <span>{code || "自定义作品"}</span>
            {product && <a href={product} rel="noreferrer" target="_blank" aria-label={`在 DLsite 打开 ${code}`}>
              DLsite <ArrowSquareOut size={15} aria-hidden="true" />
            </a>}
          </div>
          <h1 dir="auto">{title}</h1>
          <p>{[work.circle || "社团未收录", duration].filter(Boolean).join(" · ")}</p>
        </div>
      </div>
      {tags.length > 0 && <section aria-label="作品标签" className="comic-work-tags">
        <h2>作品标签</h2>
        <div className="voice-comic-tags">
          {tags.map(tag => {
            const label = labels.get(tagKey(tag)) ?? tag;
            return <button key={tag} type="button" className="voice-comic-tag-chip" aria-label={`按标签筛选 ${label}`}
              onClick={() => onTag(tag)}>{label}</button>;
          })}
        </div>
      </section>}
      <section className="comic-work-editions" aria-label="播放版本">
        <h2>播放版本 <small>{versions.length}</small></h2>
        {paging.detailRemoved ? <p role="status">这部作品已不在当前资料库中。你仍可查看详情，返回后可浏览其他作品。</p>
          : versions.length ? versions.map(version => {
          const file = version.title.slice(folder.length);
          const extension = "." + version.format.toUpperCase();
          const name = file.toUpperCase().endsWith(extension) ? file.slice(0, -extension.length) : file;
          const edition = editionLabels[version.edition];
          const layout = pageLayout(version.title);
          const time = formatDuration(version.durationMs);
          return <button key={version.id} type="button" className="comic-work-version" title={version.title}
            aria-label={["播放" + edition, layout, version.title, time].filter(Boolean).join(" · ")}
            onClick={() => onPlay(work, version)}>
            <span className="comic-work-play"><Play weight="fill" size={17} aria-hidden="true" /></span>
            <span className="comic-work-file">
              <strong dir="auto">{name || file}</strong>
              <span>{[edition, layout, version.format].filter(Boolean).join(" · ")}
                {version.id === lastVersionId && <em>上次播放</em>}
              </span>
            </span>
            {time && <span className="comic-work-time">{time}</span>}
          </button>;
        }) : <p role="status">这部作品尚无可播放版本。</p>}
      </section>
    </div>
  </section>;
}
