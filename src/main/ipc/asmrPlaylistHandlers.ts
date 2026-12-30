import { z } from "zod";
import type {
  AsmrMembershipChange, AsmrMembershipPayload, AsmrPlaylistMembership,
  AsmrPlaylistPayload, AsmrPlaylistsSnapshot, AsmrPlaylistWorksPayload,
} from "../../shared/asmrPlaylists.js";
import type { KikoeruAccountSummary, KikoeruWorksPage } from "../../shared/kikoeru.js";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider.js";
import type { LibraryRootSummary } from "../../shared/types.js";
import { fetchAsmrMemberships, fetchAsmrPlaylists, fetchAsmrPlaylistWorks, setAsmrMembership, verifyAsmrAccount } from "../library/asmrPlaylists.js";
import { KikoeruIpcError, normalizeKikoeruServerUrl } from "./kikoeruHandlers.js";

const payloadSchema = z.object({ rootId: z.number().int().positive(), username: z.string().trim().min(1).max(256) });
const worksPayloadSchema = payloadSchema.extend({
  playlistId: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
  page: z.number().int().positive().max(100_000).default(1),
  pageSize: z.number().int().positive().max(96).default(48),
});
const membershipPayloadSchema = payloadSchema.extend({ workId: z.number().int().positive() });
const membershipChangeSchema = membershipPayloadSchema.extend({
  playlistId: worksPayloadSchema.shape.playlistId,
  included: z.boolean(),
});
const snapshotSchema = z.object({
  username: z.string(),
  syncedAt: z.string().nullable(),
  playlists: z.array(z.object({
    id: z.string(), name: z.string(), description: z.string().nullable(),
    workCount: z.number().int().nonnegative(), owned: z.boolean(), liked: z.boolean(),
  })),
});

interface AsmrPlaylistHandlersOptions {
  roots: { getById(id: number): LibraryRootSummary | null };
  settings: { get<T>(key: string): T | null; set(key: string, value: unknown): void };
  accounts: () => KikoeruAccountSummary[];
  fetchImpl?: typeof fetch;
  ensureSession?: (url: string) => Promise<void>;
  now?: () => Date;
}

/** Mirror-independent cache identity. Passwords and access tokens never enter this cache. */
export function asmrPlaylistCacheKey(username: string): string {
  return `asmr.playlists.v1:${encodeURIComponent(username)}`;
}

export function createAsmrPlaylistHandlers({ roots, settings, accounts, fetchImpl, ensureSession, now = () => new Date() }: AsmrPlaylistHandlersOptions) {
  const syncVersions = new Map<string, number>();

  function resolve(payload: AsmrPlaylistPayload): { root: LibraryRootSummary; username: string } {
    const parsed = payloadSchema.safeParse(payload);
    if (!parsed.success) throw new KikoeruIpcError("incompatible", "ASMR.ONE 播放列表参数无效。");
    const { rootId, username } = parsed.data;
    const root = roots.getById(rootId);
    if (!root || root.type !== "kikoeru" || root.status === "removed" || !isAsmrServerUrl(root.path)) {
      throw new KikoeruIpcError("incompatible", "请先连接 ASMR.ONE 再同步播放列表。");
    }
    const serverUrl = normalizeKikoeruServerUrl(root.path);
    if (!accounts().some((account) => account.username === username && account.serverUrl === serverUrl)) {
      throw new KikoeruIpcError("auth_required", "请先登录当前 ASMR.ONE 账号。");
    }
    return { root: { ...root, path: serverUrl }, username };
  }

  function begin(payload: AsmrPlaylistPayload) {
    const context = resolve(payload);
    const assertCurrent = () => {
      const current = resolve(payload);
      if (current.root.path !== context.root.path || current.username !== context.username) {
        throw new KikoeruIpcError("incompatible", "ASMR.ONE 节点或账号已切换，请重新打开播放列表。");
      }
    };
    const client = { fetchImpl, beforeRequest: assertCurrent };
    return { ...context, assertCurrent, client };
  }

  async function authenticate(context: ReturnType<typeof begin>) {
    await ensureSession?.(`${context.root.path}/api/auth/me`);
    context.assertCurrent();
    await verifyAsmrAccount(context.root.path, context.username, context.client);
    context.assertCurrent();
  }

  async function readMemberships(context: ReturnType<typeof begin>, workId: number) {
    const rows = await fetchAsmrMemberships(context.root.path, workId, context.client);
    context.assertCurrent();
    return rows;
  }

  return {
    get(payload: AsmrPlaylistPayload): AsmrPlaylistsSnapshot {
      const { username } = resolve(payload);
      const cached = snapshotSchema.safeParse(settings.get(asmrPlaylistCacheKey(username)));
      return cached.success && cached.data.username === username
        ? cached.data : { username, playlists: [], syncedAt: null };
    },

    async sync(payload: AsmrPlaylistPayload): Promise<AsmrPlaylistsSnapshot> {
      const context = begin(payload);
      const key = asmrPlaylistCacheKey(context.username);
      const version = (syncVersions.get(key) ?? 0) + 1;
      syncVersions.set(key, version);
      await authenticate(context);
      const playlists = await fetchAsmrPlaylists(context.root.path, context.client);
      context.assertCurrent();
      if (syncVersions.get(key) !== version) {
        throw new KikoeruIpcError("incompatible", "已有更新的播放列表同步请求，请等待完成。");
      }
      const snapshot: AsmrPlaylistsSnapshot = { username: context.username, playlists, syncedAt: now().toISOString() };
      settings.set(key, snapshot);
      return snapshot;
    },

    async memberships(payload: AsmrMembershipPayload): Promise<AsmrPlaylistMembership[]> {
      const parsed = membershipPayloadSchema.safeParse(payload);
      if (!parsed.success) throw new KikoeruIpcError("incompatible", "ASMR.ONE 作品编号无效。");
      const context = begin(parsed.data);
      await authenticate(context);
      return readMemberships(context, parsed.data.workId);
    },

    async setMembership(payload: AsmrMembershipChange): Promise<AsmrPlaylistMembership[]> {
      const parsed = membershipChangeSchema.safeParse(payload);
      if (!parsed.success) throw new KikoeruIpcError("incompatible", "ASMR.ONE 播放列表修改参数无效。");
      const { workId, playlistId, included } = parsed.data;
      const context = begin(parsed.data);
      await authenticate(context);
      // Only the site's current personal choices are writable. The directory
      // can also contain other people's playlists that the user follows.
      let rows = await readMemberships(context, workId);
      const previous = rows.find((row) => String(row.id) === playlistId);
      if (!previous) throw new KikoeruIpcError("incompatible", "该播放列表已删除或无法编辑，请刷新。");
      if (previous.included !== included) {
        await setAsmrMembership(context.root.path, workId, previous.id, included, context.client);
        rows = await readMemberships(context, workId);
      }
      const confirmed = rows.find((row) => String(row.id) === playlistId);
      if (!confirmed || confirmed.included !== included) {
        throw new KikoeruIpcError("incompatible", "ASMR.ONE 尚未确认修改，请刷新后检查。");
      }

      // A full sync started before this change must not restore the old count.
      const key = asmrPlaylistCacheKey(context.username);
      syncVersions.set(key, (syncVersions.get(key) ?? 0) + 1);
      const cached = snapshotSchema.safeParse(settings.get(key));
      if (cached.success && cached.data.username === context.username) {
        const list = cached.data.playlists.find((item) => item.id === playlistId && item.owned);
        if (list) {
          list.workCount = confirmed.workCount ?? Math.max(0, list.workCount + Number(included) - Number(previous.included));
          settings.set(key, cached.data);
        }
      }
      return rows;
    },

    async works(payload: AsmrPlaylistWorksPayload): Promise<KikoeruWorksPage> {
      const parsed = worksPayloadSchema.safeParse(payload);
      if (!parsed.success) throw new KikoeruIpcError("incompatible", "ASMR.ONE 播放列表作品参数无效。");
      const context = begin(parsed.data);
      await authenticate(context);
      const result = await fetchAsmrPlaylistWorks(context.root.path, {
        playlistId: parsed.data.playlistId,
        page: parsed.data.page,
        pageSize: parsed.data.pageSize,
        sourceKey: `root-${context.root.id}`,
      }, context.client);
      context.assertCurrent();
      return result;
    },
  };
}
