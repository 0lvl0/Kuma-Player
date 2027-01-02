import {
  ArrowClockwise, ArrowCounterClockwise, CaretDown, Check, ClosedCaptioning,
  Crosshair, DotsSixVertical, FileText, Images, Pause, Play, Playlist, RepeatIcon, RepeatOnceIcon, Shuffle,
  SkipBack, SkipForward, SlidersHorizontal, Stop, Waveform, X,
} from "@phosphor-icons/react";
import { memo, useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type RefObject } from "react";
import { ModalDialog } from "../components/ModalDialog";
import { SubtitleTimingControls } from "../components/SubtitleTimingControls";
import { SubtitleStatus } from "../components/SubtitleStatus";
import type { MobilePlayerProps } from "./MobilePlayer";
import type { QueueActions } from "../hooks/usePlaybackSession";
import { formatTime, formatTrackDuration } from "../components/PlaybackControls";
import { defaultPlaybackSeekSeconds } from "../playbackPreferences";
import { isVoiceComicWork } from "../voiceComicAppCatalog";
import { useScrubGesture } from "../hooks/usePlaybackScrub";
import { queueRowKey } from "../queueRowKey";
import { trackLabel } from "./trackLabel";
import { usePlayerRows } from "./usePlayerRows";
import { useAudioTime } from "./audioClock";
import { useBufferedRanges } from "../hooks/useBufferedRanges";
import { createScrubPosition } from "./scrubPosition";

const labels = { options: "播放设置", queue: "播放队列", info: "正在播放" };
type Sheet = keyof typeof labels;

// The actions and their accessibility state change with every track. Keep
// the static icon subtrees independent of those updates.
const icons = {
  collapse: <CaretDown aria-hidden="true" size={26} />,
  backward: <ArrowCounterClockwise size={35} weight="regular" />,
  forward: <ArrowClockwise size={35} weight="regular" />,
  previous: <SkipBack size={27} weight="fill" />,
  next: <SkipForward size={27} weight="fill" />,
  play: <Play size={31} weight="fill" />,
  pause: <Pause size={31} weight="fill" />,
  stop: <Stop size={24} weight="fill" aria-hidden="true" />,
  shuffle: <Shuffle size={24} weight="bold" />,
  queue: <Playlist size={26} />,
};

export function usePlayerSheet() {
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const close = useCallback(() => setSheet(null), []);
  function trigger(name: Sheet) {
    return {
      "aria-haspopup": "dialog" as const,
      "aria-expanded": sheet === name,
      onClick: () => setSheet(name),
    };
  }
  return { sheet, trigger, close };
}

function Segments<T extends string>({ title, value, items, onChange }: {
  title: string;
  value: T;
  items: [T, string][];
  onChange: (value: T) => void;
}) {
  return <div className="mobile-option-group">
    <h3>{title}</h3>
    <div className="mobile-segments" role="group" aria-label={title}>
      {items.map(([id, label]) => <button type="button" key={id} aria-pressed={value === id}
        onClick={() => onChange(id)}>{label}</button>)}
    </div>
  </div>;
}

function RepeatButton({ actions, withLabel }: { actions: QueueActions; withLabel?: boolean }) {
  const mode = actions.repeatMode ?? "off";
  const label = { off: "循环已关闭", all: "列表循环", one: "单曲循环" }[mode];
  const next = { off: "开启列表循环", all: "切换为单曲循环", one: "关闭循环" }[mode];
  const Icon = mode === "one" ? RepeatOnceIcon : RepeatIcon;
  return <button type="button" aria-label={label + "，点击" + next} aria-pressed={mode !== "off"}
    onClick={actions.cycleRepeat} disabled={!actions.cycleRepeat}>
    <Icon size={withLabel ? 18 : 25} weight={mode === "off" ? "regular" : "bold"} />
    {withLabel && label}
  </button>;
}

function SheetFrame({ name, action, inline, close, children }: {
  name: Sheet;
  action?: ReactNode;
  inline?: boolean;
  close: () => void;
  children: ReactNode;
}) {
  const titleId = inline ? "mobile-queue-title" : "mobile-panel-title";
  const content = <>
    <header className="mobile-sheet-title">
      <h2 id={titleId}>{labels[name]}</h2>
      {action}
      <button type="button" onClick={close} aria-label={inline ? "收起播放队列" : "关闭"}><X size={21} /></button>
    </header>
    {children}
  </>;
  if (inline) return <section id="mobile-player-queue" className="mobile-player-sheet mobile-inline-queue"
    aria-labelledby={titleId}>{content}</section>;
  return <ModalDialog className="mobile-player-sheet" onClose={close} titleId={titleId}>
    {content}
  </ModalDialog>;
}

type QueueRows = Pick<MobilePlayerProps, "queue" | "queueIndex" | "queueActions">
  & Partial<Pick<MobilePlayerProps, "onPlayQueueItem" | "durationSeconds">>;
type QueuePlayer = QueueRows & Pick<MobilePlayerProps, "playing" | "buffering" | "reconnecting" | "retryMedia" | "playbackPhase">
  & Partial<Pick<MobilePlayerProps, "mediaUrl">>;

function queueStatus(player: QueuePlayer) {
  if (player.retryMedia) return "连接失败，点播放重试";
  if (player.reconnecting) return "正在重新连接";
  if (player.playbackPhase === "error") return "播放失败";
  if (player.playbackPhase === "ended") return "已结束";
  if (player.buffering || player.playbackPhase === "loading" || player.playbackPhase === "waiting") return "正在缓冲";
  if (player.mediaUrl === null) return "正在连接";
  return player.playing ? "正在播放" : "已暂停";
}

export function MobileQueueSheet({ player, close, inline, keepOpenOnPlay }: {
  player: QueuePlayer;
  close: () => void;
  inline?: boolean;
  keepOpenOnPlay?: boolean;
}) {
  const { queue, queueIndex, queueActions, durationSeconds, onPlayQueueItem } = player;
  return <QueueContents status={queueStatus(player)}
    {...{ queue, queueIndex, queueActions, durationSeconds, onPlayQueueItem, close, inline, keepOpenOnPlay }} />;
}

// Measuring newly visible rows moves the absolute <li> wrappers frequently.
// Leave formatting, icons and accessibility labels alone for unchanged tracks.
const QueueTrack = memo(function QueueTrack({ item, workLabel, index, status, inline, durationSeconds, select, navigate }: {
  item: QueuePlayer["queue"][number];
  workLabel?: string;
  index: number;
  status?: string;
  inline?: boolean;
  durationSeconds?: number;
  select: (index: number) => void;
  navigate: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void;
}) {
  const path = item.relativePath;
  const duration = formatTrackDuration(item.durationMs || undefined, durationSeconds);
  const parts = path.split(/[\\/]/);
  const filename = parts.pop() || "未命名媒体";
  const format = filename.match(/\.([a-z0-9]{2,5})$/i)?.[1].toUpperCase();
  const chapter = parts.at(-1);
  const detail = [status, workLabel, format, inline && item.matchedSubtitle ? "有字幕" : null,
    chapter?.toUpperCase() === format ? null : chapter].filter(Boolean).join(" · ");
  return <button className="mobile-sheet-row" type="button" aria-pressed={!!status}
    data-queue-item={status ? undefined : item.path} data-queue-name={filename}
    aria-label={`播放队列第 ${index + 1} 项：${workLabel ? workLabel + "，" : ""}${filename}`}
    aria-description={status ? status + "，" + path : path}
    onKeyDown={event => navigate(event, index)} onClick={() => select(index)}>
    {status ? <Waveform size={21} /> : <small>{String(index + 1).padStart(2, "0")}</small>}
    <span title={workLabel ? workLabel + "\n" + path : path}><span>{trackLabel(filename, index + 1)}</span>
      {detail && <small data-queue-work={workLabel ? true : undefined}>{detail}</small>}
    </span>
    {duration && <time>{duration}</time>}
  </button>;
});

const dragIcon = <DotsSixVertical size={22} weight="bold" />;
type QueuePress = {
  id: number;
  handle: HTMLButtonElement;
  x: number;
  y: number;
  timer?: number;
};

// A smooth jump can be interrupted by rotation while the target is still at
// the edge of the old viewport. Follow it until it reaches its actual center.
function queueAnchor(box: HTMLElement, locating?: HTMLElement | null): "current" | "end" | number | null {
  const { scrollTop, scrollHeight, clientHeight } = box;
  if (locating !== undefined) {
    if (!locating) return "current";
    const center = locating.offsetTop + (locating.offsetHeight - clientHeight) / 2;
    const target = Math.max(0, Math.min(scrollHeight - clientHeight, center));
    if (Math.abs(scrollTop - target) > 2) return "current";
  }
  if (scrollTop <= 0) return null;
  if (scrollHeight - clientHeight - scrollTop <= 2) return "end";
  // Resolve the visible row before a new width changes line wrapping. Only
  // search mounted rows, including in virtual lists with gaps in their indices.
  const center = scrollTop + clientHeight / 2;
  let low = 0, high = box.children.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const row = box.children[mid] as HTMLElement;
    if (row.offsetTop > center) high = mid;
    else if (row.offsetTop + row.offsetHeight <= center) low = mid + 1;
    else return Number(row.dataset.index);
  }
  return null;
}

// Do not rebuild the queue when the media clock advances.
const QueueContents = memo(function QueueContents({ queue, queueIndex, queueActions: actions, durationSeconds, status,
  onPlayQueueItem, close, inline, keepOpenOnPlay }: QueueRows & { status: string; close: () => void; inline?: boolean; keepOpenOnPlay?: boolean }) {
  const { shuffle, restore, workFor } = actions ?? {};
  const list = useRef<HTMLOListElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [drag, setDrag] = useState<{ from: number; to: number } | null>(null);
  const suppressClick = useRef(false);
  const press = useRef<QueuePress | null>(null);
  const autoScroll = useRef<number | undefined>(undefined);
  const drop = useRef<number | null>(null);
  const pendingScroll = useRef<number | "active" | null>("active");
  const pendingFocus = useRef(false);
  const rotation = useRef<ReturnType<typeof queueAnchor>>(null);
  const endOffset = useRef<number | null>(null);
  const getItemKey = useCallback((i: number) => queueRowKey(queue[i]), [queue]);
  const rows = usePlayerRows(list, {
    count: queue.length, current: queueIndex, dragging: drag?.from, estimate: 66, padding: 2,
    getItemKey,
  });
  const { reveal, rowAt } = rows;

  // Follow explicit changes without jumping back to the current track during a manual sort.
  useLayoutEffect(() => {
    const target = pendingScroll.current;
    if (target === null) return;
    pendingScroll.current = null;
    if (target === "active") rows.reveal(queueIndex, "center");
    else rows.reveal(target, "auto", pendingFocus.current);
    pendingFocus.current = false;
  }, [queue, queueIndex, editing]);

  // Rotation changes the viewport and wraps titles. Preserve the row the
  // listener was looking at, including when browsing far from the active one.
  useLayoutEffect(() => {
    const box = list.current;
    if (!inline || !box || typeof ResizeObserver === "undefined") return;
    let height = box.clientHeight;
    let width = box.clientWidth;
    let beforeResize: { top: number; remaining: number } | undefined;
    // Android and WebKit can adjust scrollTop before resize is delivered.
    // Track the position only while the list has its measured dimensions.
    const remember = () => {
      if (height !== box.clientHeight || width !== box.clientWidth) return;
      rotation.current = queueAnchor(box, rotation.current === "current" ? rowAt(queueIndex) : undefined);
    };
    const release = () => { rotation.current = null; endOffset.current = null; };
    const capture = () => {
      beforeResize = height === box.clientHeight && width === box.clientWidth ? undefined
        : { top: box.scrollTop, remaining: box.scrollHeight - box.scrollTop };
    };
    remember();
    const resize = new ResizeObserver(() => {
      const changed = height !== box.clientHeight || width !== box.clientWidth;
      const previous = height;
      height = box.clientHeight;
      width = box.clientWidth;
      const moved = beforeResize && box.scrollTop < beforeResize.top - 2
        && box.scrollHeight - box.scrollTop > beforeResize.remaining + 2;
      beforeResize = undefined;
      if (!changed || !previous || !height || press.current || editing !== null || rotation.current === null) return;
      if (moved && rotation.current !== "current") return remember();
      if (rotation.current === "end") {
        box.scrollTop = box.scrollHeight;
        endOffset.current = box.scrollTop;
        return;
      }
      if (rotation.current === "current") return reveal(queueIndex, "center");
      if (box.scrollTop <= 2 || !box.closest(".mobile-player[data-tablet]")) return;
      reveal(rotation.current, "center");
    });
    resize.observe(box);
    const events = new AbortController();
    const options = { signal: events.signal, passive: true };
    window.addEventListener("resize", capture, { ...options, capture: true });
    box.addEventListener("scroll", remember, options);
    box.addEventListener("pointerdown", release, options);
    box.addEventListener("wheel", release, options);
    box.addEventListener("focusin", remember, options);
    box.addEventListener("pointerup", remember, options);
    return () => { events.abort(); resize.disconnect(); endOffset.current = null; };
  }, [inline, reveal, rowAt, queueIndex, editing]);

  // Wrapped titles can increase the virtual height on a later commit. Only
  // follow the bottom if the user has not moved since the resize.
  useLayoutEffect(() => {
    const box = list.current;
    if (!box || endOffset.current === null || rotation.current !== "end") return;
    if (box.scrollTop !== endOffset.current) endOffset.current = null;
    else if (box.scrollHeight - box.clientHeight - box.scrollTop > 2) {
      box.scrollTop = box.scrollHeight;
      endOffset.current = box.scrollTop;
    }
  });

  function reorder(action: () => void) {
    setEditing(null);
    pendingScroll.current = "active";
    action();
  }

  const move = useCallback((from: number, to: number, focus = false) => {
    if (!actions || from === to || !queue[to]) return;
    pendingScroll.current = to;
    pendingFocus.current = focus;
    actions.move(from, to);
  }, [actions, queue]);

  const select = useCallback((index: number) => {
    onPlayQueueItem?.(index);
    if (!keepOpenOnPlay) close();
  }, [onPlayQueueItem, close, keepOpenOnPlay]);

  const navigate = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? queue.length - 1
      : event.key === "ArrowUp" ? index - 1 : event.key === "ArrowDown" ? index + 1 : null;
    if (next === null) return;
    event.preventDefault();
    // Keyboard navigation supersedes even a still-settling locate jump.
    rotation.current = null;
    endOffset.current = null;
    if (event.altKey) move(index, next, true);
    else reveal(next, event.key === "End" ? "center" : "auto", true);
  }, [move, queue.length, reveal]);

  function locatePlaying() {
    rows.reveal(queueIndex, "center", true, true);
    // If the row was already centered, no scroll event will clear the jump.
    endOffset.current = null;
    if (list.current) rotation.current = queueAnchor(list.current, rowAt(queueIndex));
  }

  function cancelEdgeScroll() {
    if (autoScroll.current !== undefined) cancelAnimationFrame(autoScroll.current);
    autoScroll.current = undefined;
  }
  const stopDrag = useCallback(() => {
    window.clearTimeout(press.current?.timer);
    press.current = null;
    cancelEdgeScroll();
    drop.current = null;
    setDrag(null);
  }, []);

  // A queue change, second finger or app switch invalidates the origin row.
  useLayoutEffect(() => {
    const interrupt = () => { if (press.current) stopDrag(); };
    window.addEventListener("pointerdown", interrupt, true);
    window.addEventListener("blur", interrupt);
    document.addEventListener("visibilitychange", interrupt);
    return () => {
      window.removeEventListener("pointerdown", interrupt, true);
      window.removeEventListener("blur", interrupt);
      document.removeEventListener("visibilitychange", interrupt);
      interrupt();
    };
  }, [queue, stopDrag]);

  // WebKit decides which moves are cancelable at touchstart. Only the handle
  // needs a non-passive listener. A swipe before the hold stays fully native.
  const handleRef = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;
    const touchMove = (event: TouchEvent) => {
      const held = press.current;
      if (held?.handle !== button || held.timer !== undefined) return;
      if (event.cancelable && event.touches.length === 1) event.preventDefault();
      else stopDrag();
    };
    button.addEventListener("touchmove", touchMove, { passive: false });
    return () => {
      button.removeEventListener("touchmove", touchMove);
      if (press.current?.handle === button) stopDrag();
    };
  }, [stopDrag]);

  function dragOver(from: number, y: number) {
    const box = list.current;
    if (!box) return;
    const { top, bottom, left } = box.getBoundingClientRect();
    const target = document.elementFromPoint(left + 12, Math.max(top + 3, Math.min(y, bottom - 3)))?.closest("li");
    const to = target?.parentElement === box ? Number(target.dataset.index) : -1;
    if (drop.current !== to) {
      drop.current = to;
      setDrag({ from, to });
    }
    // A stationary finger at the edge generates no further pointer moves.
    const step = y < top + 20 ? -10 : y > bottom - 20 ? 10 : 0;
    if (step) {
      autoScroll.current = requestAnimationFrame(() => {
        const before = box.scrollTop;
        box.scrollTop += step;
        if (box.scrollTop !== before) dragOver(from, y);
      });
    }
  }

  const position = queue[queueIndex] && <button className="mobile-queue-position" type="button"
    aria-label={`定位当前播放项，第 ${queueIndex + 1} 项，共 ${queue.length} 项`} onClick={locatePlaying}>
    <Crosshair size={16} aria-hidden="true" />{queueIndex + 1} / {queue.length}
  </button>;
  return <SheetFrame name="queue" close={close} inline={inline} action={position}>
    {!queue.length && <p>选择音频或视频后，当前作品的媒体会显示在这里。</p>}
    {actions && queue.length > 0 && <div className="mobile-queue-actions" role="group" aria-label="播放模式">
      <RepeatButton actions={actions} withLabel />
      {shuffle && <button type="button" onClick={() => reorder(shuffle)}>
        <Shuffle size={18} />{restore ? "重新打乱" : "随机播放"}
      </button>}
      {restore && <button type="button" onClick={() => reorder(restore)}>还原</button>}
    </div>}
    <ol ref={list} className="mobile-sheet-body mobile-queue" role="list" {...rows.paneProps}
      style={{ ...rows.paneProps?.style, "--number-width": Math.max(24, String(queue.length).length * 9) + "px" } as CSSProperties}>
      {rows.map((i, top) => {
        const item = queue[i];
        const active = i === queueIndex;
        const key = getItemKey(i);
        const workLabel = workFor?.(item)?.label;
        const expanded = editing === key;
        const last = queue.length - 1;
        const held = drag?.from === i;
        return <li key={key} data-index={i} data-dragging={held && drag.to !== i || undefined}
          ref={rows.measure} style={top === undefined ? undefined : { top }}
          aria-posinset={i + 1} aria-setsize={queue.length}
          data-drop={!held && drag?.to === i ? (drag.from < i ? "after" : "before") : undefined}>
          <QueueTrack item={item} workLabel={workLabel} index={i} durationSeconds={active ? durationSeconds : undefined} inline={inline}
            status={active ? status : undefined} select={select} navigate={navigate} />
          {actions && last > 0 && <button className="mobile-queue-handle" type="button" ref={handleRef}
            aria-label={`调整第 ${i + 1} 项顺序${workLabel ? "，" + workLabel : ""}`} aria-expanded={expanded}
            data-held={held || undefined} title="点按展开排序操作，触屏长按后拖动，鼠标可直接拖动"
            onContextMenu={event => { if (press.current?.handle === event.currentTarget) event.preventDefault(); }}
            onPointerDown={event => {
              if (!event.isPrimary || event.button !== 0) return;
              // Only a completed tap may toggle the menu. Interruptions and a
              // stationary long press can otherwise send a trailing click.
              suppressClick.current = true;
              const start: QueuePress = { id: event.pointerId, handle: event.currentTarget, x: event.clientX, y: event.clientY };
              press.current = start;
              start.handle.setPointerCapture?.(start.id);
              if (event.pointerType === "touch") {
                start.timer = window.setTimeout(() => {
                  start.timer = undefined;
                  setDrag({ from: i, to: i });
                }, 350);
              }
            }}
            onPointerMove={event => {
              const start = press.current;
              if (start?.id !== event.pointerId) return;
              if (start.timer !== undefined) {
                if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > 8) stopDrag();
                return;
              }
              if (drop.current === null && Math.abs(event.clientY - start.y) < 5) return;
              cancelEdgeScroll();
              dragOver(i, event.clientY);
            }}
            onPointerUp={event => {
              const start = press.current;
              if (start?.id !== event.pointerId) return;
              suppressClick.current = drop.current !== null || (event.pointerType === "touch" && start.timer === undefined);
              if (drop.current !== null) move(i, drop.current);
              stopDrag();
            }}
            onPointerCancel={event => { if (press.current?.id === event.pointerId) stopDrag(); }}
            onLostPointerCapture={event => { if (press.current?.id === event.pointerId) stopDrag(); }}
            onClick={event => {
              if (event.detail && suppressClick.current) return;
              pendingScroll.current = i;
              setEditing(expanded ? null : key);
            }}>{dragIcon}</button>}
          {expanded && <div className="mobile-queue-actions" role="group" aria-label="队列排序">
            <button type="button" disabled={!i} onClick={() => move(i, 0)}>置顶</button>
            <button type="button" disabled={!i} onClick={() => move(i, i - 1)}>上移</button>
            <button type="button" disabled={i === last} onClick={() => move(i, i + 1)}>下移</button>
            <button type="button" disabled={i === last} onClick={() => move(i, last)}>排到最后</button>
            {!active && actions?.remove && <button type="button" className="mobile-queue-remove" onClick={() => {
              pendingScroll.current = Math.min(i, last - 1);
              pendingFocus.current = true;
              setEditing(null);
              actions.remove?.(i);
            }}>移出队列</button>}
          </div>}
        </li>;
      })}
    </ol>
  </SheetFrame>;
});

export function MobileCollapseButton({ onBack, className }: { onBack: () => void; className?: string }) {
  return <button type="button" className={className} aria-label="返回" title="收起播放器" onClick={onBack}>
    {icons.collapse}
  </button>;
}

export function MobileCaptionButton({ visible, available, onToggle, className = "", size = 28 }: {
  visible: boolean;
  available: boolean;
  onToggle: () => void;
  className?: string;
  size?: number;
}) {
  const on = available && visible;
  return <button type="button" aria-label="字幕" aria-pressed={on} disabled={!available}
    title={!available ? "当前没有可显示的字幕" : on ? "关闭字幕" : "显示字幕"}
    className={on ? `${className} active` : className} onClick={onToggle}>
    <ClosedCaptioning aria-hidden="true" size={size} weight={on ? "fill" : "regular"} />
  </button>;
}

type PlaybackSettings = Pick<MobilePlayerProps, "work" | "trackName" | "subtitleFontScale" | "onSubtitleFontScaleChange">
  & Partial<Pick<MobilePlayerProps, "availableSubtitles" | "currentSubtitlePath" | "onSelectSubtitle" | "subtitleTiming" | "subtitleSelection" | "mediaType">>;

type SubtitleVisit = {
  workId: string; track: string | null; path: string | null;
  top: number; width: number; height: number;
};

function MobilePlaybackSheet({ player, close, visit }: {
  player: PlaybackSettings;
  close: () => void;
  visit: RefObject<SubtitleVisit | null>;
}) {
  const { availableSubtitles = [], currentSubtitlePath, onSelectSubtitle, subtitleSelection } = player;
  const files = useRef<HTMLDivElement>(null);
  const browsing = useRef(false);
  const path = subtitleSelection?.pendingPath ?? currentSubtitlePath ?? null;
  const { id: workId } = player.work;
  const track = player.trackName;
  useLayoutEffect(() => {
    const list = files.current;
    if (!list || !list.childElementCount || browsing.current) return;
    const saved = visit.current;
    const row = list.querySelector<HTMLElement>('[aria-busy="true"]') ??
      list.querySelector<HTMLElement>('[aria-pressed="true"]');
    // Only move the file list. Keep font size and timing controls within reach.
    if (saved && saved.workId === workId && saved.track === track && saved.path === path &&
        saved.width === list.clientWidth && saved.height === list.clientHeight) {
      list.scrollTop = saved.top;
    } else if (row) {
      const rect = row.getBoundingClientRect();
      const box = list.getBoundingClientRect();
      if (rect.top < box.top || rect.bottom > box.bottom) {
        list.scrollTop += rect.top - box.top - Math.max(0, (box.height - rect.height) / 2);
      }
    }
    // Landscape phones may need both the outer settings pane and the file list.
    const pane = list.closest<HTMLElement>(".mobile-sheet-body");
    if (row && pane && pane.scrollHeight > pane.clientHeight) {
      const target = row.getBoundingClientRect();
      const bounds = list.getBoundingClientRect();
      if (target.top >= bounds.top && target.bottom <= bounds.bottom) {
        pane.scrollTop += Math.max(0, target.bottom - pane.getBoundingClientRect().bottom);
      }
    }
  }, [workId, track, path, availableSubtitles.length, visit]);
  const browse = () => { browsing.current = true; };
  return <SheetFrame name="options" close={close}>
    <div className="mobile-sheet-body mobile-playback-options" onPointerDown={browse} onWheel={browse} onKeyDown={browse}>
      <div className="mobile-subtitle-controls">
        <Segments title="字幕字号" value={player.subtitleFontScale} onChange={player.onSubtitleFontScaleChange}
          items={[["small", "小"], ["medium", "中"], ["large", "大"]]} />
        {currentSubtitlePath && player.subtitleTiming && <SubtitleTimingControls
          timing={player.subtitleTiming} video={player.mediaType === "video"} />}
      </div>
      <div className="mobile-option-group mobile-subtitle-options">
        <h3>字幕文件</h3>
        <SubtitleStatus selection={subtitleSelection} switching={!!currentSubtitlePath} />
        {availableSubtitles.length === 0 && <p>当前作品没有字幕文件</p>}
        <div className="mobile-subtitle-files" ref={files}
          onScroll={({ currentTarget }) => {
            visit.current = { workId, track, path, top: currentTarget.scrollTop,
              width: currentTarget.clientWidth, height: currentTarget.clientHeight };
          }}>
          {availableSubtitles.map(file => <button type="button" key={file.path} className="mobile-sheet-row"
            aria-busy={file.path === subtitleSelection?.pendingPath}
            aria-pressed={file.path === currentSubtitlePath} disabled={!onSelectSubtitle}
            onClick={() => { onSelectSubtitle?.(file); close(); }}>
            <FileText size={21} /><span>{file.relativePath}</span>
            {file.path === subtitleSelection?.pendingPath ? <small>读取中</small>
              : file.path === currentSubtitlePath && <Check size={20} weight="bold" />}
          </button>)}
        </div>
      </div>
    </div>
  </SheetFrame>;
}

export function PlayerSheet({ panels, player, viewImages }: {
  viewImages?: () => void;
  panels: ReturnType<typeof usePlayerSheet>;
  player: MobilePlayerProps & { compact?: boolean };
}) {
  const { sheet: name, close } = panels;
  const subtitleVisit = useRef<SubtitleVisit | null>(null);
  if (!name) {
    const preview = player.mediaType === "audio" && (player.compact || player.subtitleVisible) && !player.cues.length;
    if (player.playbackError || (player.subtitlePending && preview)) return null;
    return <SubtitleStatus selection={player.subtitleSelection} switching={!!player.currentSubtitlePath} floating />;
  }
  if (name === "queue") return <MobileQueueSheet player={player} close={close} />;
  if (name === "options") return <MobilePlaybackSheet player={player} close={close} visit={subtitleVisit} />;
  const { work, trackName } = player;
  return <SheetFrame name={name} close={close}>
    <div className="mobile-sheet-body">
      <strong className="mobile-full-title">{work.title || work.externalId}</strong>
      {work.creator && <p>{work.creator}</p>}
      <p>{trackName}</p>
      {viewImages && <button type="button" className="mobile-sheet-row" onClick={() => { close(); viewImages(); }}>
        <Images aria-hidden="true" size={21} /><span>全屏查看图片</span>
      </button>}
    </div>
  </SheetFrame>;
}

function SkipSeconds({ seconds, disabled, seek }: { seconds: number; disabled: boolean; seek: (seconds: number) => void }) {
  return <button type="button" className="mobile-skip" disabled={disabled}
    aria-label={(seconds > 0 ? "前进" : "后退") + Math.abs(seconds) + "秒"} onClick={() => seek(seconds)}>
    {seconds > 0 ? icons.forward : icons.backward}<span>{Math.abs(seconds)}</span>
  </button>;
}

function MobileScrub({ player, onScrubbingChange }: { player: MobilePlayerProps; onScrubbingChange?: (active: boolean) => void }) {
  const { durationSeconds, onSeekTo, mediaUrl } = player;
  const duration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  const { draft: drag, begin, change, inputRevision } = useScrubGesture(duration, onSeekTo);
  const scrubbing = drag !== null;
  const [rate, setRate] = useState(1);
  const currentTimeSeconds = useAudioTime(scrubbing ? undefined : player.nativeClock, player.currentTimeSeconds);
  const buffered = useBufferedRanges(duration, player.nativeClock);
  const elapsed = Number.isFinite(currentTimeSeconds) ? Math.max(0, currentTimeSeconds) : 0;
  const time = drag ?? (duration ? Math.min(duration, elapsed) : elapsed);
  const label = formatTime(time);

  // The whole row owns the gesture. WebKit's native thumb can otherwise
  // ignore a drag that starts elsewhere on the track, or report a second seek.
  function start(event: PointerEvent<HTMLDivElement>) {
    if (!begin || !mediaUrl) return;
    begin(event, {
      position: createScrubPosition(event.currentTarget, event, duration, time, setRate),
      onScrubbingChange(active) {
        if (!active) setRate(1);
        onScrubbingChange?.(active);
      },
    });
  }

  return <div className="mobile-scrub" onPointerDown={start} data-scrubbing={scrubbing || undefined}
    style={{ "--position": (duration ? time / duration * 100 : 0) + "%" } as CSSProperties}>
    {scrubbing && <span className="mobile-scrub-position" data-scaled={rate !== 1 || undefined} aria-hidden="true">
      {label}{rate < 1 && "." + Math.floor(time * 10 + 1e-6) % 10}
      {rate !== 1 && <span>{rate < 1 ? "精调" : "拖动"} {rate}×</span>}
    </span>}
    <input key={inputRevision} aria-label="播放进度" aria-valuetext={label} aria-description="从当前进度左右拖动，上移加速，下移精调，轻点松手定位"
      type="range" min={0} max={duration} style={buffered}
      step="0.1" disabled={!duration || !mediaUrl} value={time}
      onChange={event => change(event.currentTarget.valueAsNumber)} />
    <time>{label}</time><time>{formatTime(duration)}</time>
  </div>;
}

export function MobileTransport({ player, panels, hidden, inlineQueue, onScrubbingChange, onToggleSubtitle = player.onToggleSubtitle }: {
  player: MobilePlayerProps;
  panels: ReturnType<typeof usePlayerSheet>;
  hidden?: boolean;
  onScrubbingChange?: (active: boolean) => void;
  inlineQueue?: { open: boolean; toggle: () => void; button: RefObject<HTMLButtonElement | null> };
  onToggleSubtitle?: () => void;
}) {
  const { trigger } = panels;
  const { playing, mediaUrl, onTogglePlay, onSeekBy, queueActions,
    canPrevious, canNext, seekBackwardSeconds = defaultPlaybackSeekSeconds,
    seekForwardSeconds = defaultPlaybackSeekSeconds } = player;
  const video = player.mediaType === "video";
  const comic = video && isVoiceComicWork(player.work);
  const stop = player.onStop && <button type="button" aria-label="停止播放" title="停止播放" onClick={player.onStop}>
    {icons.stop}
  </button>;
  const captions = !comic && <MobileCaptionButton visible={player.subtitleVisible && !inlineQueue?.open}
    available={player.cues.length > 0} onToggle={onToggleSubtitle} />;
  return (
    <section className={video ? "mobile-transport now-playing-video-controls" : "mobile-transport"} aria-label="播放控制" inert={hidden}>
      {player.buffering && <span className="mobile-buffer-label" role="status">{player.reconnecting ? "正在重新连接…" : "正在缓冲…"}</span>}
      <MobileScrub key={player.nativeClock ? "native" : mediaUrl} player={player} onScrubbingChange={onScrubbingChange} />
      <div className="mobile-transport-main">
        <SkipSeconds seconds={-seekBackwardSeconds} disabled={!mediaUrl} seek={onSeekBy} />
        <button type="button" aria-label="上一项" disabled={!canPrevious} onClick={player.onPrevious}>
          {icons.previous}
        </button>
        <button className="mobile-play" type="button" aria-busy={player.buffering || (!mediaUrl && !player.retryMedia)} aria-label={playing ? "暂停" : "播放"} disabled={!mediaUrl && !player.retryMedia} onClick={player.retryMedia ?? onTogglePlay}>
          {playing ? icons.pause : icons.play}
        </button>
        <button type="button" aria-label="下一项" disabled={!canNext} onClick={player.onNext}>
          {icons.next}
        </button>
        <SkipSeconds seconds={seekForwardSeconds} disabled={!mediaUrl} seek={onSeekBy} />
      </div>
      <div className="mobile-transport-options">
        <div className="mobile-transport-settings">
          {stop}
          {video && !comic && <button type="button" aria-label={labels.options} {...trigger("options")}>
            <SlidersHorizontal size={26} />
          </button>}
          {captions}
        </div>
        {!video && queueActions && <>
          <button type="button" aria-label="随机播放" aria-pressed={!!queueActions.restore}
            disabled={!queueActions.restore && !queueActions.shuffle} onClick={queueActions.restore ?? queueActions.shuffle}>
            {icons.shuffle}
          </button>
          <RepeatButton actions={queueActions} />
        </>}
        <div className="mobile-transport-actions">
          <button aria-label="播放队列" type="button" ref={inlineQueue?.button}
            {...(inlineQueue ? { "aria-controls": "mobile-player-queue", "aria-expanded": inlineQueue.open, onClick: inlineQueue.toggle }
              : trigger("queue"))}>
            {icons.queue}
          </button>
          {video && player.orientationButton}
          <button type="button" className="mobile-thumb-collapse"
            aria-label={inlineQueue?.open ? "收起队列，返回播放页" : "收起播放器"}
            onClick={inlineQueue?.open ? inlineQueue.toggle : player.onBack}>
            <CaretDown size={26} weight="bold" aria-hidden="true" />
          </button>
        </div>
      </div>
    </section>
  );
}
