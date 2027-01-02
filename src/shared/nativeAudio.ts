import type { PlaybackSnapshot } from "./playbackRuntime.js";

export type NativePhase = "loading" | "waiting" | "playing" | "paused" | "ended" | "stopped" | "error" | "web";
export type AudioError = "network" | "permission" | "unsupported" | "decode" | "other";
export interface NativeAudioState {
  revision: number;
  sequence: number;
  id: number;
  serial: number;
  index: number;
  queueLength: number;
  phase: NativePhase;
  autoplay: boolean;
  positionMs: number;
  durationMs: number | null;
  bufferedMs?: number;
  /** The current decoder opened an explicit offline copy of an online track. */
  offline?: boolean;
  volume: number;
  canNext: boolean;
  canPrevious: boolean;
  code?: AudioError;
  /** A new system control or interruption, never an acknowledgement of our UI. */
  remoteControl?: boolean;
  progressWorkId?: string;
  progress?: number;
  // Only requested when the WebView is recreated around a running process.
  pausedAfterStart?: boolean;
  temporary?: boolean;
  fromFileTree?: boolean;
  oneOffIndex?: number;
  catalog?: [workId: string, relativePath: string, type?: QueueTrack["type"], mediaId?: string | null, occurrence?: number][];
  repeatMode?: PlaybackSnapshot["repeatMode"];
}
export interface QueueTrack {
  occurrence?: number;
  workId: string;
  mediaId?: string;
  url: string;
  relativePath: string;
  type: "audio" | "video";
  sizeBytes?: number;
  title: string;
  artist: string;
  album: string;
  artwork?: string | null;
}
// Only full queue snapshots can refer to an earlier complete row. Retain the
// work ID on every row so the host can reject an accidental cross-work link.
export type QueueRow = QueueTrack | (Omit<QueueTrack, "artist" | "album" | "artwork"> & { workRef: number });
interface QueueSnapshot {
  history?: import("./queueHistory").NativeHistory;
  revision: number;
  index: number;
  repeatMode: PlaybackSnapshot["repeatMode"];
  tracks: QueueRow[];
}
// Positions are relative to baseRevision, never to the WebView's playhead.
export type QueueEdit =
  | { order?: number[] }
  | { retain: number[] }
  | { move: [from: number, to: number] }
  | { splice: { at: number; remove: number; insert: QueueTrack[] } }
  | { refresh: [index: number, track: QueueTrack][] };
export type AudioControl =
  | { op: "play"; preferOffline?: boolean }
  | { op: "pause" | "toggle" | "previous" | "next" | "stop" | "recover" }
  | { op: "seek"; positionMs: number }
  | { op: "volume"; volume: number }
  | { op: "select"; index: number };

export type NativeRequest =
  | (QueueSnapshot & { op: "set"; volume: number; autoplay: boolean })
  | (QueueSnapshot & { op: "update" })
  | ({ op: "edit"; history?: import("./queueHistory").NativeHistory; baseRevision: number; revision: number; repeatMode: PlaybackSnapshot["repeatMode"] } & QueueEdit)
  | ({ revision: number } & AudioControl)
  | { op: "snapshot"; catalog?: boolean };
export interface NativeAudio {
  command(request: NativeRequest): Promise<NativeAudioState | null>;
  onState(listener: (event: NativeAudioState) => void): () => void;
}
