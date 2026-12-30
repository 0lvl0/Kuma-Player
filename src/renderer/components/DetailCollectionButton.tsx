import { Check, ListPlus, MusicNotes, Plus, X } from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ModalDialog } from "./ModalDialog";
import type { CollectionSummary, WorkSummary } from "./types";
import "./detail-collection.css";

export type CollectionTarget = { collectionId: number } | { newName: string };
const addLabel = "添加到 Kuma 播放列表";

interface Props {
  work: WorkSummary;
  collections: CollectionSummary[];
  onAdd: (target: CollectionTarget, work: WorkSummary) => Promise<void>;
}

export function DetailCollectionButton(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="work-detail-tool-action work-detail-collection-button" data-context-action="add"
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <ListPlus aria-hidden="true" size={19} weight="bold" />{addLabel}
    </button>
    {open && createPortal(<CollectionPicker {...props} close={() => setOpen(false)} />, document.body)}
  </>;
}

function CollectionPicker({ work, collections, onAdd, close }: Props & { close: () => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const title = work.title || work.rjCode || work.externalId || "未命名作品";
  const trimmed = name.trim();

  async function save(target: CollectionTarget) {
    if (saving) return;
    if ("newName" in target && collections.some(list => list.name === target.newName)) {
      setError("已有同名列表，请直接选择。");
      field.current?.focus();
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onAdd(target, work);
      close();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "添加到 Kuma 播放列表失败，请重试。");
      setSaving(false);
    }
  }

  return <ModalDialog titleId={id} descriptionId={id + "-work"} className="detail-collection-dialog"
    initialFocusRef={collections.length === 0 ? field : undefined} onClose={() => { if (!saving) close(); }}>
    <header>
      <h3 id={id}>{addLabel}</h3>
      <button type="button" aria-label="关闭列表选择" onClick={close} disabled={saving}><X size={18} /></button>
    </header>
    <p className="dialog-description" id={id + "-work"} title={title}>{title}</p>
    {collections.length > 0 && <div className="detail-collection-choices" aria-busy={saving}>
      {collections.map(list => {
        const added = list.workIds.includes(work.id);
        return <button key={list.id} type="button" disabled={added || saving}
          aria-label={added ? `已加入 ${list.name}` : `加入 ${list.name}`}
          onClick={() => void save({collectionId: list.id})}>
          <MusicNotes aria-hidden="true" size={18} />
          <span title={list.name}>{list.name}</span>
          {added ? <><small>已加入</small><Check weight="bold" size={16} /></> : <Plus size={16} />}
        </button>;
      })}
    </div>}
    <form onSubmit={event => {
      event.preventDefault();
      if (trimmed) void save({newName: trimmed});
    }}>
      <input ref={field} aria-label="新列表名称" placeholder="新列表名称" value={name}
        onChange={event => { setName(event.target.value); setError(""); }} disabled={saving} />
      <button type="submit" disabled={!trimmed || saving}>新建并添加</button>
    </form>
    {error && <p role="alert">{error}</p>}
  </ModalDialog>;
}
