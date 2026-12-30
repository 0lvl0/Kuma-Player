import { Check, Heart, MagnifyingGlass, Tag, X } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { channels } from "../../main/ipc/channels";
import type { KikoeruTag } from "../../shared/kikoeru";
import type { LibraryRootSummary } from "../../shared/types";
import { api } from "../api/client";
import { favoriteTagIds, importTagLikes, legacyTagLikes, readTagFavorites, saveTagFavorites, setTagFavorite } from "../tagFavorites";
import { ModalDialog } from "./ModalDialog";
import "./kikoeru-tag-picker.css";

interface PickerProps {
  root: LibraryRootSummary;
  otherRoot?: LibraryRootSummary | null;
  activeTags: KikoeruTag[];
  onApply: (tags: KikoeruTag[]) => void;
}

export function KikoeruTagPicker(props: PickerProps) {
  const [open, setOpen] = useState(false);
  const count = props.activeTags.length;
  return <>
    <button type="button" className="library-header-action fs-tag-trigger" aria-haspopup="dialog"
      aria-expanded={open} data-filtered={count > 0 || undefined} onClick={() => setOpen(true)}>
      <Tag size={16} aria-hidden="true" weight={count ? "fill" : "regular"} />
      标签{count > 0 && <span>{count}</span>}
    </button>
    {open && createPortal(<TagDialog {...props} onClose={() => setOpen(false)} />, document.body)}
  </>;
}

function useTagDirectory(root?: LibraryRootSummary | null) {
  return useQuery({
    queryKey: ["kikoeru", root?.id, root?.path, "tags"],
    queryFn: () => api.invoke<KikoeruTag[]>(channels.kikoeruListTags, { rootId: root!.id }),
    enabled: Boolean(root), retry: false, staleTime: 60_000, networkMode: "always",
  });
}

function TagDialog({ root, otherRoot, activeTags, onApply, onClose }: PickerProps & { onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"全部" | "喜欢" | "已选">("全部");
  const [selected, setSelected] = useState(activeTags);
  const [favorites, setFavorites] = useState(readTagFavorites);
  const [saveError, setSaveError] = useState(false);
  const directory = useTagDirectory(root);
  const legacy = useMemo(() => legacyTagLikes(root.path, favorites), [root.path, favorites]);
  const otherLegacy = useMemo(() => otherRoot && legacyTagLikes(otherRoot.path, favorites), [otherRoot, favorites]);
  const otherDirectory = useTagDirectory(otherLegacy ? otherRoot : null);
  useEffect(() => {
    const current = importTagLikes(favorites, legacy, directory.data);
    const next = importTagLikes(current, otherLegacy ?? undefined, otherDirectory.data);
    if (next !== favorites) persist(next);
  }, [favorites, legacy, otherLegacy, directory.data, otherDirectory.data]);

  const tags = directory.data ?? [];
  const likedIds = useMemo(() => favoriteTagIds(favorites, tags), [favorites, tags]);
  const liked = tags.filter(tag => likedIds.has(tag.id));
  const byId = useMemo(() => new Map(tags.map(tag => [tag.id, tag])), [tags]);
  const selectedTags = selected.map(tag => byId.get(tag.id) ?? tag);
  const groups = { 全部: tags, 喜欢: liked, 已选: selectedTags };
  const keyword = query.trim().toLowerCase();
  const visible = groups[scope].filter(tag => tag.name.toLowerCase().includes(keyword));
  const selectedIds = new Set(selected.map(tag => tag.id));

  function persist(next: typeof favorites) {
    try {
      saveTagFavorites(next);
      setFavorites(next);
      setSaveError(false);
    } catch {
      setSaveError(true);
    }
  }

  function apply() {
    if (selected.length !== activeTags.length || activeTags.some(tag => !selectedIds.has(tag.id))) {
      onApply(selectedTags);
    }
    onClose();
  }

  return <ModalDialog className="fs-tag-dialog" titleId="tag-picker-title" initialFocusRef={window.dlsitePlayer?.isMobile ? undefined : input} onClose={onClose}>
    <div className="fs-tag-heading">
      <h2 id="tag-picker-title">筛选标签</h2>
      <button type="button" aria-label="关闭标签筛选" onClick={onClose}><X size={18} /></button>
    </div>
    <div className="fs-tag-tools">
      <div className="fs-tag-search">
        <MagnifyingGlass size={17} aria-hidden="true" />
        <input type="search" aria-label="搜索标签" placeholder="搜索标签" ref={input} value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === "Escape" && event.nativeEvent.isComposing) event.stopPropagation();
          }} />
      </div>
      <div className="fs-tag-scopes" role="group" aria-label="标签范围">
        {(["全部", "喜欢", "已选"] as const).map(group => (
          <button type="button" key={group} aria-pressed={scope === group}
            onClick={() => { setScope(group); setQuery(""); }}>
            {group}<span>{groups[group].length}</span>
          </button>
        ))}
      </div>
    </div>
    {directory.isError && <div role="alert" className="fs-tag-error">
      {directory.data ? "标签更新失败，正在显示上次的标签。" : "无法加载标签，请检查服务器连接。"}
      <button type="button" onClick={() => void directory.refetch()}>重试</button>
    </div>}
    {saveError && <div role="alert" className="fs-tag-error">无法保存喜欢的标签，请重试。</div>}
    <div className="fs-tag-grid" key={scope + keyword}>
      {visible.map(tag => {
        const checked = selectedIds.has(tag.id);
        const favorite = likedIds.has(tag.id);
        const favoriteAction = `${favorite ? "取消喜欢" : "喜欢"} ${tag.name}`;
        return <div key={tag.id} className="fs-tag-item" data-selected={checked || undefined} data-liked={favorite || undefined}>
          <button type="button" aria-pressed={checked} aria-label={`筛选 ${tag.name}`}
            title={tag.count === undefined ? tag.name : `${tag.name} · ${tag.count} 部作品`}
            onClick={() => setSelected(checked ? selected.filter(item => item.id !== tag.id) : [...selected, tag])}>
            {checked && <Check size={14} weight="bold" aria-hidden="true" />}
            <span>{tag.name}</span>
            {tag.count !== undefined && <small>{tag.count.toLocaleString("zh-CN")}</small>}
          </button>
          <button type="button" className="fs-tag-heart" aria-pressed={favorite} aria-label={favoriteAction}
            title={favoriteAction} onClick={() => persist(setTagFavorite(favorites, tag, !favorite))}>
            <Heart size={16} weight={favorite ? "fill" : "regular"} aria-hidden="true" />
          </button>
        </div>;
      })}
      {!visible.length && !directory.isError && <div className="fs-tag-empty" role="status">
        {directory.isPending ? "正在加载标签…" : keyword ? "没有找到匹配的标签"
          : scope === "喜欢" ? "点标签旁的爱心，就可以在这里找到它。" : scope === "已选" ? "还没有选中标签" : "作品库中还没有标签"}
      </div>}
    </div>
    <div className="dialog-actions">
      <span>作品需同时包含所有已选标签</span>
      <button type="button" disabled={!selected.length} onClick={() => setSelected([])}>清空已选</button>
      <button type="button" onClick={apply}>应用筛选{selected.length > 0 && ` (${selected.length})`}</button>
    </div>
  </ModalDialog>;
}
