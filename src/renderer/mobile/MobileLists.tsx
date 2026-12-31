import { DownloadSimple, Heart, MusicNoteSimple, PencilSimple, Playlist } from "@phosphor-icons/react";
import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "../components/ModalDialog";
import type { CollectionSummary } from "../components/types";

interface MobileListsProps {
  showOffline?: boolean;
  creating?: boolean;
  favoriteCount: number;
  collections: CollectionSummary[];
  onNavigate: (view: string) => void;
  onCreate: (name: string) => Promise<void>;
  onManage: (collection: CollectionSummary) => void;
}

export function MobileLists({ creating = false, favoriteCount, collections, onNavigate, onCreate, onManage, showOffline }: MobileListsProps) {
  const title = useId();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const close = () => setOpen(false);
  const navigate = (view: string) => {
    close();
    onNavigate(view);
  };

  return <>
    <button type="button" className="mobile-lists-button" aria-haspopup="dialog" aria-expanded={open}
      onClick={() => setOpen(true)}>
      <Playlist size={21} aria-hidden="true" />Kuma 播放列表
    </button>
    {open && createPortal(<ModalDialog titleId={title} className="mobile-menu" onClose={close}>
      <header><h2 id={title}>Kuma 播放列表</h2><button type="button" onClick={close}>完成</button></header>
      <div><button type="button" onClick={() => navigate("favorites")}>
        <Heart size={22} weight="fill" aria-hidden="true" />我喜欢的<small>{favoriteCount}</small>
      </button></div>
      {showOffline && <div><button type="button" onClick={() => navigate("offline")}>
        <DownloadSimple size={22} aria-hidden="true" />离线下载
      </button></div>}
      <form onSubmit={event => {
        event.preventDefault();
        if (creating || !name.trim()) return;
        void onCreate(name.trim());
        setName("");
        close();
      }}>
        <input placeholder="新列表名称" aria-label="新列表名称" value={name} onChange={e => setName(e.target.value)} />
        <button type="submit" disabled={creating || !name.trim()}>{creating ? "正在创建…" : "新建列表"}</button>
      </form>
      {collections.map(collection => <div key={collection.id}>
        <button type="button" onClick={() => navigate("collection:" + collection.id)}>
          <MusicNoteSimple size={22} aria-hidden="true" />{collection.name}<small>{collection.workIds.length}</small>
        </button>
        <button type="button" aria-label={"管理" + collection.name} onClick={() => { close(); onManage(collection); }}>
          <PencilSimple size={20} aria-hidden="true" />
        </button>
      </div>)}
    </ModalDialog>, document.body)}
  </>;
}
