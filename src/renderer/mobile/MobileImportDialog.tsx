import { useState } from "react";
import { CaretRight, Files, FolderOpen, X } from "@phosphor-icons/react";
import { ModalDialog } from "../components/ModalDialog";

export function MobileImportDialog({ onClose, onPick }: {
  onClose: () => void;
  onPick: (mode: "folder" | "files", title?: string) => void;
}) {
  const [files, setFiles] = useState(false);
  const [name, setName] = useState("");
  const title = name.trim();
  const error = title === "." || title === ".." || /[/\\\p{Cc}]/u.test(title)
    ? "请换一个作品名，不能包含斜杠、反斜杠或控制字符。"
    : new TextEncoder().encode(title).length > 255 ? "作品名过长，请缩短后再选择文件。" : "";

  return <ModalDialog key={files ? "files" : "choose"} className="import-dialog mobile-import"
    titleId="mobile-import-title" onClose={onClose}>
    <header>
      <h3 id="mobile-import-title">{files ? "导入文件" : "导入一部作品"}</h3>
      <button type="button" aria-label="取消导入" onClick={onClose}><X size={20} aria-hidden="true" /></button>
    </header>
    {files ? <>
      <p className="dialog-description" id="mobile-import-hint">可同时选择音轨、封面和字幕。作品名留空时，使用首个音频或视频的文件名。</p>
      <input aria-label="作品名" placeholder="作品名（选填）" value={name} enterKeyHint="next"
        aria-invalid={!!error} aria-describedby={error ? "mobile-import-error" : "mobile-import-hint"}
        onChange={event => setName(event.target.value)}
        onKeyDown={event => {
          if (event.key === "Enter" && !error && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
            event.preventDefault();
            onPick("files", title || undefined);
          }
        }} />
      {error && <p id="mobile-import-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" onClick={() => setFiles(false)}>返回</button>
        <button type="button" disabled={!!error} onClick={() => onPick("files", title || undefined)}>选择文件</button>
      </div>
    </> : <>
      <button type="button" className="mobile-import-option" aria-label="导入文件夹"
        aria-describedby="folder-hint" onClick={() => onPick("folder")}>
        <FolderOpen size={25} weight="duotone" aria-hidden="true" />
        <span><strong>导入文件夹</strong><small id="folder-hint">按文件夹命名，保留子目录</small></span>
        <CaretRight size={16} aria-hidden="true" />
      </button>
      <button type="button" className="mobile-import-option" aria-label="导入文件"
        aria-describedby="files-hint" onClick={() => setFiles(true)}>
        <Files size={25} weight="duotone" aria-hidden="true" />
        <span><strong>导入文件</strong><small id="files-hint">多选文件，可填写作品名</small></span>
        <CaretRight size={16} aria-hidden="true" />
      </button>
    </>}
  </ModalDialog>;
}
