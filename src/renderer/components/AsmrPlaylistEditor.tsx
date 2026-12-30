import { ListPlus, SpinnerGap } from "@phosphor-icons/react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { channels } from "../../main/ipc/channels";
import type { AsmrPlaylistMembership } from "../../shared/asmrPlaylists";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import { ModalDialog } from "./ModalDialog";
import "./asmr-playlists.css";

export function asmrPlaylistKey(root: LibraryRootSummary, username: string) {
  return ["asmr-playlists", root.id, root.path, username] as const;
}

type Target = { workId: number; title: string };
const Editor = createContext<{ rootId: number; open: (target: Target) => void } | null>(null);

// Keep the dialog outside the card tree. Removing the last work can unmount
// its card while the listener is still choosing other destinations.
export function AsmrPlaylistEditor({ root, username, onLogin, children }: {
  root: LibraryRootSummary | null; username: string | null; onLogin: () => void; children: ReactNode;
}) {
  const [target, setTarget] = useState<(Target & { scope: string }) | null>(null);
  const scope = JSON.stringify([root?.id, root?.path, username]);
  if (target && target.scope !== scope) setTarget(null);
  const editor = useMemo(() => root && ({
    rootId: root.id, open: (item: Target) => setTarget({ ...item, scope }),
  }), [root, scope]);
  return <Editor.Provider value={editor}>
    {children}
    {root && target?.scope === scope && <MembershipDialog root={root} username={username} target={target}
      onClose={() => setTarget(null)} onLogin={() => { setTarget(null); onLogin(); }} />}
  </Editor.Provider>;
}

export function AsmrPlaylistButton({ work, placement }: {
  work: LibraryWorkSummary; placement: "card" | "detail";
}) {
  const editor = useContext(Editor);
  if (!editor || work.sourceType !== "kikoeru") return null;
  // Never infer a write target from a display RJ code or another server's ID.
  const match = /^kikoeru:root-(\d+):([1-9]\d*)$/.exec(work.id);
  if (!match || Number(match[1]) !== editor.rootId || !Number.isSafeInteger(Number(match[2]))) return null;
  const title = work.title || work.rjCode || match[2];
  const label = "加入 ASMR.ONE 播放列表";
  const style = { card: "asmr-card-add", detail: "work-detail-tool-action" };
  return <button type="button" className={style[placement]} data-context-action="asmr" title={placement === "card" && window.dlsitePlayer?.isTauri ? undefined : label} aria-haspopup="dialog"
    aria-label={placement === "card" ? `将 ${title} 加入 ASMR.ONE 播放列表` : label}
    onClick={() => editor.open({ workId: Number(match[2]), title })}>
    <ListPlus aria-hidden="true" size={20} weight="bold" />{placement === "detail" && (window.dlsitePlayer?.isTauri ? "ASMR.ONE 列表" : "加入列表")}
  </button>;
}

function MembershipDialog({ root, username, target, onClose, onLogin }: {
  root: LibraryRootSummary; username: string | null; target: Target; onClose: () => void; onLogin: () => void;
}) {
  const client = useQueryClient();
  const key = asmrPlaylistKey(root, username ?? "");
  const membershipKey = [...key, "memberships", target.workId];
  const payload = { rootId: root.id, username, workId: target.workId };
  const saving = useIsMutating({ mutationKey: membershipKey }) > 0;
  const choices = useQuery({
    queryKey: membershipKey, enabled: Boolean(username), retry: false, gcTime: 0, networkMode: "always",
    queryFn: () => api.invoke<AsmrPlaylistMembership[]>(channels.asmrPlaylistsMemberships, payload),
  });
  const change = useMutation({
    mutationKey: membershipKey, retry: false, networkMode: "always",
    mutationFn: (item: AsmrPlaylistMembership) =>
      api.invoke<AsmrPlaylistMembership[]>(channels.asmrPlaylistsSetMembership, {
        ...payload, playlistId: String(item.id), included: !item.included,
      }),
    onSuccess: async (rows) => {
      await client.cancelQueries({ queryKey: membershipKey });
      client.setQueryData(membershipKey, rows);
    },
    onSettled: (_data, error, item) => {
      // A timeout can happen after the site accepted the POST. Recheck reads only.
      if (error) void client.invalidateQueries({ queryKey: membershipKey });
      void client.invalidateQueries({ queryKey: [...key, "snapshot"] });
      void client.invalidateQueries({ queryKey: [...key, "works", String(item.id)] });
    },
  });
  const busy = saving || choices.isFetching;
  const error = choices.error ?? change.error;
  const needsLogin = !username || /auth_required/.test(String(error ?? ""));
  const [filter, setFilter] = useState("");
  const rows = choices.data ?? [];
  const term = rows.length > 8 ? filter.trim().toLocaleLowerCase() : "";
  const visible = rows.filter((row) => row.name.toLocaleLowerCase().includes(term));
  return <ModalDialog titleId="asmr-editor-title" descriptionId="asmr-editor-work" className="asmr-editor" onClose={onClose}>
    <h3 id="asmr-editor-title">加入 ASMR.ONE 播放列表</h3>
    <p id="asmr-editor-work" className="dialog-description" title={target.title}>{target.title}</p>
    {needsLogin ? <p>登录 ASMR.ONE 后，即可将这部作品加入你的播放列表。</p> : <>
      {rows.length > 8 && <input type="search" value={filter} onChange={(event) => setFilter(event.target.value)}
        aria-label="搜索我的播放列表" placeholder="搜索我的播放列表" />}
      <div className="asmr-editor-choices" aria-busy={busy}>
        {visible.map((row) => <label key={row.id} data-included={row.included}>
          <input type="checkbox" checked={row.included} aria-label={row.name}
            aria-disabled={busy || choices.isError}
            onChange={() => {
              if (!choices.isFetching && !choices.isError && !client.isMutating({ mutationKey: membershipKey })) change.mutate(row);
            }} />
          <span>{row.name}</span>
          {change.isPending && change.variables.id === row.id
            ? <SpinnerGap className="fs-spin" size={18} aria-label="正在同步" />
            : row.workCount !== null && <small>{row.workCount} 部</small>}
        </label>)}
      </div>
      {!error && <div className="asmr-editor-status" role="status">
        {choices.isPending ? "正在读取播放列表…" : saving ? "正在同步到 ASMR.ONE…"
          : !rows.length ? "暂无可编辑的播放列表，请先在 ASMR.ONE 创建。"
          : !visible.length ? "没有匹配的播放列表" : change.isSuccess
            ? `已${change.variables.included ? "移出" : "加入"}「${change.variables.name}」`
            : "可多选，勾选即同步，取消勾选即移出。"}
      </div>}
    </>}
    {error && <p role="alert">{error.message.replace(/^.*?KIKOERU_ERROR:\w+:\s*/, "")}</p>}
    <div className="dialog-actions">
      {error && !needsLogin && <button type="button" disabled={choices.isFetching} onClick={() => {
        change.reset();
        void choices.refetch();
      }}>重新读取</button>}
      <button type="button" onClick={onClose}>{needsLogin || saving ? "关闭" : "完成"}</button>
      {needsLogin && <button type="button" onClick={onLogin}>登录 ASMR.ONE</button>}
    </div>
  </ModalDialog>;
}
