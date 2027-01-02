import { MusicNotes, PencilSimple, Playlist, Plus } from "@phosphor-icons/react";
import { useState } from "react";
import { LibraryPageHeader, LibrarySwitcher } from "../components/LibraryPageHeader";
import type { CollectionSummary } from "../components/types";

interface MobileListsProps {
  creating: boolean;
  collections: CollectionSummary[];
  onNavigate: (view: string) => void;
  onCreate: (name: string) => Promise<boolean>;
  onManage: (collection: CollectionSummary) => void;
}

export function MobileLists({ creating, collections, onNavigate, onCreate, onManage }: MobileListsProps) {
  const [name, setName] = useState<string | null>(null);
  return (
    <section className="local-library-page mobile-lists" aria-label="自建列表">
      <LibraryPageHeader title="自建列表"
        switcher={<LibrarySwitcher group="playlists" current="collections" onNavigate={onNavigate} />}
        meta={<span>{collections.length} 个列表</span>}
        actions={<button type="button" className="mobile-list-new" aria-expanded={name !== null}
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
              if (event.key === "Escape" && !event.nativeEvent.isComposing) setName(null);
            }} />
          <button type="submit" disabled={creating || !name.trim()}>{creating ? "创建中…" : "创建"}</button>
        </form>}
      />
      <div className="local-library-body">
        {collections.length ? collections.map(collection => (
          <div className="mobile-list-row" key={collection.id}>
            <button type="button" className="mobile-list-open" onClick={() => onNavigate("collection:" + collection.id)}>
              <span className="mobile-list-icon"><MusicNotes size={24} aria-hidden="true" /></span>
              <strong dir="auto">{collection.name}</strong>
              <small>{collection.workIds.length} 部</small>
            </button>
            <button type="button" className="mobile-list-edit" aria-label={"管理" + collection.name}
              onClick={() => onManage(collection)}>
              <PencilSimple size={20} aria-hidden="true" />
            </button>
          </div>
        )) : <div className="mobile-lists-empty">
          <Playlist size={42} weight="duotone" aria-hidden="true" />
          <strong>还没有自建列表</strong>
          <span>新建列表后，可从作品详情添加作品。</span>
        </div>}
      </div>
    </section>
  );
}
