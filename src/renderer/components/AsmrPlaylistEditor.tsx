import { ListPlus, SpinnerGap } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient, type QueryClient, type QueryFilters } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { channels } from "../../main/ipc/channels";
import type { AsmrPlaylistMembership } from "../../shared/asmrPlaylists";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import { ModalDialog } from "./ModalDialog";
import "./asmr-playlists.css";

export function asmrPlaylistKey(root: LibraryRootSummary, username: string) {
  return ["asmr-playlists", root.id, root.path, username] as const;
}

// First pages and inactive reads can otherwise return stale data after an edit.
// Cancellation settles a previous refresh early, so a manual sync must follow
// any replacement for the same query until the latest edit has been read.
const refreshes = new WeakMap<object, Promise<void>>();
export function refreshPlaylistReads(client: QueryClient, filters: QueryFilters) {
  const reads = new Set(client.getQueryCache().findAll(filters));
  const task: Promise<void> = client.cancelQueries(filters)
    .then(() => client.invalidateQueries({ ...filters, predicate: query => reads.has(query) }))
    .then(async () => {
      for (const read of reads) {
        const latest = refreshes.get(read);
        if (latest === task) refreshes.delete(read);
        else if (latest) await latest;
      }
    });
  for (const read of reads) refreshes.set(read, task);
  return task;
}

type Target = { workId: number; title: string };
const Editor = createContext<{ rootId: number; open: (target: Target) => void } | null>(null);

type Edit = { playlistId: string; name: string; included: boolean; checking?: boolean; unconfirmed?: boolean };
type EditState = {
  pending: Map<string, Edit>;
  failures: Map<string, { name: string; error: unknown }>;
  writing?: string;
  saved?: Edit;
};

// An open dialog and its in-flight mutation share the same draft, even if the
// dialog is closed and reopened before the first write has finished.
function createDraft() {
  let state: EditState = { pending: new Map(), failures: new Map() };
  const listeners = new Set<() => void>();
  return {
    sending: false,
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(patch: Partial<EditState>) {
      state = { ...state, ...patch };
      listeners.forEach(listener => listener());
    },
  };
}

type Scope = { id: number; active: Map<number, ReturnType<typeof createDraft>> };
let nextSession = 0;
const maxCachedWorks = 16;

// Keep the dialog outside the card tree. Removing the last work can unmount
// its card while the listener is still choosing other destinations.
export function AsmrPlaylistEditor({ root, username, onLogin, onBackgroundError, children }: {
  root: LibraryRootSummary | null; username: string | null; onLogin: () => void; children: ReactNode;
  onBackgroundError?: (message: string) => void;
}) {
  // A return to the same account is a new session. Late saves from the old
  // dialog must not publish private titles or refresh the new session.
  const scope = useMemo<Scope>(() => ({ id: ++nextSession, active: new Map() }), [root?.id, root?.path, username]);
  const [target, setTarget] = useState<(Target & { scope: Scope }) | null>(null);
  const owner = useRef<{ scope: Scope; target: Target | null; onBackgroundError?: (message: string) => void } | null>(null);
  useLayoutEffect(() => {
    owner.current = { scope, target, onBackgroundError };
    return () => { owner.current = null; };
  }, [scope, target, onBackgroundError]);
  if (target && target.scope !== scope) setTarget(null);
  const editor = useMemo(() => root && ({
    rootId: root.id, open: (item: Target) => setTarget({ ...item, scope }),
  }), [root, scope]);
  return <Editor.Provider value={editor}>
    {children}
    {root && target?.scope === scope && <MembershipDialog key={target.workId} root={root} username={username} target={target}
      isCurrent={() => owner.current?.scope === scope}
      onBackgroundError={message => {
        if (owner.current?.scope === scope && owner.current.target?.workId !== target.workId) owner.current.onBackgroundError?.(message);
      }}
      onClose={() => setTarget(null)} onLogin={() => { setTarget(null); onLogin(); }} />}
  </Editor.Provider>;
}

export function useAsmrPlaylistAction(work: LibraryWorkSummary) {
  const editor = useContext(Editor);
  if (!editor || work.sourceType !== "kikoeru") return null;
  // Never infer a write target from a display RJ code or another server's ID.
  const match = /^kikoeru:root-(\d+):([1-9]\d*)$/.exec(work.id);
  if (!match || Number(match[1]) !== editor.rootId || !Number.isSafeInteger(Number(match[2]))) return null;
  const title = work.title || work.rjCode || match[2];
  return { title, open: () => editor.open({ workId: Number(match[2]), title }) };
}

export function AsmrPlaylistButton({ work, placement }: {
  work: LibraryWorkSummary; placement: "card" | "detail";
}) {
  const action = useAsmrPlaylistAction(work);
  if (!action) return null;
  const label = "加入 ASMR.ONE 播放列表";
  const style = { card: "asmr-card-add", detail: "work-detail-tool-action" };
  return <button type="button" className={style[placement]} data-context-action="asmr" title={placement === "card" && window.dlsitePlayer?.isTauri ? undefined : label} aria-haspopup="dialog"
    aria-label={placement === "card" ? `将 ${action.title} 加入 ASMR.ONE 播放列表` : label}
    onClick={action.open}>
    <ListPlus aria-hidden="true" size={20} weight="bold" />{placement === "detail" && (window.dlsitePlayer?.isTauri ? "ASMR.ONE 列表" : "加入列表")}
  </button>;
}

const timedOut = (error: unknown) => /超时|timed?\s*out|HTTP\s*(?:408|504|522|524)\b/iu.test(String(error));
const errorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^.*?KIKOERU_ERROR:\w+:\s*/, "");

function MembershipDialog({ root, username, target, isCurrent, onBackgroundError, onClose, onLogin }: {
  root: LibraryRootSummary; username: string | null; target: Target & { scope: Scope }; onClose: () => void; onLogin: () => void;
  isCurrent: () => boolean; onBackgroundError: (message: string) => void;
}) {
  const client = useQueryClient();
  const key = asmrPlaylistKey(root, username ?? "");
  const { workId, scope } = target;
  const membershipKey = [...key, "memberships", workId, scope.id];
  const payload = { rootId: root.id, username, workId };
  const [draft] = useState(() => scope.active.get(workId) ?? createDraft());
  const { pending, failures, saved } = useSyncExternalStore(draft.subscribe, draft.read);
  const saving = pending.size > 0;
  const checking = saving && Array.from(pending.values()).every(edit => edit.checking);
  const readRows = () => api.invoke<AsmrPlaylistMembership[]>(channels.asmrPlaylistsMemberships, payload);
  const choices = useQuery({
    queryKey: membershipKey, queryFn: readRows, retry: false, networkMode: "always",
    staleTime: 10_000, gcTime: 5 * 60_000, enabled: Boolean(username), refetchOnMount: !saving,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  useEffect(() => {
    // Limit retained work lists, leaving live reads for the current dialog
    // and in-flight edits alone. The cache also expires after five idle minutes.
    const cache = client.getQueryCache();
    const idle = cache.findAll({ queryKey: [...key, "memberships"], type: "inactive" })
      .filter(query => !client.isMutating({ mutationKey: query.queryKey }))
      .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
    for (const query of idle.slice(maxCachedWorks - 1)) cache.remove(query);
  }, [client, scope, workId]);

  function settle(edit: Edit, error?: unknown) {
    const { playlistId, name, included } = edit;
    const state = draft.read();
    const pending = new Map(state.pending);
    const failures = new Map(state.failures);
    // A reversal made during this write stays queued behind earlier edits.
    const queued = pending.get(playlistId);
    if (queued?.included === included) {
      pending.delete(playlistId);
      if (error) {
        failures.set(playlistId, { name, error });
        const action = `将「${target.title}」${included ? "加入" : "移出"}「${name}」`;
        onBackgroundError(timedOut(error)
          ? `ASMR.ONE 未能确认是否已${action}，请重新打开播放列表核对。`
          : `ASMR.ONE 同步失败，未能${action}。${errorMessage(error)}`);
      }
    } else if (queued && error && timedOut(error)) {
      pending.set(playlistId, { ...queued, unconfirmed: true });
    }
    // A later successful row also updates this shared query. Unresolved
    // changes still require a fresh read the next time the dialog opens.
    if (failures.size) void client.invalidateQueries({ queryKey: membershipKey, refetchType: "none" });
    draft.update({ pending, failures, writing: edit.checking ? state.writing : undefined, saved: error ? undefined : edit });
  }

  async function confirm(edit: Edit, error: unknown) {
    // The POST may have succeeded. Read once without replaying it or blocking
    // other edits. Only the affected row can be updated by this older read.
    const { playlistId } = edit;
    const check = { ...edit, checking: true };
    draft.update({ pending: new Map(draft.read().pending).set(playlistId, check), writing: undefined });
    const before = client.getQueryData<AsmrPlaylistMembership[]>(membershipKey)?.find(row => String(row.id) === playlistId);
    const rows = await readRows().catch(() => undefined);
    if (!isCurrent() || draft.read().pending.get(playlistId) !== check) return;
    const latest = client.getQueryData<AsmrPlaylistMembership[]>(membershipKey)?.find(row => String(row.id) === playlistId);
    // A changed count or name alone does not supersede a membership check.
    const result = latest?.included !== before?.included ? latest : rows?.find(row => String(row.id) === playlistId);
    if (result && result !== latest) client.setQueryData<AsmrPlaylistMembership[]>(membershipKey, previous =>
      previous?.map(row => String(row.id) === playlistId ? result : row));
    settle(check, result?.included === edit.included ? undefined : error);
  }

  const save = useMutation({
    mutationKey: membershipKey, retry: false, networkMode: "always", gcTime: 0,
    mutationFn: async () => {
      const changed = new Set<string>();
      const confirmations: Promise<void>[] = [];
      try {
        // Never let a background read started before a click replace its result.
        await client.cancelQueries({ queryKey: membershipKey });
        while (isCurrent()) {
          const edit = Array.from(draft.read().pending.values()).find(item => !item.checking);
          if (!edit) break;
          const { playlistId, included } = edit;
          draft.update({ writing: playlistId });
          changed.add(playlistId);
          try {
            const before = client.getQueryData<AsmrPlaylistMembership[]>(membershipKey);
            const rows = await api.invoke<AsmrPlaylistMembership[]>(channels.asmrPlaylistsSetMembership, {
              ...payload, playlistId, included,
            });
            if (!isCurrent()) return;
            client.setQueryData<AsmrPlaylistMembership[]>(membershipKey, current => {
              if (!current || current === before) return rows;
              // A timeout check may have confirmed another row while this
              // write was in flight. Its older snapshot must not undo that.
              const initial = new Map(before?.map(row => [String(row.id), row.included]));
              const confirmed = new Map<string, AsmrPlaylistMembership>();
              for (const row of current) {
                const id = String(row.id);
                if (id !== playlistId && initial.get(id) !== row.included) confirmed.set(id, row);
              }
              return rows.map(row => confirmed.get(String(row.id)) ?? row);
            });
            settle(edit);
          } catch (error) {
            if (!isCurrent()) return;
            if (timedOut(error) && draft.read().pending.get(playlistId)?.included === included) {
              confirmations.push(confirm(edit, error));
            } else settle(edit, error);
          }
        }
      } finally {
        draft.sending = false;
        if (confirmations.length) await Promise.all(confirmations);
        if (scope.active.get(workId) === draft && (!isCurrent() || (!draft.sending && !draft.read().pending.size))) {
          scope.active.delete(workId);
        }
        if (isCurrent() && changed.size) {
          void refreshPlaylistReads(client, { queryKey: [...key, "snapshot"] });
          for (const id of changed) void refreshPlaylistReads(client, { queryKey: [...key, "works", id] });
        }
      }
    },
  });
  function select(row: AsmrPlaylistMembership, included: boolean) {
    const playlistId = String(row.id);
    const current = draft.read();
    const pending = new Map(current.pending);
    const failures = new Map(current.failures);
    pending.delete(playlistId);
    failures.delete(playlistId);
    // A queued edit can be cancelled locally. A write already sent to the
    // server needs a subsequent absolute choice to undo it.
    // After a timeout the cached value cannot prove a reversal is redundant.
    const previous = current.pending.get(playlistId);
    const unconfirmed = previous?.checking || previous?.unconfirmed;
    if (current.writing === playlistId || unconfirmed || included !== row.included) {
      pending.set(playlistId, { playlistId, name: row.name, included, unconfirmed });
    }
    draft.update({ pending, failures, saved: undefined });
    if (pending.size && !draft.sending) {
      draft.sending = true;
      scope.active.set(workId, draft);
      save.mutate();
    }
  }
  const needsLogin = !username || [choices.error, ...Array.from(failures.values(), item => item.error)]
    .some(error => /auth_required/.test(String(error)));
  const [filter, setFilter] = useState("");
  const rows = choices.data ?? [];
  const term = rows.length > 8 ? filter.trim().toLocaleLowerCase() : "";
  const visible = rows.filter((row) => row.name.toLocaleLowerCase().includes(term));
  const hasError = choices.isError || failures.size > 0;
  return <ModalDialog titleId="asmr-editor-title" descriptionId="asmr-editor-work" className="asmr-editor" onClose={onClose}>
    <h3 id="asmr-editor-title">加入 ASMR.ONE 播放列表</h3>
    <p id="asmr-editor-work" className="dialog-description" title={target.title}>{target.title}</p>
    {needsLogin ? <p>登录 ASMR.ONE 后，即可将这部作品加入你的播放列表。</p> : <>
      {rows.length > 8 && <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)}
        aria-label="搜索我的播放列表" placeholder="搜索我的播放列表" />}
      <div className="asmr-editor-choices" aria-busy={choices.isPending}>
        {visible.map((row) => {
          const id = String(row.id);
          const edit = pending.get(id);
          const included = edit?.included ?? row.included;
          return <label key={id} data-included={included}>
            <input type="checkbox" checked={included} aria-label={row.name} aria-busy={Boolean(edit)}
              aria-invalid={failures.has(id)} onChange={event => select(row, event.currentTarget.checked)} />
            <span>{row.name}</span>
            {edit ? <SpinnerGap className="fs-spin" size={18} aria-label={edit.checking ? "正在核对" : "正在同步"} />
              : row.workCount !== null && <small>{row.workCount} 部</small>}
          </label>;
        })}
      </div>
      {(!hasError || saving) && <div className="asmr-editor-status" role="status">
        {choices.isPending ? "正在读取播放列表…" : checking ? "正在核对同步结果…" : saving
          ? pending.size > 1 ? `正在同步 ${pending.size} 个播放列表…` : "正在同步到 ASMR.ONE…"
          : choices.isFetching ? "正在更新播放列表…"
          : !rows.length ? "暂无可编辑的播放列表，请先在 ASMR.ONE 创建。"
          : !visible.length ? "没有匹配的播放列表" : saved
            ? `已${saved.included ? "加入" : "移出"}「${saved.name}」`
            : "可多选，勾选即同步，取消勾选即移出。"}
      </div>}
    </>}
    {choices.error && <p role="alert">{errorMessage(choices.error)}</p>}
    {Array.from(failures, ([id, item]) => <p key={id} role="alert">「{item.name}」{timedOut(item.error) && !needsLogin
      ? "同步超时，尚未确认修改。请重新读取播放列表核对。" : errorMessage(item.error)}</p>)}
    <div className="dialog-actions">
      {hasError && !needsLogin && <button type="button" disabled={choices.isFetching || saving} onClick={async () => {
        const before = draft.read();
        const result = await choices.refetch();
        if (result.isSuccess && draft.read() === before) draft.update({ failures: new Map(), saved: undefined });
      }}>重新读取</button>}
      <button type="button" onClick={onClose}>{needsLogin || saving ? "关闭" : "完成"}</button>
      {needsLogin && <button type="button" onClick={onLogin}>登录 ASMR.ONE</button>}
    </div>
  </ModalDialog>;
}
