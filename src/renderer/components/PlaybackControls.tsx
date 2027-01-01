import {
  ArrowClockwise,
  ArrowCounterClockwise,
  ArrowLineDown,
  ArrowLineUp,
  DotsSixVertical,
  Pause,
  Play,
  RepeatIcon,
  RepeatOnceIcon,
  Shuffle,
  SkipBack,
  SkipForward,
  Stop,
} from "@phosphor-icons/react";
import { memo, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { ContextMenu, menuPoint } from "./ContextMenu";
import { audioExtensions } from "../../shared/mediaTypes";
import type { LibraryMediaItem } from "../../shared/types";
import type { QueueActions } from "../hooks/usePlaybackSession";
import { useScrubGesture, type ScrubTransport } from "../hooks/usePlaybackScrub";
import { useBufferedRanges } from "../hooks/useBufferedRanges";
import { queueRowKey } from "../queueRowKey";

export function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = String(Math.floor(total / 60) % 60);
  const rest = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${minutes.padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
}

// The catalog can round a track to whole seconds. Use the timeline's value
// for the active row only, without changing the indexed duration or seek range.
export function formatTrackDuration(catalogMs?: number | null, measuredSeconds?: number) {
  if (measuredSeconds != null && Number.isFinite(measuredSeconds) && measuredSeconds > 0) {
    return formatTime(measuredSeconds);
  }
  return catalogMs != null && Number.isFinite(catalogMs) && catalogMs >= 0 ? formatTime(catalogMs / 1000) : null;
}

export function rangeFill(fraction: number): CSSProperties {
  return { "--range-fill": `${Math.min(1, Math.max(0, fraction)) * 100}%` } as CSSProperties;
}

interface TimelineProps {
  video?: boolean;
  position: number;
  duration: number;
  onSeek: (seconds: number) => void;
  scrub?: ScrubTransport | null;
}

export function PlaybackTimeline({ video = false, position, duration, onSeek, scrub }: TimelineProps) {
  const [hover, setHover] = useState<number | null>(null);
  const total = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const { draft, begin, change, mediaUrl, inputRevision } = useScrubGesture(total, onSeek, scrub);
  const buffered = useBufferedRanges(total);
  const elapsed = draft ?? (Number.isFinite(position) ? Math.max(0, position) : 0);
  const fraction = total ? Math.min(1, elapsed / total) : 0;
  const preview = draft === null ? hover : fraction;
  const currentLabel = formatTime(elapsed);
  const durationLabel = formatTime(total);

  return (
    <div className={video ? "now-playing-progress" : "player-progress"}>
      <span className="player-time">{currentLabel}</span>
      <div className="playback-scrubber">
        <input
          key={`${inputRevision}:${mediaUrl ?? ""}`}
          aria-label={video ? "播放详情进度" : "播放进度"}
          aria-valuetext={`${currentLabel} / ${durationLabel}`}
          className="playback-range"
          disabled={!total}
          max={total}
          min="0"
          onPointerDown={(event) => {
            setHover(null);
            begin?.(event);
          }}
          onChange={(event) => change(event.currentTarget.valueAsNumber)}
          onPointerMove={(event) => {
            if (event.pointerType !== "mouse" || !total || (begin && (draft !== null || event.buttons))) return;
            const { left, width } = event.currentTarget.getBoundingClientRect();
            // Chromium maps the two range endpoints to the centers of the 12px thumbs.
            const fraction = (event.clientX - left - 6) / Math.max(1, width - 12);
            setHover(Math.max(0, Math.min(1, fraction)));
          }}
          onPointerLeave={() => setHover(null)}
          onPointerCancel={() => setHover(null)}
          step="0.1"
          style={{ ...rangeFill(fraction), ...buffered, touchAction: begin ? "none" : undefined }}
          type="range"
          value={Math.min(elapsed, total)}
        />
        {preview !== null && total > 0 && (
          <div aria-hidden="true" className="playback-preview" data-hover={draft === null || undefined}
            style={{ left: `${preview * 100}%` }}>
            {formatTime(draft ?? preview * total)}
          </div>
        )}
      </div>
      <span className="player-time">{durationLabel}</span>
    </div>
  );
}

interface TransportProps {
  buffering?: boolean;
  video?: boolean;
  queueActions?: QueueActions;
  playing: boolean;
  hasMedia: boolean;
  retryMedia?: () => void;
  seekBackwardSeconds: number;
  seekForwardSeconds: number;
  onSeekBy: (seconds: number) => void;
  onTogglePlay: () => void;
  onStop?: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
}

export function TransportButtons({
  video = false, queueActions, buffering, playing, hasMedia, seekBackwardSeconds, seekForwardSeconds,
  onSeekBy, onTogglePlay, onStop, onPrevious, onNext, retryMedia,
}: TransportProps) {
  const action = playing ? "暂停" : "播放";
  const repeatMode = queueActions?.repeatMode ?? "off";
  const repeatLabel = {
    off: "循环已关闭，点击开启列表循环",
    all: "列表循环，点击切换为单曲循环",
    one: "单曲循环，点击关闭循环",
  }[repeatMode];
  return (
    <div className={video ? "now-playing-controls" : "player-controls"}>
      <span className="playback-modes">
        {!video && (
          <button
            aria-label="随机播放"
            aria-pressed={Boolean(queueActions?.restore)}
            disabled={!queueActions?.shuffle && !queueActions?.restore}
            onClick={queueActions?.restore ?? queueActions?.shuffle}
            title={queueActions?.restore ? "关闭随机播放，恢复之前的队列" : "随机播放当前队列，优先保留当前音频格式"}
            type="button"
          >
            <Shuffle aria-hidden="true" size={21} weight="bold" />
          </button>
        )}
        <button
          aria-label={repeatLabel}
          className="playback-repeat"
          data-repeat={repeatMode}
          disabled={!queueActions?.cycleRepeat}
          onClick={queueActions?.cycleRepeat}
          title={repeatLabel}
          type="button"
        >
          {repeatMode === "one"
            ? <RepeatOnceIcon aria-hidden="true" size={22} weight="bold" />
            : <RepeatIcon aria-hidden="true" size={22} weight={repeatMode === "all" ? "bold" : "regular"} />}
        </button>
      </span>
      <button
        aria-label={`后退${seekBackwardSeconds}秒`}
        className="playback-skip"
        disabled={!hasMedia}
        onClick={() => onSeekBy(-seekBackwardSeconds)}
        title={`后退 ${seekBackwardSeconds} 秒`}
        type="button"
      >
        <ArrowCounterClockwise aria-hidden="true" size={30} />
        <span aria-hidden="true">{seekBackwardSeconds}</span>
      </button>
      <button data-context-action="previous" aria-label="上一项" disabled={!onPrevious} onClick={onPrevious} title="上一项" type="button">
        <SkipBack aria-hidden="true" size={21} weight="fill" />
      </button>
      <button
        aria-label={action} aria-busy={buffering || undefined} data-context-action={playing ? "pause" : "play"}
        className={video ? "now-playing-primary-control" : "player-primary-control"}
        disabled={!hasMedia && !retryMedia}
        onClick={retryMedia ?? onTogglePlay}
        title={buffering ? "正在缓冲…" : `${action}（空格键）`}
        type="button"
      >
        {playing
          ? <Pause aria-hidden="true" size={video ? 26 : 21} weight="fill" />
          : <Play aria-hidden="true" size={video ? 26 : 21} weight="fill" />}
      </button>
      <button data-context-action="next" aria-label="下一项" disabled={!onNext} onClick={onNext} title="下一项" type="button">
        <SkipForward aria-hidden="true" size={21} weight="fill" />
      </button>
      <button
        aria-label={`前进${seekForwardSeconds}秒`}
        className="playback-skip"
        disabled={!hasMedia}
        onClick={() => onSeekBy(seekForwardSeconds)}
        title={`前进 ${seekForwardSeconds} 秒`}
        type="button"
      >
        <ArrowClockwise aria-hidden="true" size={30} />
        <span aria-hidden="true">{seekForwardSeconds}</span>
      </button>
      <span className="playback-stop">
        <button data-context-action="stop" aria-label="停止播放" disabled={!onStop} onClick={onStop} title="停止播放，保留续播位置" type="button">
          <Stop aria-hidden="true" size={21} weight="fill" />
        </button>
      </span>
    </div>
  );
}

const audioSuffix = new RegExp(`\\.(?:${audioExtensions.join("|")})$`, "i");

export function audioTrackName(path: string): string {
  const filename = path.split(/[\\/]/).pop() || path;
  return filename.replace(audioSuffix, "") || filename;
}

/** Hide a file prefix only when it duplicates the adjacent one-based track number. */
export function formatTrackTitle(title: string, index: number): string {
  return title.replace(/^(\d+)(?:[\s·、-]+|\.\s+)(\S.*)$/, (full, number, name) =>
    Number(number) === index + 1 ? name : full);
}

interface QueueProps {
  queue: LibraryMediaItem[];
  queueIndex: number;
  paused: boolean;
  presentation?: "popover" | "focus" | "inline" | "hidden";
  actions?: QueueActions;
  onPlay?: (index: number) => void;
}

export const PlaybackQueue = memo(function PlaybackQueue({ queue, queueIndex, paused, presentation = "popover", actions, onPlay }: QueueProps) {
  const listRef = useRef<HTMLOListElement>(null);
  const [menu, setMenu] = useState<{ item: LibraryMediaItem; x: number; y: number } | null>(null);
  const pendingFocus = useRef<number | "active" | null>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState<number | null>(null);
  const canMove = Boolean(actions && queue.length > 1);
  const menuIndex = menu && (canMove || onPlay) ? queue.indexOf(menu.item) : -1;
  const { shuffle, restore } = actions ?? {};
  const shuffled = Boolean(restore);

  function focusRow(index: number) {
    const target = listRef.current?.children.item(index)?.querySelector("button");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: "nearest" });
  }

  useLayoutEffect(() => {
    if (!menu) return;
    const list = listRef.current;
    if (!list || menuIndex < 0 || presentation === "hidden") return setMenu(null);
    // Ignore a scroll queued before the right-click.
    const scrollTop = list.scrollTop;
    const dismiss = () => { if (list.scrollTop !== scrollTop) setMenu(null); };
    list.addEventListener("scroll", dismiss);
    return () => list.removeEventListener("scroll", dismiss);
  }, [menu, menuIndex, presentation]);

  // Only an explicit request should move focus away from the playback controls.
  useLayoutEffect(() => {
    if (presentation !== "focus" && presentation !== "popover") return;
    const list = listRef.current;
    const target = list?.querySelector<HTMLButtonElement>("button.active") ?? list?.querySelector("button");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: presentation === "focus" ? "center" : "nearest" });
  }, [presentation]);

  // Keep keyboard focus with a moved row. Don't jump to the playing track while sorting.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list || pendingFocus.current === null) return;
    const index = pendingFocus.current === "active" ? queueIndex : pendingFocus.current;
    pendingFocus.current = null;
    focusRow(index);
  }, [queue, queueIndex]);

  // Metadata refreshes alone shouldn't interrupt manual scrolling.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (presentation === "hidden" || presentation === "popover" || !list || list.contains(document.activeElement)) return;
    list.querySelector("button.active")?.scrollIntoView?.({ block: "nearest" });
  }, [presentation, queueIndex, shuffled]);

  function changeOrder(action: () => void) {
    pendingFocus.current = "active";
    action();
  }

  function moveItem(from: number, to: number) {
    if (!actions || from === to || !queue[to]) return;
    setMenu(null);
    pendingFocus.current = to;
    actions.move(from, to);
  }

  function moveFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const next = event.key === "Home" ? 0 : event.key === "End" ? queue.length - 1
      : event.key === "ArrowUp" ? index - 1 : event.key === "ArrowDown" ? index + 1 : null;
    if (next === null) return;
    event.preventDefault();
    if (next < 0 || next >= queue.length) return;
    if (event.altKey) return moveItem(index, next);
    focusRow(next);
  }

  function clearDrag() {
    setDragFrom(null);
    setDragOver(null);
  }

  return (
    <>
      <div className="player-queue-heading">
        <strong>播放队列</strong>
        <span>{queue.length} 项</span>
        {shuffle && (
          <button
            className="queue-shuffle"
            onClick={() => changeOrder(shuffle)}
            title="当前音轨继续播放，其余音轨按随机顺序播放，优先保留当前格式"
            type="button"
          >
            <Shuffle aria-hidden="true" size={16} weight="bold" />
            {shuffled ? "重新打乱" : "随机播放"}
          </button>
        )}
        {restore && (
          <button onClick={() => changeOrder(restore)} title="恢复随机播放前的队列" type="button">还原</button>
        )}
      </div>
      {queue.length === 0 ? (
        <p className="player-queue-empty">选择音频或视频后，当前作品的媒体会显示在这里。</p>
      ) : (
        <ol className="player-queue-list" ref={listRef}>
          {queue.map((item, index) => {
            const active = index === queueIndex;
            const work = actions?.workFor?.(item);
            const parts = item.relativePath.split(/[\\/]/);
            const file = parts.pop() || "未命名媒体";
            const title = file.replace(/\.[^.]+$/, "");
            const format = file.match(/\.([a-z0-9]{2,5})$/i)?.[1].toUpperCase();
            const chapter = parts[parts.length - 1];
            const detail = [work?.label, format, chapter?.toUpperCase() === format ? null : chapter].filter(Boolean).join(" · ");
            return (
              <li
                key={queueRowKey(item)}
                data-menu-open={menuIndex === index || undefined}
                onContextMenu={canMove || onPlay ? event => setMenu({ item, ...menuPoint(event) }) : undefined}
                className={dragFrom === index ? "dragging" : dragFrom !== null && dragOver === index
                  ? dragFrom < index ? "drop-after" : "drop-before" : undefined}
                onDragOver={(event) => {
                  if (dragFrom === null) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDragOver(index);
                }}
                onDrop={(event) => {
                  if (dragFrom === null) return;
                  event.preventDefault();
                  moveItem(dragFrom, index);
                  clearDrag();
                }}
              >
                {canMove && (
                  <span
                    aria-hidden="true"
                    className="queue-grip"
                    draggable
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = "move";
                      event.dataTransfer.setData("application/x-kuma-queue-index", String(index));
                      setDragFrom(index);
                    }}
                    onDragEnd={clearDrag}
                    title="拖动排序，右键置顶或排到最后，选中音轨后按 Option / Alt + ↑ ↓ 移动"
                  >
                    <DotsSixVertical size={17} weight="bold" />
                  </span>
                )}
                <button
                  aria-keyshortcuts={canMove ? "Alt+ArrowUp Alt+ArrowDown Alt+Home Alt+End" : undefined}
                  aria-description={item.relativePath}
                  aria-label={`播放队列第 ${index + 1} 项：${work ? work.label + "，" : ""}${title}`}
                  aria-pressed={active}
                  className={active ? "active" : ""}
                  onClick={() => onPlay?.(index)}
                  onKeyDown={(event) => moveFocus(event, index)}
                  type="button"
                >
                  <span>{String(index + 1).padStart(2, "0")}</span>
                  <strong title={work ? work.label + "\n" + item.relativePath : item.relativePath}>
                    {formatTrackTitle(title, index)}
                    {detail && <span className="queue-track-detail">{detail}</span>}
                  </strong>
                  {active ? <small>{paused ? "已暂停" : "正在播放"}</small>
                    : item.durationMs && item.durationMs > 0 ? <small>{formatTime(item.durationMs / 1000)}</small> : null}
                </button>
              </li>
            );
          })}
        </ol>
      )}
      {menu && menuIndex >= 0 && (
        <ContextMenu point={menu} label="队列排序" onClose={() => setMenu(null)} onEscape={() => focusRow(menuIndex)}>
          {onPlay && <button type="button" role="menuitem" onClick={() => onPlay(menuIndex)}>
            <Play aria-hidden="true" size={17} />播放此项
          </button>}
          {canMove && <button type="button" role="menuitem"
            disabled={menuIndex === queueIndex || menuIndex === queueIndex + 1}
            onClick={() => moveItem(menuIndex, queueIndex + (menuIndex < queueIndex ? 0 : 1))}>
            <SkipForward aria-hidden="true" size={17} />下一首播放
          </button>}
          {canMove && <button type="button" role="menuitem" disabled={menuIndex === 0} onClick={() => moveItem(menuIndex, 0)}>
            <ArrowLineUp aria-hidden="true" size={17} />置顶
          </button>}
          {canMove && <button type="button" role="menuitem" disabled={menuIndex === queue.length - 1} onClick={() => moveItem(menuIndex, queue.length - 1)}>
            <ArrowLineDown aria-hidden="true" size={17} />排到最后
          </button>}
        </ContextMenu>
      )}
    </>
  );
});
