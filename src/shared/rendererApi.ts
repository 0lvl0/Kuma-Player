import type { IpcEventChannel, IpcInvokeChannel } from "../main/ipc/channels.js";
import type { ResolveMediaCachePayload } from "./mediaCache.js";
import type { PlaybackEvent, PlaybackIncident, PlaybackPlan, PlaybackResources, PlaybackSnapshot } from "./playbackRuntime.js";
import type { NativeAudio } from "./nativeAudio.js";

export type SleepTimer = { track?: false; deadline: number; minutes: number }
  | { track: true; id?: number };
export type SleepChoice = number | "track" | null;
export type ImportAction = "hide" | "restore" | "delete" | "forget";

export type UpdateChannel = "stable" | "beta";
export type UpdateRelease = { version: string; build: number; notes: string; date?: string; cached?: boolean };
export type UpdateTarget = Pick<UpdateRelease, "version" | "build">;
export type UpdateProgress = { downloaded: number; total: number | null };
export interface AppUpdates {
  allowAutomaticCheck?: boolean;
  onResume?(listener: () => void): () => void;
  currentVersion(): Promise<{ version: string; build: string }>;
  cancelCheck(channel: UpdateChannel): Promise<null>;
  hasBetaCode(): Promise<boolean>;
  check(channel: UpdateChannel, code?: string): Promise<UpdateRelease | null>;
  open(channel: UpdateChannel, target: UpdateTarget): Promise<null>;
  /** A null installer can only open a verified release page. */
  installer: null | {
    kind: "desktop" | "android";
    download(channel: UpdateChannel, target: UpdateTarget): Promise<{ retained: boolean } | null>;
    cancel(channel: UpdateChannel): Promise<null>;
    install(channel: UpdateChannel, target: UpdateTarget): Promise<"permission" | "opened" | null>;
    onProgress(listener: (value: UpdateProgress) => void): () => void;
  };
}

/** Tauri 宿主与渲染层共享的受限接口。 */
export interface RendererApi {
  invoke: <T>(channel: IpcInvokeChannel, payload?: unknown) => Promise<T>;
  on: (channel: IpcEventChannel, listener: (payload: unknown) => void) => () => void;
  /** 宿主平台。无宿主的界面预览可省略。 */
  platform?: string;
  isTauri?: boolean;
  appUpdates?: AppUpdates;
  openReleases?: () => Promise<null>;
  setWindowAppearance?: (appearance: import("./appearance.js").Appearance) => Promise<void>;
  setVideoStatusBarHidden?: (hidden: boolean) => void;
  onAppearanceChange?: (listener: (value: unknown) => void) => () => void;
  routes?: import("./serviceRoutes.js").ServiceRoutes;
  recoverGateway?: (resetRoutes?: boolean) => Promise<{ restarted: boolean }>;
  planPlayback?: (snapshot: PlaybackSnapshot) => Promise<PlaybackPlan>;
  shuffleQueue?: (input: { current: number; tracks: ([owner: number, relativePath: string] | null)[] }) => Promise<number[]>;
  prefetchAudio?: (media: ResolveMediaCachePayload | null) =>
    Promise<{ status: "ready" | "skipped" | "cancelled" | "unavailable" }>;
  readWorkImage?: (url: string) => Promise<ArrayBuffer>;
  diagnostics?: {
    resources?: () => Promise<PlaybackResources>;
    record: (event: PlaybackEvent) => Promise<void>;
    list: () => Promise<PlaybackIncident[]>;
    clear: () => Promise<void>;
  };
  isMobile?: boolean;
  manageImport?: (rootId: number, op: ImportAction, workCount?: number) => Promise<void>;
  queueHistory?: import("./queueHistory").QueueHistory;
  nativeAudio?: NativeAudio;
  sleepTimer?: {
    read: () => Promise<SleepTimer | null>;
    set: (choice: SleepChoice) => Promise<SleepTimer | null>;
    onExpired: (listener: (deadline: number) => void) => () => void;
    onTrackCleared?: (listener: (id: number) => void) => () => void;
  };
  nativeGallerySwipes?: boolean;
  onImagePan?: (listener: (phase: "start" | "move" | "end" | "cancel", distance: number) => void) => () => void;
  addCollectionWorks?: (collectionId: number, workIds: string[]) =>
    Promise<{ added: number; existing: number; failed: number }>;
  supportsMediaCache?: boolean;
  offline?: import("./offline.js").OfflineStore;
  supportsNasDownload?: boolean;
  supportsKikoeruDelete?: boolean;
  supportsVoiceComics?: boolean;
  supportsLocalComics?: boolean;
}
