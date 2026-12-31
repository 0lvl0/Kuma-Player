import { memo, useCallback, useLayoutEffect, useRef, useState, type Ref } from "react";
import { Crosshair } from "@phosphor-icons/react";
import { SubtitlePreview } from "../components/SubtitlePreview";
import { cueSeekSeconds, subtitleParagraphs } from "../subtitleTimeline";
import type { SubtitleCue, SubtitleFontScale } from "../../shared/types";
import { createLyricScroll } from "./lyricScroll";
import { usePlayerRows } from "./usePlayerRows";

interface LyricsProps {
  cues: SubtitleCue[];
  index: number;
  anchor: number;
  count?: number;
  hideFuture?: boolean;
  preview?: SubtitleCue;
  delayMs?: number;
  scrubbing?: boolean;
  size: SubtitleFontScale;
  onSeek: (seconds: number) => void;
}

const LyricLine = memo(function LyricLine({ cue, current, seek, ref, index, top, count, delayMs }: {
  ref?: Ref<HTMLButtonElement>;
  index: number;
  top?: number;
  count: number;
  delayMs?: number;
  cue: SubtitleCue;
  current: boolean;
  seek: (seconds: number, line: HTMLButtonElement) => void;
}) {
  const [source, translated] = subtitleParagraphs(cue);
  return <button ref={ref} type="button" data-index={index} aria-current={current || undefined}
    style={top === undefined ? undefined : { top }} aria-description={`第 ${index + 1} 句，共 ${count} 句`}
    onClick={event => seek(cueSeekSeconds(cue, delayMs), event.currentTarget)}>
    <span className="mobile-lyric-body">
      {translated
        ? <><span className="mobile-original">{source}</span>{translated}</>
        : source}
    </span>
  </button>;
});

export const MobileLyrics = memo(function MobileLyrics({
  cues, index, anchor, count = cues.length, hideFuture = false, preview, delayMs, size, onSeek, scrubbing = false,
}: LyricsProps) {
  const pane = useRef<HTMLDivElement>(null);
  const scroll = useRef<ReturnType<typeof createLyricScroll> | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const following = useRef(true);
  const wasScrubbing = useRef(false);
  const [padding, setPadding] = useState(200);
  const rows = usePlayerRows(pane, { count, current: anchor, estimate: 54, padding: hideFuture ? 0 : padding });
  const active = useRef<HTMLElement | null>(null);
  const { followTarget } = rows;

  const center = useCallback((animated: boolean, tracking = false) => {
    if (active.current && following.current && !touch.current) {
      followTarget();
      scroll.current?.center(active.current, animated, tracking);
    }
  }, [followTarget]);

  // Switching modes changes the reading position, even on the same cue.
  // Keep the manual-browse timer alive across the virtual list threshold.
  useLayoutEffect(() => {
    following.current = true;
    setBrowsing(false);
    return () => clearTimeout(resumeTimer.current);
  }, [hideFuture]);

  useLayoutEffect(() => {
    const box = pane.current!;
    scroll.current = createLyricScroll(box, hideFuture);
    const resize = () => {
      if (rows.enabled && !hideFuture) setPadding(box.clientHeight / 2);
      center(false);
    };
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(resize) : undefined;
    observer?.observe(box);
    resize();
    return () => {
      observer?.disconnect();
      scroll.current?.stop();
    };
  }, [center, rows.enabled, hideFuture]);

  useLayoutEffect(() => {
    active.current = rows.rowAt(anchor) ?? null;
  }, [anchor, cues, rows.rowAt, rows.currentRow?.index]);
  useLayoutEffect(() => center(false), [size, cues, padding, center]);
  // Keep the previewed cue clear through release. Re-enable its entrance
  // on the next cue change, independently of virtual row measurements.
  const cue = cues[index];
  useLayoutEffect(() => {
    pane.current?.toggleAttribute("data-scrubbed", hideFuture && (scrubbing || wasScrubbing.current));
  }, [cue, hideFuture, scrubbing]);
  // Deliberately moving the timeline takes over from manual lyric browsing.
  useLayoutEffect(() => {
    if (!scrubbing) return;
    clearTimeout(resumeTimer.current);
    following.current = true;
    setBrowsing(false);
  }, [scrubbing]);
  // Measured line breaks above the destination can change during a seek.
  // Retarget the running spring without losing its velocity.
  useLayoutEffect(() => {
    // The release event can supply a final cue between two preview frames.
    const tracking = scrubbing || wasScrubbing.current;
    wasScrubbing.current = scrubbing;
    if (anchor < 0) scroll.current?.stop();
    else center(true, tracking);
  }, [anchor, rows.currentRow?.start, rows.currentRow?.size, center, scrubbing]);

  function resume() {
    clearTimeout(resumeTimer.current);
    following.current = true;
    setBrowsing(false);
    center(true);
  }

  function scheduleResume() {
    clearTimeout(resumeTimer.current);
    if (!touch.current && !following.current) resumeTimer.current = setTimeout(resume, 4000);
  }

  function browse() {
    if (following.current) {
      scroll.current?.stop();
      following.current = false;
      setBrowsing(true);
    }
    scheduleResume();
  }

  function release() {
    touch.current = null;
    if (following.current) center(true);
    else scheduleResume();
  }

  const seek = useCallback((seconds: number, line: HTMLButtonElement) => {
    clearTimeout(resumeTimer.current);
    following.current = true;
    setBrowsing(false);
    onSeek(seconds);
    scroll.current?.center(line, true);
  }, [onSeek]);

  return (
    <div className="mobile-lyrics" data-size={size} data-scrubbing={scrubbing || undefined}>
      <div className="mobile-lyrics-scroll" aria-label="同步字幕" data-hide-future={hideFuture || undefined} ref={pane} {...rows.paneProps}
        onKeyDown={event => {
          if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
          const i = Number((event.target as HTMLElement).dataset.index);
          if (!Number.isInteger(i)) return;
          const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
            : event.key === "ArrowUp" ? i - 1 : event.key === "ArrowDown" ? i + 1 : null;
          if (next === null) return;
          event.preventDefault();
          browse();
          rows.reveal(next, "center", true);
        }}
        onTouchStart={({ touches }) => {
          touch.current = { x: touches[0].clientX, y: touches[0].clientY };
          clearTimeout(resumeTimer.current);
          scroll.current?.stop();
        }}
        onTouchMove={({ touches }) => {
          const start = touch.current;
          if (!start || touches.length !== 1 || !following.current) return;
          const dy = Math.abs(touches[0].clientY - start.y);
          if (dy > 5 && dy > Math.abs(touches[0].clientX - start.x)) browse();
        }}
        onTouchEnd={release} onTouchCancel={release} onWheel={browse}
        onScroll={() => { if (!following.current) scheduleResume(); }}>
        {!count && cues.length > 0 && <span className="mobile-lyric-body">等待第一句…</span>}
        {rows.map((i, top) => <LyricLine key={i} ref={rows.measure} index={i} count={count} top={top}
          delayMs={delayMs} cue={cues[i]} current={index === i} seek={seek} />)}
        {preview && <SubtitlePreview cue={preview} />}
      </div>
      {browsing && anchor >= 0 && <button type="button" className="mobile-resume-lyrics"
        onClick={resume}><Crosshair size={17} />回到当前句</button>}
    </div>
  );
});
