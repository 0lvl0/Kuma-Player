import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AudioControl, NativeAudioState, NativeRequest } from "../../shared/nativeAudio";
import type { usePlaybackSession, PlaybackSession } from "../hooks/usePlaybackSession";
import { gatewayReady } from "../tauri/mediaRecovery";
import { matchingPlaybackEntry, nativeHistory } from "../playbackHistory";
import { queueRowKey } from "../queueRowKey";
import { audioClock } from "./audioClock";
import { audioIdentity, liveSession, queueDifference, queueTracks, type LiveSession } from "./nativeQueue";

type Playback = ReturnType<typeof usePlaybackSession>;
function decoderIdentity(session: PlaybackSession, index = session.queueIndex) {
  return index === session.queueIndex && session.retainedEntry
    ? session.retainedEntry : queueRowKey(session.queue[index]);
}

type Status = Pick<NativeAudioState, "phase" | "autoplay" | "canPrevious" | "canNext" | "durationMs" | "volume" | "code">
  & { offlineKey?: string; pendingVideo?: string; pausedRow?: { id: number; key: string } };
interface PendingSelection {
  index?: number;
  latest?: NativeAudioState;
  positionMs?: number;
  offsetsMs: number[];
}
interface Binding {
  session: PlaybackSession;
  revision: number;
  index: number;
  sequence: number;
  intentSequence?: number;
  seeking?: { positionMs?: number; bufferEnd?: number };
  selection?: PendingSelection;
  // Outstanding edit revisions for this decoder chain only. Never hold
  // previous sessions or media rows here.
  revisions: Set<number>;
}

function samePlaybackRow({ session, index }: Binding, next: PlaybackSession) {
  if (audioIdentity(session, index) !== audioIdentity(next)) return false;
  // A reordered namesake can inherit the old ordinal. An update would
  // keep that old decoder even if the user explicitly chose another row.
  if (next.work.sourceType !== "kikoeru") return true;
  const previous = session.queue[index];
  const owner = session.owners?.get(previous) ?? session.work;
  return owner.mediaFiles === next.work.mediaFiles || matchingPlaybackEntry(owner, previous, next.work) === next.track;
}

let revision = 0;
function advanceRevision() {
  revision = Math.max(revision + 1, Date.now() * 1000);
  return revision;
}

// Clamp each press in order. Back followed by Forward at the start of a
// track is different from a single zero offset. Only send the final seek.
function seekAfterSelection(pending: PendingSelection, state: NativeAudioState) {
  if (!pending.offsetsMs.length && pending.positionMs === undefined) return;
  const limit = state.durationMs ?? Infinity;
  let position = Math.min(limit, pending.positionMs ?? state.positionMs);
  for (const offset of pending.offsetsMs) position = Math.max(0, Math.min(limit, position + offset));
  return position;
}

function matches(current: Status | null, state: NativeAudioState) {
  return current?.phase === state.phase && current.autoplay === state.autoplay &&
    current.canPrevious === state.canPrevious && current.canNext === state.canNext &&
    current.durationMs === state.durationMs && current.volume === state.volume && current.code === state.code;
}

function errorText(code: NativeAudioState["code"]) {
  if (code === "permission") return "当前音轨已无法访问，请重新打开作品或检查账号。";
  if (code === "network") return "音频连接已中断。恢复网络后可点击播放继续。";
  return "系统播放器暂时无法播放此音轨，请重试。";
}

// The queue visible in React mirrors the native selection. A state report
// (including one from the lock screen) must never trigger a second load.
export function useNativeAudio(playback: Playback, options: {
  onStopped: () => void;
  onPlaybackIntent?: () => void;
  onAudioFallback?: () => void;
  onError: (error: string | null) => void;
  onProgress: (workId: string, progress: number) => void;
  volume?: { current: number };
}) {
  const bridge = window.dlsitePlayer?.isMobile ? window.dlsitePlayer.nativeAudio : undefined;
  const { session } = playback;
  const binding = useRef<Binding | null>(null);
  const lastNotification = useRef<NativeAudioState | null>(null);
  const [fallback, setFallback] = useState<{ key: string; positionMs: number; autoplay: boolean } | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [startedKey, setStartedKey] = useState("");
  const previous = useRef<Status | null>(null);
  const [delayed, setDelayed] = useState(false);
  const issueRef = useRef<(action: AudioControl) => void>(() => {});
  const latest = useRef({ playback, options });
  latest.current = { playback, options };
  const clock = useMemo(() => audioClock(seconds => {
    issueRef.current({ op: "seek", positionMs: Math.round(seconds * 1000) });
  }, () => {
    const pending = binding.current?.selection;
    if (pending) pending.offsetsMs.length = 0;
    latest.current.options.onPlaybackIntent?.();
  }), []);
  const clearStatus = useCallback(() => {
    clock.clearBuffer();
    previous.current = null;
    setStartedKey("");
    setStatus(null);
  }, [clock]);
  const key = bridge && session ? decoderIdentity(session) : "";
  const useWeb = fallback?.key === key;
  const active = !!bridge && !!key && !!session && !session.work.id.startsWith("voice-comic:") && !useWeb
    && (session.track.type === "audio" || status?.pendingVideo === key);
  const mounted = useRef(false);

  const receive = useCallback((state: NativeAudioState | null, restoredSkip = false) => {
    const link = binding.current;
    if (!state || !link || !mounted.current || state.revision !== link.revision || state.sequence <= link.sequence) return;
    // A selection can defer applying this state and replay it on acknowledgement.
    // Report the system action immediately, only once per revision and sequence.
    if (state.remoteControl && state.sequence > (link.intentSequence ?? 0)) {
      link.intentSequence = state.sequence;
      latest.current.options.onPlaybackIntent?.();
    }
    // A same-revision clock event for the old track can beat a selection
    // reply. Retain the newest event, including a later headset action.
    if (link.selection && state.phase !== "stopped") {
      if (state.sequence > (link.selection.latest?.sequence ?? 0)) link.selection.latest = state;
      return;
    }
    link.sequence = state.sequence;
    if (link.revisions.size > 1) {
      link.revisions.clear();
      link.revisions.add(link.revision);
    }
    const { playback, options } = latest.current;
    if (state.progressWorkId && state.progress !== undefined) options.onProgress(state.progressWorkId, state.progress);
    if (state.phase === "stopped") {
      binding.current = null;
      clearStatus();
      options.onStopped();
      return;
    }
    if (options.volume && Number.isFinite(state.volume)) options.volume.current = state.volume;
    if (!link.session.queue[state.index]) return;
    const changedTrack = restoredSkip || state.index !== link.index;
    if (changedTrack) {
      link.index = state.index;
      link.seeking = undefined;
      clock.transport.preview(null);
      if (!restoredSkip) playback.playAt(state.index);
    }
    if (state.phase === "web") {
      // The host has released the decoder. Only an explicit handoff can
      // start WebView playback; an account error must never fall through.
      if (!changedTrack && link.session.queue[state.index].type === "audio") options.onAudioFallback?.();
      binding.current = null;
      clearStatus();
      void bridge?.command({ op: "stop", revision: link.revision }).catch(() => {});
      setFallback({ key: decoderIdentity(link.session, state.index), positionMs: state.positionMs, autoplay: state.autoplay });
      return;
    }
    const bufferEnd = !state.offline && state.phase !== "error" && state.phase !== "ended" &&
      state.bufferedMs !== undefined && Number.isFinite(state.bufferedMs)
      ? Math.min(state.bufferedMs, state.durationMs ?? Infinity) / 1000 : undefined;
    if (link.seeking) {
      link.seeking.positionMs = state.positionMs;
      link.seeking.bufferEnd = bufferEnd;
    } else clock.update(state.positionMs / 1000, bufferEnd);
    // The host advances the cursor before checking the next video's grant.
    // Keep its controls on failure until a retry explicitly yields "web".
    const rowKey = decoderIdentity(link.session, state.index);
    const pendingVideo = link.session.queue[state.index].type === "video" ? rowKey : undefined;
    const offlineKey = state.offline ? rowKey : undefined;
    if (state.phase === "playing") setStartedKey(rowKey);
    else if (changedTrack) setStartedKey("");
    // A paused snapshot can identify the live row without announcing a new
    // play. Keep that hint across same-decoder edits, never across a skip.
    const lastPause = previous.current?.pausedRow;
    const pausedRow = state.phase !== "paused" || state.code ? undefined
      : state.pausedAfterStart ? { id: state.id, key: rowKey }
      : !changedTrack && lastPause?.id === state.id ? lastPause : undefined;
    if (!changedTrack && matches(previous.current, state) && previous.current?.pendingVideo === pendingVideo &&
        previous.current?.offlineKey === offlineKey &&
        lastPause?.id === pausedRow?.id && lastPause?.key === pausedRow?.key) return;
    if (state.phase === "playing") {
      if (link.session.waitingForPlay) playback.markPlaying();
      options.onError(null);
    } else if (state.phase === "error") options.onError(errorText(state.code));
    previous.current = {
      phase: state.phase, autoplay: state.autoplay, durationMs: state.durationMs, volume: state.volume,
      canPrevious: state.canPrevious, canNext: state.canNext, code: state.code, offlineKey, pendingVideo, pausedRow,
    };
    setStatus(previous.current);
  }, [bridge, clearStatus, clock]);

  // The decoder may have advanced into a row just removed by the UI. A
  // rejected edit must restore its real revision and index, never retry with
  // a new decoder. Reuse the previous queue unless several edits raced.
  const reconnect = useCallback(async (valid: () => boolean, pending?: Binding, prior?: Binding) => {
    if (!bridge || !valid()) return;
    // During restore or rollback the real revision has no binding yet. A
    // lock-screen action can arrive before an older IPC reply is delivered.
    const keepPause = (snapshot: NativeAudioState, next: NativeAudioState) =>
      snapshot.pausedAfterStart && next.phase === "paused" && next.id === snapshot.id
        ? { ...next, pausedAfterStart: true } : next;
    const newest = (reply: NativeAudioState | null) => {
      const event = lastNotification.current;
      return reply && event?.revision === reply.revision && event.sequence > reply.sequence
        ? keepPause(reply, event) : reply;
    };
    let saved = await bridge.command(prior ? { op: "snapshot" } : { op: "snapshot", catalog: true });
    if (!valid() || !saved) return;
    if (prior && saved.revision !== prior.revision && saved.revision !== pending?.revision &&
        saved.phase !== "stopped") {
      saved = await bridge.command({ op: "snapshot", catalog: true });
      if (!valid() || !saved) return;
    }
    revision = Math.max(revision, saved.revision);
    if (saved.revision === pending?.revision) return receive(saved);
    // A stop for the host's old revision bypasses the pending UI binding.
    // Honor it at each point where we recheck what is still playing.
    const clearPending = () => {
      if (!pending) return;
      binding.current = null;
      clearStatus();
      latest.current.options.onStopped();
    };
    if (saved.phase === "stopped") return clearPending();
    if (!pending && (!saved.catalog?.length || saved.phase === "web")) return;
    const cached = prior?.revision === saved.revision ? prior.session : null;
    let restored: LiveSession | null = cached;
    let readFailed = false;
    if (!restored) {
      const sourceRevision = saved.revision;
      const recheckIndex = async () => {
        const actual = valid() ? newest(await bridge.command({ op: "snapshot" })) : null;
        return actual?.revision === sourceRevision ? actual.index : undefined;
      };
      try {
        restored = await liveSession(saved, recheckIndex);
      } catch {
        // A temporary directory read failure is not a revoked grant. Never
        // retry a missing entry, and let newer playback supersede this retry.
        await new Promise(resolve => window.setTimeout(resolve, 180));
        if (!valid()) return;
        try { restored = await liveSession(saved, recheckIndex); } catch { readFailed = true; }
      }
    }
    if (!valid()) return;
    let current = newest(cached ? saved : await bridge.command({ op: "snapshot" }));
    if (!valid() || !current || current.revision !== saved.revision || (!pending && current.phase === "web")) return;
    if (current.phase === "stopped") return clearPending();
    const unavailable = (state: NativeAudioState, message?: string) => {
      void bridge.command({ op: "stop", revision: state.revision }).catch(() => {});
      clearPending();
      latest.current.options.onError(message ?? (state.code === "permission" ? errorText(state.code) : readFailed
        ? "暂时无法读取后台队列，请重新打开作品继续播放。"
        : "后台音轨已不在资料库中，请重新打开作品。"));
    };
    if (!restored || (!cached && current.code === "permission")) return unavailable(current);
    if (restored.retained) {
      const { retained, ...compact } = restored;
      if (!retained.includes(current.index)) return unavailable(current);
      // Never bind compacted UI positions to the old native revision. The
      // decoder can still move during this edit, so trust its returned index.
      const next = advanceRevision();
      // A user stop can race the acknowledgement of this edit.
      pending?.revisions.add(next);
      const changed = await bridge.command({
        op: "edit", baseRevision: current.revision, revision: next, retain: retained,
        repeatMode: compact.repeatMode,
        ...(window.dlsitePlayer?.queueHistory ? { history: nativeHistory(compact, false) } : {}),
      }).catch(() => null);
      if (!valid()) return;
      const confirmed = newest(changed ?? await bridge.command({ op: "snapshot" }));
      if (!valid() || !confirmed || (!pending && confirmed.phase === "web")) return;
      if (confirmed.phase === "stopped") return clearPending();
      if (confirmed.revision === saved.revision) {
        // The decoder may have advanced into a missing row and rejected the edit.
        if (!retained.includes(confirmed.index) || confirmed.code === "permission") return unavailable(confirmed);
        return unavailable(confirmed, "暂时无法同步后台队列，请重新打开作品。");
      }
      if (confirmed.revision !== next) return;
      if (confirmed.queueLength !== compact.queue.length) return unavailable(confirmed, "暂时无法同步后台队列，请重新打开作品。");
      if (confirmed.code === "permission") return unavailable(confirmed);
      restored = compact;
      current = keepPause(current, confirmed);
    }
    const track = restored.queue[current.index];
    if (!track) return unavailable(current);
    const session = { ...restored, queueIndex: current.index, track, work: restored.owners?.get(track) ?? restored.work };
    // Reconnect selects the row atomically. A background skip still needs
    // normal track-change cleanup, including pins from a directory refresh.
    const restoredSkip = track !== restored.track;
    if (restoredSkip) {
      session.waitingForPlay = false;
      session.webSource = undefined;
      session.retainedEntry = undefined;
    }
    binding.current = { session, index: current.index, revision: current.revision, sequence: 0,
      revisions: new Set([current.revision]) };
    latest.current.playback.reconnect(session, pending?.session);
    receive(current, restoredSkip);
    if (pending && current.phase !== "error") latest.current.options.onError("队列变更未生效，已同步当前播放。");
  }, [bridge, clearStatus, receive]);

  const send = useCallback((link: Binding, action: NativeRequest, prior?: Binding) => {
    if (!bridge) return;
    // Until the host confirms the cursor, the visible row can still be
    // the previous one. Only an explicit selection has a known destination.
    let pending: Binding["selection"];
    if (action.op === "select" || action.op === "next" || action.op === "previous") {
      pending = link.selection = {
        index: action.op === "select" ? action.index : undefined,
        latest: link.selection?.latest, offsetsMs: [],
      };
    }
    if (action.op === "select" && prior) {
      link.index = action.index;
      link.seeking = undefined;
      clock.transport.preview(null);
    }
    const seek: Binding["seeking"] = action.op === "seek" ? {} : undefined;
    if (seek || pending) clock.clearBuffer();
    if (seek) link.seeking = seek;
    const sentAt = link.sequence;
    void bridge.command(action).catch(error => {
      if (prior) return null;
      throw error;
    }).then(result => {
      if (seek && link.seeking === seek) {
        link.seeking = undefined;
        // The transport may publish the reply (or a later headset seek)
        // before this callback. A paused decoder won't send another tick.
        if (mounted.current && link === binding.current && !link.selection && seek.positionMs !== undefined &&
            result?.revision === link.revision && result.sequence <= link.sequence) clock.update(seek.positionMs / 1000, seek.bufferEnd);
      }
      if (pending) {
        if (!mounted.current || pending !== link.selection || link !== binding.current) return;
        link.selection = undefined;
      }
      if (!result && prior) {
        // A new selection can supersede another selection. It cannot cancel
        // rollback of a rejected edit: it targets that same invalid revision.
        return reconnect(() => mounted.current && link === binding.current && (!pending || !link.selection), link, prior);
      }
      const before = link.sequence;
      const state = pending?.latest && (!result || pending.latest.sequence > result.sequence) ? pending.latest : result;
      receive(state);
      // A later headset action, decoder change or handoff wins over queued seeks.
      if (!pending || !result || !state || link !== binding.current || result.revision !== link.revision ||
          result.sequence <= before || (link.intentSequence ?? 0) > result.sequence ||
          (pending.index !== undefined && result.index !== pending.index) ||
          result.index !== state.index || result.id !== state.id || state.phase === "error") return;
      const positionMs = seekAfterSelection(pending, state);
      if (positionMs !== undefined) {
        clock.update(positionMs / 1000);
        issueRef.current({ op: "seek", positionMs });
      }
    }).catch(() => {
      if (!mounted.current || link !== binding.current) return;
      // A failed background check cannot invalidate newer decoder evidence.
      if ((action.op === "snapshot" || action.op === "recover") && link.sequence !== sentAt) return;
      if (pending && !prior) {
        if (link.selection !== pending) return;
        link.selection = undefined;
        if (pending.latest) {
          const remote = (link.intentSequence ?? 0) > link.sequence;
          receive(pending.latest);
          if (remote || link !== binding.current || pending.latest.phase === "error") return;
        }
      }
      if (seek) {
        if (link.seeking !== seek) return;
        link.seeking = undefined;
        // A rejected seek cannot override a newer decoder or headset state.
        // Its position was held while the requested position was displayed.
        if (link.selection) return;
        if (seek.positionMs !== undefined) {
          clock.update(seek.positionMs / 1000, seek.bufferEnd);
          return;
        }
      }
      clock.clearBuffer();
      latest.current.options.onError(errorText("other"));
      previous.current = null;
      setStatus(current => ({ phase: "error", code: "other", autoplay: false, durationMs: null, volume: 1,
        pendingVideo: current?.pendingVideo,
        canNext: latest.current.playback.canNext, canPrevious: latest.current.playback.canPrevious }));
    });
  }, [bridge, clock, receive, reconnect]);

  const issue = useCallback((action: AudioControl) => {
    const link = binding.current;
    const volume = latest.current.options.volume;
    // A dismissed error must be reported again on an explicit retry, even
    // when the new response carries the same permission or network error.
    if ((action.op === "play" || action.op === "toggle") && previous.current?.phase === "error") {
      previous.current = null;
    }
    if (link && volume && action.op === "volume" && Number.isFinite(action.volume)) volume.current = action.volume;
    if (link?.selection && action.op === "seek") {
      link.selection.positionMs = action.positionMs;
      link.selection.offsetsMs.length = 0;
      return;
    }
    if (link) send(link, { ...action, revision: link.revision });
  }, [send]);
  issueRef.current = issue;

  const playAt = useCallback((index = latest.current.playback.session?.queueIndex, preferOffline = false) => {
    const link = binding.current;
    if (!link || index === undefined) return;
    const destination = link.selection ? link.selection.index : link.index;
    if (destination !== index) issue({ op: "select", index });
    else issue(preferOffline ? { op: "play", preferOffline: true } : { op: "play" });
  }, [issue]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const off = bridge.onState(state => {
      // The host sequences notifications across revisions. Only snapshot
      // replies carry a catalog, so retaining one notification stays bounded.
      if (state.sequence > (lastNotification.current?.sequence ?? -1)) lastNotification.current = state;
      receive(state);
    });
    // A reloaded WebView can lose its first IPC reply while audio continues.
    // Retry only that failed restore, never an empty queue or a later session.
    let retryRevision: number | undefined;
    const restore = () => {
      const valid = () => live && !binding.current && !latest.current.playback.session;
      if (!valid()) return;
      retryRevision = undefined;
      void reconnect(valid).catch(() => { if (valid()) retryRevision = revision; });
    };
    const sync = () => {
      if (document.hidden) return;
      const link = binding.current;
      if (link) send(link, { op: "snapshot" });
      else if (retryRevision === revision) restore();
    };
    const recover = () => issue({ op: "recover" });
    window.addEventListener(gatewayReady, recover);
    document.addEventListener("visibilitychange", sync);
    restore();
    return () => {
      live = false;
      off();
      lastNotification.current = null;
      window.removeEventListener(gatewayReady, recover);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [bridge, issue, send, receive, reconnect]);

  const stopBinding = useCallback(async (link: Binding) => {
    if (!bridge) return;
    const stopped = await bridge.command({ op: "stop", revision: link.revision });
    if (stopped || link.revisions.size < 2 || binding.current || !mounted.current) return;
    // A rejected edit can leave the host one or more revisions behind.
    // Never issue an unversioned stop, or target an unrelated/new decoder.
    const actual = await bridge.command({ op: "snapshot" });
    if (mounted.current && !binding.current && actual && actual.phase !== "stopped" &&
        link.revisions.has(actual.revision) && actual.revision !== link.revision) {
      await bridge.command({ op: "stop", revision: actual.revision });
    }
  }, [bridge]);

  useLayoutEffect(() => {
    if (!bridge) return;
    if (!useWeb && fallback) setFallback(null);
    const current = binding.current;
    if (!active || !session) {
      if (current) {
        binding.current = null;
        void stopBinding(current).catch(() => {});
        clearStatus();
      }
      return;
    }
    const index = session.queueIndex;
    const sameEntry = current && samePlaybackRow(current, session);
    const keepTrack = current && (sameEntry || (session.retainedEntry && decoderIdentity(current.session, current.index) === key));
    // A passive remap needs a full snapshot. Keep the decoder and let Rust
    // verify the new directory identity against the actual background cursor.
    const diff = current && (sameEntry || !keepTrack) ? queueDifference(current.session, session) : "update";
    const layoutUnchanged = current && session.queueMode === current.session.queueMode
      && !!session.fromFileTree === !!current.session.fromFileTree
      && session.beforeShuffle === current.session.beforeShuffle;
    // Two distinct source paths can share the same gateway URL and native row.
    if (current && diff === "same" && (keepTrack || current.index !== index) &&
        layoutUnchanged && session.repeatMode === current.session.repeatMode) {
      current.session = session;
      if (current.index !== index) {
        send(current, { op: "select", index, revision: current.revision }, current);
      }
      return;
    }
    const revisions = keepTrack ? current.revisions : new Set<number>();
    const next: Binding = { session, index, revision: advanceRevision(), sequence: 0, revisions };
    revisions.add(next.revision);
    binding.current = next;
    const memory = window.dlsitePlayer?.queueHistory
      ? { history: nativeHistory(session, !!(keepTrack && layoutUnchanged && diff === "same")) } : {};
    const queue = { revision: next.revision, index, repeatMode: session.repeatMode, ...memory };
    if (keepTrack) {
      if (diff !== "update") {
        send(next, { op: "edit", baseRevision: current.revision, revision: next.revision,
          repeatMode: session.repeatMode, ...memory, ...(diff === "same" ? {} : diff) }, current);
      } else {
        send(next, { ...queue, tracks: queueTracks(session), op: "update" }, current);
      }
    } else {
      clearStatus();
      clock.update(0);
      send(next, { ...queue, tracks: queueTracks(session), op: "set", autoplay: !session.waitingForPlay,
        volume: latest.current.options.volume?.current ?? 1 });
    }
  }, [active, bridge, clearStatus, clock, fallback, key, send, session, stopBinding, useWeb]);

  const busy = active && !session?.waitingForPlay &&
    (!status || status.phase === "loading" || status.phase === "waiting");
  useEffect(() => {
    setDelayed(false);
    if (!busy) return;
    const timer = window.setTimeout(() => setDelayed(true), 400);
    return () => window.clearTimeout(timer);
  }, [busy, key]);

  const playing = active && (status?.phase === "playing" || (busy && (status?.autoplay ?? true)));
  const toggle = useCallback(() => issue({ op: "toggle" }), [issue]);
  const seek = useCallback((seconds: number) => {
    if (!Number.isFinite(seconds)) return;
    const end = !binding.current?.selection && status?.durationMs ? status.durationMs / 1000 : seconds;
    clock.transport.seek(Math.max(0, Math.min(seconds, end)));
  }, [clock, status?.durationMs]);
  const seekBy = useCallback((offsetSeconds: number) => {
    if (!Number.isFinite(offsetSeconds)) return;
    const pending = binding.current?.selection;
    if (pending) pending.offsetsMs.push(Math.round(offsetSeconds * 1000));
    else seek(clock.position() + offsetSeconds);
  }, [clock, seek]);
  return {
    offline: active && status?.offlineKey === key,
    active, key, clock, issue, playAt, toggle, seek, seekBy, playing, ended: active && status?.phase === "ended", started: active && startedKey === key, busy: busy && delayed, failed: active && status?.phase === "error",
    // The queue needs the actual phase even before the delayed spinner appears.
    phase: active && !session?.waitingForPlay ? status?.phase ?? "loading" : undefined,
    pausedAfterStart: active && status?.pausedRow?.key === key,
    networkError: active && status?.phase === "error" && status.code === "network",
    duration: (status?.durationMs ?? 0) / 1000, volume: status?.volume ?? options.volume?.current ?? 1,
    canPrevious: status?.canPrevious ?? playback.canPrevious, canNext: status?.canNext ?? playback.canNext,
    fallback: useWeb ? fallback : null,
  };
}
