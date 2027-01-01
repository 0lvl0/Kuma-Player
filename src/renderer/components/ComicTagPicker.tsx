import { Check, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ComicPaging } from "../hooks/usePagedVoiceComics";
import { ModalDialog } from "./ModalDialog";
import "./kikoeru-tag-picker.css";

export function ComicTagPicker({ paging }: { paging: ComicPaging }) {
  const [search, setSearch] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const keyword = search.trim().toLocaleLowerCase("zh-CN");
  const visible = paging.tags.filter(tag => tag.name.includes(keyword) || tag.label.toLocaleLowerCase("zh-CN").includes(keyword));
  const close = () => paging.setTagsOpen(false);
  return createPortal(<ModalDialog titleId="comic-tags-title" className="fs-tag-dialog" initialFocusRef={window.dlsitePlayer?.isMobile ? undefined : input} onClose={close}>
    <div className="fs-tag-heading">
      <h2 id="comic-tags-title">筛选漫画标签</h2>
      <button type="button" aria-label="关闭标签筛选" onClick={close}><X size={18} /></button>
    </div>
    <div className="fs-tag-tools">
      <div className="fs-tag-search">
        <MagnifyingGlass size={17} aria-hidden="true" />
        <input ref={input} type="search" aria-label="搜索漫画标签" placeholder="搜索标签" value={search}
          onKeyDown={event => { if (event.nativeEvent.isComposing) event.stopPropagation(); }}
          onChange={event => setSearch(event.target.value)} />
      </div>
      {paging.filters.tag && <button type="button" className="library-header-action"
        onClick={() => { paging.change({ tag: null }); close(); }}>清除标签</button>}
    </div>
    {paging.tagsOffline ? <div className="fs-tag-empty" role="status">网络已断开，联网后自动读取标签。</div>
      : paging.tagsError ? <div className="fs-tag-error" role="alert">
      标签加载失败。<button type="button" onClick={paging.retryTags}>重试</button>
    </div> : <div className="fs-tag-grid" key={keyword}>
      {visible.map(({ name, label, count }) => {
        const selected = name === paging.filters.tag?.trim().toLocaleLowerCase("zh-CN");
        return <div key={name} className="fs-tag-item" data-selected={selected || undefined}>
          <button type="button" aria-label={`筛选 ${label}`} aria-pressed={selected} title={`${label} · ${count} 部作品`}
            onClick={() => { paging.change({tag: selected ? null : name}); close(); }}>
            {selected && <Check size={14} weight="bold" />}<span>{label}</span><small>{count}</small>
          </button>
        </div>;
      })}
      {!visible.length && <div className="fs-tag-empty" role="status">
        {paging.tagsLoading ? "正在读取全库标签…" : keyword ? "没有找到匹配的标签" : "当前资料库暂无标签"}
      </div>}
    </div>}
  </ModalDialog>, document.body);
}
