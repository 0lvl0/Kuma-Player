export interface PlaybackSnapshot {
  generation: number;
  queueLength: number;
  queueIndex: number;
  repeatMode: "off" | "one" | "all";
}

export interface PlaybackPlan {
  generation: number;
  previousIndex: number | null;
  nextIndex: number | null;
  advanceIndex: number | null;
  loopCurrent: boolean;
  restartOnAdvance: boolean;
}

export type PlaybackEvent = "offline" | "online" | "network-change" | "resumed"
  | "gateway-restarted" | "gateway-failed" | "interrupted" | "interruption-ended"
  | "headphones-removed" | "audio-reset" | "stalled" | "network-error" | "decode-error"
  | "source-error" | "retry" | "retry-failed" | "recovered" | "memory-warning";

export interface PlaybackIncident {
  id: number;
  at: number;
  kind: PlaybackEvent | "upstream" | "gateway";
  code: number;
  count: number;
}

/** Counts and payload bytes at the time of a manual diagnostic read. */
export interface PlaybackResources {
  nativeRoutes: number;
  remoteRoutes: number;
  remoteRouteBytes: number;
  remoteRouteLimit: number;
  remoteRouteByteLimit: number;
  thumbnailCount: number;
  thumbnailBytes: number;
  thumbnailByteLimit: number;
  activeDownloads: number;
  activeDownloadBufferBytes?: number;
  activeDownloadBufferByteLimit?: number;
  activeTransfers?: number;
  transferLimit?: number;
  prefetchActive: number;
  fullQueues?: number;
  queueEdits?: number;
  backgroundTicks?: number;
}
