import { MusicNotes, PencilSimple, Playlist, Plus, Trash } from "@phosphor-icons/react";
import { useState } from "react";
import { ContextMenu, menuPoint, type MenuPoint } from "../components/ContextMenu";
import { LibraryPageHeader, LibrarySwitcher } from "../components/LibraryPageHeader";
import type { CollectionSummary } from "../components/types";
import { isMobileApp } from "../hooks/useCompactMobileLayout";
import "./lists.css";

interface MobileListsProps {
  creating: boolean;
  collections: CollectionSummary[];
  onNavigate: (view: string) => void;
  onCreate: (name: string) => Promise<boolean>;
  onManage: (collection: CollectionSummary, action: "manage" | "rename" | "delete") => void;
}

export function MobileLists({ creating, collections, onNavigate, onCreate, onManage }: MobileListsProps) {
  const mobile = isMobileApp();
  const [name, setName] = useState<string | null>(null);
  const [menu, setMenu] = useState<(MenuPoint & { id: number; source: HTMLButtonElement }) | null>(null);
  const target = menu && collections.find(item => item.id === menu.id);
  function manage(action: "rename" | "delete") {
    if (!menu || !target) return;
    menu.source.focus({ preventScroll: true });
    onManage(target, action);
  }

  return (
    <section className="local-library-page mobile-lists" aria-label="自建列表">
      <LibraryPageHeader title="自建列表"
        switcher={<LibrarySwitcher group="playlists" current="collections" onNavigate={onNavigate} />}
        meta={<span>{collections.length} 个列表</span>}
        actions={<button type="button" className={mobile ? "mobile-list-new" : "library-header-action"} aria-expanded={name !== null}
          disabled={creating} onClick={() => setName(name === null ? "" : null)}>
          {name === null ? <><Plus size={18} aria-hidden="true" />新建列表</> : "取消"}
        </button>}
        search={name !== null && <form className="mobile-list-create" onSubmit={async event => {
          event.preventDefault();
          if (!creating && name.trim() && await onCreate(name.trim())) setName(null);
        }}>
          <input autoFocus aria-label="新列表名称" placeholder="新列表名称" value={name} disabled={creating}
            onChange={event => setName(event.target.value)}
            onKeyDown={event => {
              if (event.key !== "Escape") return;
              event.stopPropagation();
              if (!event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) setName(null);
            }} />
          <button type="submit" className={mobile ? undefined : "library-header-action"}
            disabled={creating || !name.trim()}>{creating ? "创建中…" : "创建"}</button>
        </form>}
      />
      <div className="local-library-body">
        {collections.length ? collections.map(collection => (
          <div className="mobile-list-row" key={collection.id} data-menu-open={menu?.id === collection.id || undefined}
            onContextMenu={mobile ? undefined : event => {
              const source = (event.target as Element).closest("button") ?? event.currentTarget.querySelector("button");
              if (source) setMenu({ ...menuPoint(event), id: collection.id, source });
            }}>
            <button type="button" className="mobile-list-open" onClick={() => onNavigate("collection:" + collection.id)}
              aria-label={mobile ? undefined : collection.name} title={mobile ? undefined : collection.name}
              aria-description={mobile ? undefined : collection.workIds.length + " 部"}>
              <span className="mobile-list-icon"><MusicNotes size={24} aria-hidden="true" /></span>
              <strong dir="auto">{collection.name}</strong>
              <small>{collection.workIds.length} 部</small>
            </button>
            <button type="button" className="mobile-list-edit" aria-label={"管理" + collection.name}
              title={mobile ? undefined : "管理" + collection.name}
              onClick={() => onManage(collection, "manage")}>
              <PencilSimple size={20} aria-hidden="true" />
            </button>
          </div>
        )) : <div className="mobile-lists-empty">
          <Playlist size={42} weight="duotone" aria-hidden="true" />
          <strong>还没有自建列表</strong>
          <span>新建列表后，可从作品详情添加作品。</span>
        </div>}
      </div>
      {menu && target && <ContextMenu point={menu} label="列表操作"
        onClose={() => setMenu(null)} onEscape={() => menu.source.focus({ preventScroll: true })}>
        <button type="button" role="menuitem" onClick={() => manage("rename")}>
          <PencilSimple size={17} aria-hidden="true" />重命名
        </button>
        <button type="button" role="menuitem" className="context-delete" onClick={() => manage("delete")}>
          <Trash size={17} aria-hidden="true" />删除列表
        </button>
      </ContextMenu>}
    </section>
  );
}
