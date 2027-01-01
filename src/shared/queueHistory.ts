// Stable identities only. The media gateway grants access again on playback.
export interface SavedQueue {
  track: string;
  repeatMode: "off" | "one" | "all";
  manual?: string[];
  shuffled?: string[];
}
export interface QueueHistory {
  read: (workId: string, headOnly: boolean) => Promise<{ scope: string; saved: SavedQueue | null }>;
  save: (workId: string, scope: string, cursor: Pick<SavedQueue, "track" | "repeatMode"> & { trackOnly?: true },
    order?: Pick<SavedQueue, "manual" | "shuffled">, migrate?: boolean) => Promise<boolean>;
  forget: (workId: string, scope: string) => Promise<void>;
}
export type NativeHistory =
  | { kind: "natural" | "manual" | "selection" | "fileTree" | "cursor" }
  | { kind: "oneOff"; index: number }
  | { kind: "shuffled"; manual?: string[] };
