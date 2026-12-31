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

// WebKit can report offsets outside the transcript during an edge bounce.
function readingOffset(box: HTMLElement, top = box.scrollTop) {
  return Math.max(0, Math.min(top, box.scrollHeight - box.clientHeight));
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
  const keyboardHeld = useRef(false);
  const resumeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const gesture = useRef<{ top: number; wheelTimer?: ReturnType<typeof setTimeout> } | null>(null);
  const lastScrollTop = useRef(0);
  const following = useRef(true);
  const wasScrubbing = useRef(false);
  const [padding, setPadding] = useState(200);
  const rows = usePlayerRows(pane, { count, current: anchor, estimate: 54, padding: hideFuture ? 0 : padding });
  const active = useRef<HTMLElement | null>(null);
  const { followTarget } = rows;

  const center = useCallback((animated: boolean, tracking = false) => {
    if (active.current && following.current && !gesture.current) {
      followTarget();
      scroll.current?.center(active.current, animated, tracking);
    }
  }, [followTarget]);

  const releaseCueFocus = useCallback(() => {
    const box = pane.current;
    // This includes the temporary "回到当前句" button, which is about to
    // disappear. Keep focus in the transcript, away from offscreen seek buttons.
    if (document.activeElement instanceof HTMLButtonElement && box?.parentElement?.contains(document.activeElement)) {
      box.focus({ preventScroll: true });
    }
    keyboardHeld.current = false;
  }, []);

  const follow = useCallback(() => {
    releaseCueFocus();
    cancelGesture();
    clearTimeout(resumeTimer.current);
    following.current = true;
    setBrowsing(false);
  }, [releaseCueFocus]);

  // Switching modes changes the reading position, even on the same cue.
  // Keep the manual-browse timer alive across the virtual list threshold.
  useLayoutEffect(() => {
    follow();
    return () => {
      clearTimeout(resumeTimer.current);
      cancelGesture();
    };
  }, [hideFuture, follow]);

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
  // Measuring the newly mounted playback cue can move a far-away keyboard
  // selection by several lines, even when the scroll offset never changed.
  useLayoutEffect(() => {
    if (!keyboardHeld.current || gesture.current) return;
    const box = pane.current;
    const line = document.activeElement;
    // A removed button (e.g. rewinding in spoiler mode) need not fire blur.
    if (!(line instanceof HTMLButtonElement) || !box?.parentElement?.contains(line)) {
      keyboardHeld.current = false;
      scheduleResume();
      return;
    }
    if (!rows.enabled || !box.contains(line)) return;
    const top = line.offsetTop - Math.max(0, (box.clientHeight - line.offsetHeight) / 2);
    const position = readingOffset(box, top);
    if (Math.abs(position - box.scrollTop) > 1) box.scrollTop = position;
  });
  useLayoutEffect(() => center(false), [size, cues, padding, center]);
  // Keep the previewed cue clear through release. Re-enable its entrance
  // on the next cue change, independently of virtual row measurements.
  const cue = cues[index];
  useLayoutEffect(() => {
    pane.current?.toggleAttribute("data-scrubbed", hideFuture && (scrubbing || wasScrubbing.current));
  }, [cue, hideFuture, scrubbing]);
  // Deliberately moving the timeline takes over from manual lyric browsing.
  useLayoutEffect(() => {
    if (scrubbing) follow();
  }, [scrubbing, follow]);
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
    follow();
    center(true);
  }

  function scheduleResume() {
    clearTimeout(resumeTimer.current);
    if (!gesture.current && !keyboardHeld.current && !following.current) resumeTimer.current = setTimeout(resume, 4000);
  }

  function browse() {
    if (following.current) {
      scroll.current?.stop();
      following.current = false;
      setBrowsing(true);
    }
    scheduleResume();
  }

  function cancelGesture() {
    clearTimeout(gesture.current?.wheelTimer);
    gesture.current = null;
  }

  function begin(box: HTMLElement, wheel = false) {
    releaseCueFocus();
    cancelGesture();
    clearTimeout(resumeTimer.current);
    scroll.current?.stop();
    // Passive wheel events can arrive before or after the native offset
    // changes. Compare with the previous scroll event and expire a blocked roll.
    gesture.current = wheel
      ? { top: readingOffset(box, lastScrollTop.current), wheelTimer: setTimeout(() => release(box), 150) }
      : { top: readingOffset(box) };
  }

  // Pause the spring at contact, but only leave follow mode if the browser
  // actually scrolled. A short flick can end before its scroll event arrives.
  function checkMovement(box: HTMLElement) {
    if (following.current && gesture.current && Math.abs(readingOffset(box) - gesture.current.top) >= 1) browse();
  }

  function release(box: HTMLElement) {
    if (!gesture.current) return;
    checkMovement(box);
    cancelGesture();
    if (following.current) center(true);
    else scheduleResume();
  }

  const seek = useCallback((seconds: number, line: HTMLButtonElement) => {
    follow();
    onSeek(seconds);
    scroll.current?.center(line, true);
  }, [follow, onSeek]);

  return (
    <div className="mobile-lyrics" data-size={size} data-scrubbing={scrubbing || undefined}
      onFocusCapture={event => {
        if (!event.target.matches("button:focus-visible")) return;
        keyboardHeld.current = true;
        browse();
      }}
      onBlurCapture={() => {
        if (!keyboardHeld.current) return;
        keyboardHeld.current = false;
        scheduleResume();
      }}>
      <div className="mobile-lyrics-scroll" role="region" tabIndex={-1} aria-label="同步字幕"
        data-hide-future={hideFuture || undefined} ref={pane} {...rows.paneProps}
        onKeyDown={event => {
          if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
          if (event.key === "PageUp" || event.key === "PageDown") {
            releaseCueFocus();
            browse();
            return;
          }
          const i = Number((event.target as HTMLElement).dataset.index);
          if (!Number.isInteger(i)) return;
          const next = event.key === "Home" ? 0 : event.key === "End" ? count - 1
            : event.key === "ArrowUp" ? i - 1 : event.key === "ArrowDown" ? i + 1 : null;
          if (next === null) return;
          event.preventDefault();
          if (next < 0 || next >= count || (next === i && count === 1)) return;
          browse();
          rows.reveal(next, "center", true);
        }}
        onTouchStart={event => begin(event.currentTarget)}
        onTouchEnd={event => release(event.currentTarget)}
        onTouchCancel={event => release(event.currentTarget)}
        onWheel={({ currentTarget, deltaY, ctrlKey }) => {
          if (gesture.current || (!following.current && !keyboardHeld.current) || !deltaY || ctrlKey) return;
          begin(currentTarget, true);
        }}
        onScroll={event => {
          lastScrollTop.current = event.currentTarget.scrollTop;
          if (gesture.current?.wheelTimer !== undefined) release(event.currentTarget);
          else if (following.current) checkMovement(event.currentTarget);
          else scheduleResume();
        }}>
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
