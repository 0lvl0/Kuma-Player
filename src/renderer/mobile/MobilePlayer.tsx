import { CaretRight, ImageBroken, MusicNotes, SlidersHorizontal, X } from "@phosphor-icons/react";
import { memo, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { ModalDialog } from "../components/ModalDialog";
import { SleepTimerButton } from "../components/SleepTimerButton";
import { PlayerCover } from "../components/CardArtwork";
import { ArtworkPreview } from "../components/ArtworkPreview";
import { PlayingTitle } from "../components/OverflowTitle";
import type { NowPlayingViewProps } from "../components/NowPlayingView";
import { useCompactMobileLayout } from "../hooks/useCompactMobileLayout";
import { SleepTimerContext } from "../hooks/useSleepTimer";
import { transcriptPosition } from "../subtitleTimeline";
import { useComicCoverImage } from "../hooks/useComicCoverImage";
import { useWorkGallery } from "../hooks/useWorkGallery";
import { useImageZoom } from "../hooks/useImageZoom";
import { dragVelocity, releaseProgress, releaseSlope } from "../hooks/gestureMotion";
import { MobileVideo } from "./MobileVideo";
import fallbackArt from "../../../build/icon-source.png";
import "./player.css";
import { MobileHalo } from "./MobileHalo";
import { MobileLyrics } from "./MobileLyrics";
import { MobileCollapseButton, MobileQueueSheet, MobileTransport, PlayerSheet, usePlayerSheet } from "./MobileTransport";
import { trackLabel } from "./trackLabel";
import { useAudioTime } from "./audioClock";
import { usePlayerPull, type ReelPan } from "./usePlayerPull";
import { usePlayerTransition } from "./usePlayerTransition";

const fallbackImages = [{ url: fallbackArt, cover: true }];

export interface MobilePlayerProps extends NowPlayingViewProps {
  subtitleVisible: boolean;
  onToggleSubtitle: () => void;
  orientationButton?: React.ReactNode;
}

export function MobileNowPlaying(props: NowPlayingViewProps) {
  const compact = useCompactMobileLayout();
  const video = props.mediaType === "video";
  const [captions, setCaptions] = useState<boolean | null>(null);
  const subtitleVisible = captions ?? (video || !compact);
  const onToggleSubtitle = useCallback(() => setCaptions(!subtitleVisible), [subtitleVisible]);
  const player = { ...props, subtitleVisible, onToggleSubtitle };
  return video ? <MobileVideo {...player} /> : <MobilePlayer {...player} compact={compact} />;
}

// Subscribe only while the lyrics pane is mounted. Time passing must not
// redraw the carousel, its blur layers, the queue or the action sheets.
function TimedLyrics({ player, scrubbing }: { player: MobilePlayerProps; scrubbing: boolean }) {
  const seconds = useAudioTime(player.nativeClock, player.currentTimeSeconds);
  const { delayMs, hideFuture } = player.subtitleTiming ?? {};
  const { active, anchor, count, preview } = transcriptPosition(player.cues, seconds, delayMs, hideFuture);
  return <MobileLyrics cues={player.cues} index={active} anchor={anchor} count={count} delayMs={delayMs}
    hideFuture={hideFuture} preview={preview}
    size={player.subtitleFontScale} onSeek={player.onSeekTo} scrubbing={scrubbing} />;
}

// The shared loader bounds retries, checks decode completion and resumes
// on reconnect. A fixed slide holds its place between network attempts.
function SlideArt({ url, alt, current, copy, measured }: {
  url: string;
  alt: string;
  current: boolean;
  copy: boolean;
  measured: (url: string, ratio: number) => void;
}) {
  const priority = current && !copy;
  const { image, ready, failed, decode, fail, shouldRequest, attempt, slot } =
    useComicCoverImage(url, true, { style: { alt, slide: copy ? "wrap" : "main", current } });
  const reportSize = useEffectEvent((node: HTMLImageElement) => measured(url, node.naturalWidth / node.naturalHeight));
  useLayoutEffect(() => {
    const node = image.current;
    if (!node || !ready) return;
    const measure = () => reportSize(node);
    measure();
    node.addEventListener("load", measure);
    return () => node.removeEventListener("load", measure);
  }, [image, ready, url, attempt]);
  return <>
    {priority && !failed && <ArtworkPreview url={url} ready={ready} />}
    {!ready && <span className="mobile-art-placeholder" role={failed ? "status" : undefined} aria-hidden={!failed}>
      {failed ? <><ImageBroken size={34} weight="light" />图片暂时无法载入</>
        : <MusicNotes size={36} weight="duotone" />}
    </span>}
    {slot ? <span ref={slot} style={{ display: "contents" }} /> : shouldRequest && <img key={attempt} ref={image} src={url} decoding="async" fetchPriority={priority ? "high" : "low"}
      alt={alt} draggable={false} data-ready={ready || undefined} onError={event => fail(event.currentTarget)}
      onLoad={({ currentTarget }) => void decode(currentTarget)} />}
  </>;
}

const CoverReel = memo(function CoverReel({ images, index, select, activate, label, close, pan }: {
  pan: RefObject<ReelPan | null>;
  activate?: () => void;
  label?: string;
  close?: () => void;
  images: ReturnType<typeof useWorkGallery>["images"];
  index: number;
  select: (index: number) => void;
}) {
  const reel = useRef<HTMLDivElement>(null);
  const fullscreen = !!close;
  const stopPaging = useRef<(() => void) | null>(null);
  useImageZoom(reel, fullscreen ? images[index].url : undefined, ".mobile-slide[data-current=true] img",
    () => stopPaging.current?.(), close);
  const selected = useRef(index);
  const move = useRef<((image: number) => void) | null>(null);
  selected.current = index;
  const count = images.length;
  // Keep a neighbour beyond each wrap so another pan can start mid-snap.
  const first = count > 1 ? 2 : 0;
  const length = count + 2 * first;
  const windowed = length > 15;
  const imageAt = useCallback((page: number) => (page + count - first) % count, [count, first]);
  const pages = useMemo(() => {
    if (!windowed) return Array.from({ length }, (_, page) => page);
    // Keep both ends of a wrap mounted, including when the next flick
    // interrupts an unfinished snap. Only the immediate neighbours decode.
    const result = [0, 1, 2, 3];
    for (let page = Math.max(4, first + index - 3); page <= Math.min(length - 5, first + index + 3); page++) {
      result.push(page);
    }
    return [...result, length - 4, length - 3, length - 2, length - 1];
  }, [windowed, length, first, index]);
  const [ratios, setRatios] = useState<Record<string, number>>({});
  const measured = useCallback((url: string, ratio: number) => {
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    setRatios(previous => {
      if (previous[url] === ratio) return previous;
      // Avoid copying an ever larger map on every swipe through an album.
      const next = { [url]: ratio };
      for (const page of pages) {
        const key = images[imageAt(page)].url;
        if (key !== url && previous[key]) next[key] = previous[key];
      }
      return next;
    });
  }, [pages, images, imageAt]);

  useLayoutEffect(() => {
    const strip = reel.current;
    if (!strip || count < 2) return;
    // Measure the pitch across the entire strip, including the gutters.
    // A rounded clientWidth drifts by several pixels on long galleries.
    const pitch = () => (strip.scrollWidth - strip.clientWidth) / (length - 1);
    const pageLeft = (page: number) => windowed ? Math.round(page * pitch()) : (strip.children[page] as HTMLElement).offsetLeft;
    const position = () => strip.scrollLeft / pitch();
    const nearestPage = () => Math.max(0, Math.min(length - 1, Math.round(position())));
    let drag: { page: number; left: number; velocity: ReturnType<typeof dragVelocity> } | null = null;
    let destination: number | null = null;
    let frame = 0;
    let alignedWidth = 0;
    let alignedExtent = 0;
    const reset = () => {
      window.cancelAnimationFrame(frame);
      drag = null;
      destination = null;
      delete strip.dataset.panning;
    };
    const align = () => {
      if (strip.clientWidth === alignedWidth && strip.scrollWidth === alignedExtent) return;
      alignedWidth = strip.clientWidth;
      alignedExtent = strip.scrollWidth;
      reset();
      if (alignedWidth) strip.scrollTo({ left: pageLeft(first + selected.current), behavior: "instant" });
    };
    align();
    const resize = typeof ResizeObserver !== "undefined" && new ResizeObserver(align);
    if (resize) resize.observe(strip);

    let idle: number | undefined;
    const finish = (page: number) => {
      const image = imageAt(page);
      strip.scrollTo({ left: pageLeft(first + image), behavior: "instant" });
      select(image);
      reset();
    };
    stopPaging.current = () => {
      window.clearTimeout(idle);
      finish(first + selected.current);
    };
    const turnTo = (page: number, velocity?: number) => {
      window.clearTimeout(idle);
      window.cancelAnimationFrame(frame);
      drag = null;
      destination = page;
      strip.dataset.panning = "true";
      const from = strip.scrollLeft;
      const distance = pageLeft(page) - from;
      if (Math.abs(distance) <= 1 || getComputedStyle(strip).scrollBehavior !== "smooth") return finish(page);
      const duration = 120 + 150 * Math.min(1, Math.abs(distance) / alignedWidth);
      const slope = releaseSlope(distance, duration, velocity);
      const start = performance.now();
      const step = (now: number) => {
        const t = Math.max(0, (now - start) / duration);
        if (t >= 1) return finish(page);
        strip.scrollTo({ left: from + distance * releaseProgress(t, slope), behavior: "instant" });
        frame = requestAnimationFrame(step);
      };
      frame = requestAnimationFrame(step);
    };
    move.current = next => {
      const current = position();
      const page = first + next;
      turnTo([page - count, page + count].reduce((closest, candidate) =>
        candidate >= 0 && candidate < length && Math.abs(candidate - current) < Math.abs(closest - current)
          ? candidate : closest, page));
    };
    // Native wheel and trackpad scrolling can stop short of a snap point.
    const settle = () => {
      window.clearTimeout(idle);
      if (drag || destination !== null || !alignedWidth || strip.clientWidth !== alignedWidth) return;
      const page = nearestPage();
      if (Math.abs(strip.scrollLeft - pageLeft(page)) > 1) turnTo(page);
      else if (page !== first + imageAt(page)) finish(page);
    };
    const checkPosition = () => {
      window.clearTimeout(idle);
      if (!drag && destination === null) idle = window.setTimeout(settle, 110);
    };
    pan.current = {
      turning: () => destination !== null,
      begin(time) {
        if (!alignedWidth || strip.clientWidth !== alignedWidth) return;
        window.clearTimeout(idle);
        // Keep the interrupted frame under the finger but count the next swipe
        // from the previous destination, including across either wrap point.
        window.cancelAnimationFrame(frame);
        const from = destination ?? nearestPage();
        const page = first + imageAt(from);
        const left = strip.scrollLeft + pageLeft(page) - pageLeft(from);
        drag = { page, left, velocity: dragVelocity(time) };
        strip.dataset.panning = "true";
      },
      move(dx, time) {
        if (!drag) return;
        const distance = Math.max(-alignedWidth, Math.min(alignedWidth, dx));
        drag.velocity.sample(distance, time);
        strip.scrollTo({ left: drag.left + distance, behavior: "instant" });
      },
      end(dx, elapsed, cancelled, time) {
        if (!drag) return;
        const distance = Math.abs(dx);
        const flick = distance >= 32 && distance > elapsed * .45;
        const turn = !cancelled && (flick || distance > alignedWidth * .3);
        turnTo(drag.page + (turn ? Math.sign(dx) : 0), cancelled ? 0 : drag.velocity.at(time));
      },
    };
    const listeners = new AbortController();
    const options = { passive: true, signal: listeners.signal };
    strip.addEventListener("scroll", () => {
      // A resize can dispatch scroll before ResizeObserver realigns the selected page.
      if (!alignedWidth || alignedWidth !== strip.clientWidth) return;
      select(imageAt(nearestPage()));
      checkPosition();
    }, options);
    strip.addEventListener("scrollend", settle, options);
    return () => {
      window.clearTimeout(idle);
      listeners.abort();
      pan.current = null;
      stopPaging.current = null;
      move.current = null;
      reset();
      if (resize) resize.disconnect();
    };
  }, [count, first, length, windowed, imageAt, pan, select]);

  return (
    <div className="mobile-artwork" style={{ "--art-ratio": ratios[images[index].url] } as CSSProperties}>
      <div className="mobile-reel" ref={reel} data-paged={count > 1 || undefined}
        data-windowed={windowed || undefined} style={windowed ? { "--pages": length } as CSSProperties : undefined}
        aria-label={label ?? "作品图片浏览器"}
        aria-description={fullscreen ? "左右滑动翻页，上下滑动或轻点退出。双击切换原图大小和适应屏幕，双指捏合缩放，放大后拖动查看" : undefined}
        role={activate ? "button" : undefined} tabIndex={activate ? 0 : undefined}
        onClick={activate}
        onKeyDown={event => {
          if (!activate || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          activate();
        }}>
        {pages.map(page => {
          const i = imageAt(page);
          const { url } = images[i];
          const copy = page !== first + i;
          const distance = Math.abs(i - index);
          return <div key={copy ? `copy:${page}:${url}` : url} className="mobile-slide"
              style={{ "--ratio": ratios[url], "--page": windowed ? page : undefined } as CSSProperties}
              aria-hidden={copy || undefined} data-current={!copy && i === index}>
            {Math.min(distance, count - distance) <= 1 && <SlideArt url={url} measured={measured} copy={copy} current={i === index}
              alt={copy ? "" : i === 0 ? "作品封面" : "作品图片 " + (i + 1)} />}
          </div>;
        })}
      </div>
      {fullscreen && count > 1 && <output aria-label="图片位置">{index + 1} / {count}</output>}
      {!fullscreen && images.length > 1 && <div className="mobile-pages" role="group" aria-label="图片位置">
        {images.length > 8 ? <span>{index + 1} / {images.length}</span> : images.map(({ url }, i) => (
          <button key={url} type="button" aria-label={'查看第 ' + (i + 1) + ' 张图片'}
            aria-current={i === index ? "true" : undefined} onClick={() => move.current?.(i)} />
        ))}
      </div>}
    </div>
  );
});

function QueuePreview({ player, open }: { player: MobilePlayerProps; open: () => void }) {
  const { queue, queueIndex, queueActions } = player;
  const pauseAtTrackEnd = useContext(SleepTimerContext)?.timer?.track;
  const mode = queueActions?.repeatMode;
  const next = queue[queueIndex + 1] ?? (mode === "all" ? queue[0] : undefined);
  const hint = pauseAtTrackEnd ? "本轨结束后暂停" : mode === "one" ? "正在单曲循环"
    : next ? "接下来 · " + trackLabel(next.relativePath) : "已到队尾";
  const line = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    // Restart the CSS entrance without replacing the node or forcing layout.
    line.current?.toggleAttribute("data-replay");
  }, [hint]);
  return <button className="mobile-queue-preview" type="button" aria-controls="mobile-player-queue" onClick={open}>
    <span>当前队列 {queueIndex + 1} / {queue.length} <CaretRight size={13} aria-hidden="true" /></span>
    <span ref={line}>{hint}</span>
  </button>;
}

function MobilePlayer(player: MobilePlayerProps & { compact: boolean }) {
  const { work, cues, trackName, onBack, compact } = player;
  const panels = usePlayerSheet();
  const [scrubbing, setScrubbing] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const viewArt = useCallback(() => setFullscreen(true), []);
  const closeArt = useCallback(() => setFullscreen(false), []);
  const queueButton = useRef<HTMLButtonElement>(null);
  const showCaptions = player.subtitleVisible && cues.length > 0;
  const missing = player.mediaType === "audio" && !cues.length && !player.subtitlePending;
  const coverOnly = !player.subtitleVisible && !missing;
  const { stage, moving, toggling, expanded, beginToggle, queueOpen, queueMounted, manualQueue, swapping, changeQueue } =
    usePlayerTransition(showCaptions, !compact, coverOnly, missing && player.queue.length > 0);
  const mounted = showCaptions || (toggling && !queueMounted);
  const closeQueue = useCallback(() => {
    changeQueue(false);
    queueButton.current?.focus({ preventScroll: true });
  }, [changeQueue]);
  const { onToggleSubtitle } = player;
  const toggleReader = useCallback(() => {
    beginToggle();
    onToggleSubtitle();
  }, [beginToggle, onToggleSubtitle]);
  function toggleCaptions() {
    if (queueOpen) {
      changeQueue(false, true);
      if (!player.subtitleVisible) player.onToggleSubtitle();
    } else {
      toggleReader();
    }
  }
  const [index, setIndex] = useState(0);
  const gallery = useWorkGallery(work);
  const images = gallery.images.length ? gallery.images : fallbackImages;
  const currentIndex = Math.min(index, images.length - 1);
  const art = images[currentIndex].url;
  const viewImages = art !== fallbackArt ? viewArt : undefined;
  const coverAction = compact && cues.length ? (!expanded ? toggleReader : undefined) : viewImages;
  const track = trackLabel(trackName);
  const title = work.title || work.externalId || track;

  const pan = useRef<ReelPan | null>(null);
  const section = usePlayerPull({
    onBack, onPlayerPull: player.onPlayerPull, reel: pan,
    enabled: !fullscreen && !panels.sheet && !moving && !toggling,
  });
  const back = useEffectEvent(() => queueOpen ? closeQueue() : onBack());
  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.defaultPrevented || event.key !== "Escape" || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      back();
    }
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  }, []);

  const heading = <button className="mobile-track-text" type="button" {...panels.trigger("info")}>
    <strong dir="auto">{track || work.creator || title}</strong>
  </button>;

  return <section ref={section} className="mobile-player" data-tablet={!compact || undefined} data-reading={expanded}
      data-cover-only={!compact && coverOnly && !toggling && !queueMounted || undefined}
      data-cc-motion={toggling || undefined} aria-label="正在播放详情">
    <MobileHalo src={art} />
    <header className="mobile-player-head">
      <MobileCollapseButton onBack={onBack} />
      <PlayingTitle text={title} locate={player.onLocate} />
      <SleepTimerButton />
      <button aria-label="播放设置" type="button" {...panels.trigger("options")}>
        <SlidersHorizontal size={26} />
      </button>
    </header>
    {toggling && !compact && <div className="mobile-track mobile-cover-title" inert>{heading}</div>}
    <div className="mobile-player-stage" ref={stage} data-switching={moving || (compact && toggling && expanded) || undefined}>
      {/* Reserve the live cover's grid cell without loading a second copy of the photo. */}
      {fullscreen && <div className="mobile-artwork" aria-hidden="true">
        <div className="mobile-art-return" data-paged={images.length > 1 || undefined} />
      </div>}
      {fullscreen ? <ModalDialog className="mobile-art-viewer" titleId="art-viewer-title" onClose={closeArt}>
        <div className="image-shade" aria-hidden="true" />
        <span hidden id="art-viewer-title">图片查看</span>
        <button type="button" aria-label="关闭图片查看" onClick={closeArt}><X size={22} /></button>
        <CoverReel pan={pan} images={images} index={currentIndex} select={setIndex} close={closeArt} />
      </ModalDialog> : <CoverReel pan={pan} images={images} index={currentIndex} select={setIndex} activate={coverAction}
        label={coverAction ? coverAction === toggleReader ? "展开同步字幕" : "全屏查看图片" : undefined} />}
      <div className="mobile-track">{heading}</div>
      {(compact || !coverOnly) && !cues.length && player.mediaType === "audio" && (
        <div className="mobile-preview" inert={expanded} aria-hidden={expanded}>
          <div role="status">{player.subtitlePending ? "正在读取字幕…" : "暂未识别到字幕"}</div>
          {missing && (player.queue.length > 1 || player.queueActions?.restore) &&
            <QueuePreview player={player} open={() => changeQueue(true)} />}
        </div>
      )}
      {expanded && <div className="mobile-reading" inert={!queueOpen && !showCaptions}
        onClick={event => {
          if (compact && !queueOpen && showCaptions && !(event.target as Element).closest("button, .subtitle-preview")) toggleCaptions();
        }}>
        {compact && <div className="mobile-track">
          <button className="mobile-small-cover" type="button" aria-label={queueOpen ? "返回播放视图" : "返回封面"}
              onClick={queueOpen ? closeQueue : toggleCaptions}>
            <PlayerCover key={art} url={art} fallback={fallbackArt} />
          </button>
          {heading}
        </div>}
        <div className="mobile-reading-content">
          {mounted && (!queueMounted || swapping) && <div className="mobile-reading-lyrics" inert={queueOpen} aria-hidden={queueOpen}>
            <TimedLyrics player={player} scrubbing={scrubbing} />
          </div>}
          {queueMounted && <div className="mobile-reading-queue" inert={!queueOpen} aria-hidden={!queueOpen}>
            <MobileQueueSheet inline player={player} close={closeQueue} keepOpenOnPlay={!manualQueue} />
          </div>}
        </div>
      </div>}
    </div>
    <MobileTransport player={player} panels={panels} onToggleSubtitle={toggleCaptions} onScrubbingChange={setScrubbing}
      inlineQueue={{ open: queueOpen, button: queueButton, toggle: () => queueOpen ? closeQueue() : changeQueue(true) }} />
    <PlayerSheet panels={panels} player={player} viewImages={viewImages} />
  </section>;
}
