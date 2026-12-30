export interface AsmrPlaylistSummary {
  id: string;
  name: string;
  description: string | null;
  workCount: number;
  owned: boolean;
  liked: boolean;
}

export interface AsmrPlaylistsSnapshot {
  username: string;
  playlists: AsmrPlaylistSummary[];
  syncedAt: string | null;
}

export interface AsmrPlaylistPayload {
  rootId: number;
  username: string;
}

export interface AsmrPlaylistWorksPayload extends AsmrPlaylistPayload {
  playlistId: string;
  page?: number;
  pageSize?: number;
}

export interface AsmrMembershipPayload extends AsmrPlaylistPayload {
  workId: number;
}

export interface AsmrMembershipChange extends AsmrMembershipPayload {
  playlistId: string;
  included: boolean;
}

export interface AsmrPlaylistMembership {
  id: string | number;
  name: string;
  workCount: number | null;
  included: boolean;
}
