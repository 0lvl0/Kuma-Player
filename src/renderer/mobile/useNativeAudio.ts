import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AudioControl, NativeAudioState, NativeRequest } from "../../shared/nativeAudio";
import type { usePlaybackSession, PlaybackSession } from "../hooks/usePlaybackSession";
import { gatewayReady } from "../tauri/mediaRecovery";
import { nativeHistory, occurrence } from "../playbackHistory";
import { audioClock } from "./audioClock";
import { audioIdentity, liveSession, queueDifference, queueTracks, type LiveSession } from "./nativeQueue";

type Playback = ReturnType<typeof usePlaybackSession>;
type Status = Pick<NativeAudioState, "phase" | "autoplay" | "canPrevious" | "canNext" | "durationMs" | "volume" | "code">
  & { pendingVideo?: string };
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
  seeking: number;
  selection?: PendingSelection;
  // Outstanding edit revisions for this decoder chain only. Never hold
  // previous sessions or media rows here.
  revisions: Set<number>;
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

// A handoff belongs to one directory entry, even when two rows share a
// relative name and media ID. Signed URLs and queue order can both change.
function handoffKey(session: PlaybackSession, index = session.queueIndex) {
  const item = session.queue[index];
  const owner = session.owners?.get(item) ?? session.work;
  return audioIdentity(session, index) + "\0" + occurrence(owner.mediaFiles, item);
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
  const [fallback, setFallback] = useState<{ key: string; positionMs: number; autoplay: boolean } | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [startedKey, setStartedKey] = useState("");
  const previous = useRef<Status | null>(null);
  const clearStatus = useCallback(() => {
    previous.current = null;
    setStartedKey("");
    setStatus(null);
  }, []);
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
  const key = bridge && session ? audioIdentity(session) : "";
  const entry = session && (fallback || status?.pendingVideo) ? handoffKey(session) : null;
  const useWeb = !!fallback && fallback.key === entry;
  const active = !!bridge && !!key && !!session && !session.work.id.startsWith("voice-comic:") && !useWeb
    && (session.track.type === "audio" || status?.pendingVideo === entry);
  const mounted = useRef(false);

  const receive = useCallback((state: NativeAudioState | null) => {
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
    const changedTrack = state.index !== link.index;
    if (changedTrack) {
      link.index = state.index;
      link.seeking = 0;
      clock.transport.preview(null);
      playback.playAt(state.index);
    }
    if (state.phase === "web") {
      // The host has released the decoder. Only an explicit handoff can
      // start WebView playback; an account error must never fall through.
      if (!changedTrack && link.session.queue[state.index].type === "audio") options.onAudioFallback?.();
      binding.current = null;
      clearStatus();
      void bridge?.command({ op: "stop", revision: link.revision }).catch(() => {});
      setFallback({ key: handoffKey(link.session, state.index), positionMs: state.positionMs, autoplay: state.autoplay });
      return;
    }
    if (!link.seeking) clock.update(state.positionMs / 1000);
    // The host advances the cursor before checking the next video's grant.
    // Keep its controls on failure until a retry explicitly yields "web".
    const pendingVideo = link.session.queue[state.index].type === "video" ? handoffKey(link.session, state.index) : undefined;
    if (state.phase === "playing") setStartedKey(audioIdentity(link.session, state.index));
    else if (changedTrack) setStartedKey("");
    if (!changedTrack && matches(previous.current, state) && previous.current?.pendingVideo === pendingVideo) return;
    if (state.phase === "playing") {
      if (link.session.waitingForPlay) playback.markPlaying();
      options.onError(null);
    } else if (state.phase === "error") options.onError(errorText(state.code));
    previous.current = {
      phase: state.phase, autoplay: state.autoplay, durationMs: state.durationMs, volume: state.volume,
      canPrevious: state.canPrevious, canNext: state.canNext, code: state.code, pendingVideo,
    };
    setStatus(previous.current);
  }, [bridge, clearStatus, clock]);

  // The decoder may have advanced into a row just removed by the UI. A
  // rejected edit must restore its real revision and index, never retry with
  // a new decoder. Reuse the previous queue unless several edits raced.
  const reconnect = useCallback(async (valid: () => boolean, pending?: Binding, prior?: Binding) => {
    if (!bridge || !valid()) return;
    let saved = await bridge.command(prior ? { op: "snapshot" } : { op: "snapshot", catalog: true });
    if (!valid() || !saved) return;
    if (prior && saved.revision !== prior.revision && saved.revision !== pending?.revision &&
        saved.phase !== "stopped") {
      saved = await bridge.command({ op: "snapshot", catalog: true });
      if (!valid() || !saved) return;
    }
    revision = Math.max(revision, saved.revision);
    if (saved.revision === pending?.revision) return receive(saved);
    if (saved.phase === "stopped") {
      if (pending) {
        binding.current = null;
        clearStatus();
        latest.current.options.onStopped();
      }
      return;
    }
    if (!pending && (!saved.catalog?.length || saved.phase === "web")) return;
    const cached = prior?.revision === saved.revision ? prior.session : null;
    let restored: LiveSession | null = cached;
    let readFailed = false;
    if (!restored) {
      const sourceRevision = saved.revision;
      const recheckIndex = async () => {
        const actual = valid() ? await bridge.command({ op: "snapshot" }) : null;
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
    let current = cached ? saved : await bridge.command({ op: "snapshot" });
    if (!valid() || !current || current.revision !== saved.revision || current.phase === "stopped" ||
        (!pending && current.phase === "web")) return;
    const unavailable = (state: NativeAudioState, message?: string) => {
      void bridge.command({ op: "stop", revision: state.revision }).catch(() => {});
      if (pending) {
        binding.current = null;
        clearStatus();
        latest.current.options.onStopped();
      }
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
      const changed = await bridge.command({
        op: "edit", baseRevision: current.revision, revision: next, retain: retained,
        repeatMode: compact.repeatMode,
        ...(window.dlsitePlayer?.queueHistory ? { history: nativeHistory(compact, false) } : {}),
      }).catch(() => null);
      if (!valid()) return;
      const confirmed = changed ?? await bridge.command({ op: "snapshot" });
      if (!valid() || !confirmed || confirmed.phase === "stopped" || (!pending && confirmed.phase === "web")) return;
      if (confirmed.revision === saved.revision) {
        // The decoder may have advanced into a missing row and rejected the edit.
        if (!retained.includes(confirmed.index) || confirmed.code === "permission") return unavailable(confirmed);
        return unavailable(confirmed, "暂时无法同步后台队列，请重新打开作品。");
      }
      if (confirmed.revision !== next) return;
      if (confirmed.queueLength !== compact.queue.length) return unavailable(confirmed, "暂时无法同步后台队列，请重新打开作品。");
      if (confirmed.code === "permission") return unavailable(confirmed);
      restored = compact;
      current = confirmed;
    }
    const track = restored.queue[current.index];
    if (!track) return unavailable(current);
    const session = { ...restored, queueIndex: current.index, track, work: restored.owners?.get(track) ?? restored.work };
    binding.current = { session, index: current.index, revision: current.revision, seeking: 0, sequence: 0,
      revisions: new Set([current.revision]) };
    latest.current.playback.reconnect(session, pending?.session);
    receive(current);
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
      link.seeking = 0;
      clock.transport.preview(null);
    }
    const seek = action.op === "seek";
    if (seek) link.seeking++;
    void bridge.command(action).catch(error => {
      if (prior) return null;
      throw error;
    }).then(result => {
      if (seek && link.seeking) link.seeking--;
      if (pending) {
        if (!mounted.current || pending !== link.selection || link !== binding.current) return;
        link.selection = undefined;
      }
      if (!result && prior) return reconnect(() => mounted.current && link === binding.current && !link.selection, link, prior);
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
      if (pending && !prior) {
        if (link.selection !== pending) return;
        link.selection = undefined;
        if (pending.latest) {
          const remote = (link.intentSequence ?? 0) > link.sequence;
          receive(pending.latest);
          if (remote || link !== binding.current || pending.latest.phase === "error") return;
        }
      }
      if (seek && link.seeking) link.seeking--;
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

  const playAt = useCallback((index = latest.current.playback.session?.queueIndex) => {
    const link = binding.current;
    if (!link || index === undefined) return;
    const destination = link.selection ? link.selection.index : link.index;
    issue(destination === index ? { op: "play" } : { op: "select", index });
  }, [issue]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const off = bridge.onState(receive);
    const sync = () => {
      const link = binding.current;
      if (!link || document.hidden) return;
      send(link, { op: "snapshot" });
    };
    const recover = () => issue({ op: "recover" });
    window.addEventListener(gatewayReady, recover);
    document.addEventListener("visibilitychange", sync);
    // A killed/reloaded WebView loses its JS queue, but not the audio process.
    if (!binding.current && !latest.current.playback.session) {
      void reconnect(() => live && !binding.current && !latest.current.playback.session).catch(() => {});
    }
    return () => {
      live = false;
      off();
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
    const keepTrack = current && audioIdentity(current.session, current.index) === key;
    const diff = current ? queueDifference(current.session, session) : "update";
    const layoutUnchanged = current && session.queueMode === current.session.queueMode
      && !!session.fromFileTree === !!current.session.fromFileTree
      && session.beforeShuffle === current.session.beforeShuffle;
    if (current && diff === "same" && layoutUnchanged && session.repeatMode === current.session.repeatMode) {
      current.session = session;
      if (current.index !== index) {
        send(current, { op: "select", index, revision: current.revision }, current);
      }
      return;
    }
    const revisions = keepTrack ? current.revisions : new Set<number>();
    const next: Binding = { session, index, revision: advanceRevision(), sequence: 0, seeking: 0, revisions };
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
    active, key, clock, issue, playAt, toggle, seek, seekBy, playing, ended: active && status?.phase === "ended", started: active && startedKey === key, busy: busy && delayed, failed: active && status?.phase === "error",
    networkError: active && status?.phase === "error" && status.code === "network",
    duration: (status?.durationMs ?? 0) / 1000, volume: status?.volume ?? options.volume?.current ?? 1,
    canPrevious: status?.canPrevious ?? playback.canPrevious, canNext: status?.canNext ?? playback.canNext,
    fallback: useWeb ? fallback : null,
  };
}
