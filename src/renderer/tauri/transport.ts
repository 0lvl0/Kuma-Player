import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { clearCoverPool } from "../hooks/coverPool";
import { clearLocalSubtitles, clearRemoteSubtitles } from "../hooks/remoteSubtitles";
import type { NativeAudio, NativeAudioState } from "../../shared/nativeAudio";
import type { MediaCacheAudioStatusPayload, ResolveMediaCachePayload } from "../../shared/mediaCache";

// Local catalog items already have a gateway URL. The gateway still verifies
// membership and the actual filesystem path on every read.
function isLocalFile(url: unknown): url is string {
  return typeof url === "string" && /^http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/[a-f0-9]+\/file\.[a-z0-9]+$/i.test(url);
}

export async function request<T>(channel: string, payload?: unknown) {
  try {
    if (channel === "mediaCache:resolve" || channel === "mediaCache:audioStatus") {
      const args = payload as Partial<ResolveMediaCachePayload & MediaCacheAudioStatusPayload> | undefined;
      if (typeof args?.workId === "string" && args.workId.startsWith("local:")) {
        if (channel === "mediaCache:resolve" && isLocalFile(args.url)) return args.url as T;
        if (channel === "mediaCache:audioStatus" && Array.isArray(args.tracks)
          && args.tracks.every(track => isLocalFile(track?.url))) return [] as T;
      }
    }
    const result = await invoke<T>("player", { channel, payload: payload ?? null });
    // A local picker can return successfully with cancelled=true. Local
    // edits are invalidated by their owner, which knows the affected works.
    if (channel === "mediaCache:clear") {
      clearCoverPool();
      clearRemoteSubtitles();
      clearLocalSubtitles();
    } else if (channel === "voiceComic:setup" && result && typeof result === "object" && !("error" in result)) {
      clearCoverPool();
    }
    if (channel === "kikoeru:listTags" && Array.isArray(result)) {
      result.sort((a,b) => (b.count ?? 0) - (a.count ?? 0) || a.name.localeCompare(b.name, "zh-CN"));
    }
    return result;
  } catch (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }
}

export function subscribe<T = unknown>(channel: string, listener: (data: T) => void) {
  let active = true;
  const pending = listen<T>(channel, event => { if (active) listener(event.payload); });
  void pending.catch(() => { if (active) console.warn("无法接收播放器事件", channel); });
  return () => {
    active = false;
    void pending.then(unsubscribe => unsubscribe()).catch(() => {});
  };
}

// One IPC reply for a user command. Decoder events and headset commands still
// arrive independently; all observers share a single native subscription.
export function nativeTransport(): NativeAudio {
  const listeners = new Set<(state: NativeAudioState) => void>();
  let unsubscribe: (() => void) | undefined;
  let tail = Promise.resolve();
  let sequence = -1;
  const publish = (state: NativeAudioState) => {
    if (state.sequence <= sequence) return;
    sequence = state.sequence;
    for (const listener of listeners) {
      try { listener(state); } catch (error) { console.error(error); }
    }
  };
  return {
    command(payload) {
      const snapshot = payload.op === "snapshot";
      // Keep order through failures without retaining a full catalog in tail.
      const sent = tail.then(() => request<NativeAudioState | null>("audio:command",
        snapshot ? payload : { ...payload, replyOnly: true }));
      tail = sent.then(state => { if (state && !snapshot) publish(state); }, () => {});
      return sent;
    },
    onState(listener) {
      listeners.add(listener);
      unsubscribe ??= subscribe("audio:state", state => publish(state as NativeAudioState));
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          unsubscribe?.();
          unsubscribe = undefined;
        }
      };
    },
  };
}

// Serialize non-native saves with subsequent reads, including a quick stop
// and reopen. The native player writes on its existing ordered command path.
export function queueHistoryTransport(): import("../../shared/queueHistory").QueueHistory {
  let tail: Promise<void> = Promise.resolve();
  function dispatch<T>(args: object) {
    const pending = tail.then(() => request<T>("playback:queueHistory", args));
    tail = pending.then(() => {}, () => {});
    return pending;
  }
  return {
    read: (workId, headOnly) => dispatch({ op: "read", workId, headOnly }),
    save: (workId, scope, cursor, order, migrate = false) =>
      dispatch({ op: "save", workId, scope, ...cursor, order, import: migrate }),
    forget: (workId, scope) => dispatch({ op: "forget", workId, scope }),
  };
}
