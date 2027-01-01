import { Trash } from "@phosphor-icons/react";
import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { channels } from "../../main/ipc/channels";
import { api } from "../api/client";
import { ModalDialog } from "./ModalDialog";
import "./kikoeru-delete.css";

export interface KikoeruDeleteTarget { rootId: number; workId: string }
export interface KikoeruDeleteResult { workId: string; filesDeleted: boolean; warning: string | null }
interface PreparedDelete {
  confirmationId: string;
  serverUrl: string;
  workId: string;
  title: string;
  rootFolderName: string;
  folder: string;
  canDeleteFiles: boolean;
}

type Step = { kind: "loading" } | { kind: "error"; message: string }
  | { kind: "choose" | "permanent"; info: PreparedDelete };

function describeError(cause: unknown) {
  return (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "")
    .replace(/^.*?KIKOERU_ERROR:\w+:\s*/, "") || "请检查服务器连接和账号权限。";
}

export function KikoeruDeleteButton({ target, onDeleted }: {
  target: KikoeruDeleteTarget;
  onDeleted: (result: KikoeruDeleteResult) => void;
}) {
  const id = useId();
  const cancel = useRef<HTMLButtonElement>(null);
  const request = useRef(0);
  const sending = useRef(false);
  const [step, setStep] = useState<Step | null>(null);
  const [permanent, setPermanent] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const close = () => {
    if (sending.current) return;
    request.current++;
    setStep(null);
  };
  const prepare = async () => {
    if (sending.current) return;
    const ticket = ++request.current;
    setPermanent(false);
    setCode("");
    setStep({ kind: "loading" });
    try {
      const info = await api.invoke<PreparedDelete>(channels.kikoeruPrepareDelete, target);
      if (ticket !== request.current) return;
      if (!info?.confirmationId?.trim() || !info.serverUrl?.trim() || !/^RJ\d+$/.test(info.workId)
        || !info.rootFolderName?.trim() || !info.folder?.trim()) {
        throw new Error("服务器返回的作品信息不完整。");
      }
      if (Number(info.workId.slice(2)) !== Number(target.workId.replace(/^RJ/i, ""))) {
        throw new Error("返回的作品编号与当前作品不一致，请刷新后重试。");
      }
      setStep({ kind: "choose", info });
    } catch (cause) {
      if (ticket === request.current) setStep({ kind: "error", message: "无法核对作品。" + describeError(cause) });
    }
  };
  const info = step && "info" in step ? step.info : null;
  const final = step?.kind === "permanent";
  const confirmed = final && info?.canDeleteFiles === true && code === info.workId;
  const submit = async () => {
    if (!info || sending.current) return;
    if (!final && permanent) {
      if (info.canDeleteFiles === true) setStep({ kind: "permanent", info });
      return;
    }
    if (final && !confirmed) return;
    sending.current = true;
    setBusy(true);
    let result: KikoeruDeleteResult;
    try {
      result = await api.invoke<KikoeruDeleteResult>(channels.kikoeruDeleteWork, {
        ...target, confirmationId: info.confirmationId, deleteFiles: final, ...(final && { confirmCode: code }),
      });
    } catch (cause) {
      // A failed reply can follow a committed deletion. Never replay this confirmation.
      setStep({ kind: "error", message: describeError(cause) + " 请先检查服务器上的作品状态，再重新核对。" });
      return;
    } finally {
      sending.current = false;
      setBusy(false);
    }
    setStep(null);
    onDeleted(result);
  };
  return <>
    <button type="button" className="work-detail-tool-action kikoeru-delete-button"
      aria-label="从 Kikoeru 删除作品" title="从 Kikoeru 删除作品" aria-haspopup="dialog"
      aria-expanded={!!step} onClick={() => void prepare()}>
      <Trash size={18} aria-hidden="true" />删除作品
    </button>
    {step && createPortal(<ModalDialog key={final ? "permanent" : "choose"} role="alertdialog"
      className="kikoeru-delete-dialog" titleId={id} descriptionId={id + "-description"}
      initialFocusRef={cancel} busy={busy} onClose={close}>
      <h3 id={id}>{final ? "永久删除整个作品目录？" : "从 Kikoeru 删除作品"}</h3>
      <div id={id + "-description"}>
        {step.kind === "loading" && <p role="status">正在核对服务器上的作品…</p>}
        {step.kind === "error" && <p role="alert">{step.message}</p>}
        {info && <>
          <strong><bdi>{info.workId}</bdi> · <bdi>{info.title || "未命名作品"}</bdi></strong>
          <dl>
            <dt>服务器</dt><dd><bdi>{info.serverUrl}</bdi></dd>
            <dt>作品根目录</dt><dd><bdi>{info.rootFolderName}</bdi></dd>
            <dt>作品目录</dt><dd><bdi>{info.folder}</bdi></dd>
          </dl>
          {final ? <p className="kikoeru-delete-warning">将永久删除服务器上的整个作品目录，包括其中所有文件和子目录。此操作无法撤销。</p>
            : <p>移除作品会清除 Kikoeru 中的播放历史和评价。保留文件时，重新扫描可能会再次收录这部作品。</p>}
        </>}
      </div>
      {info && (final ? <label className="kikoeru-delete-code">
        输入完整编号 <bdi>{info.workId}</bdi> 以确认
        <input type="text" value={code} disabled={busy} autoComplete="off" spellCheck={false} autoCapitalize="characters"
          onChange={event => setCode(event.target.value)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); } }} />
      </label> : <div className="kikoeru-delete-options" role="radiogroup" aria-label="作品文件处理方式">
        <label><input type="radio" name={id} checked={!permanent} disabled={busy}
          onChange={() => setPermanent(false)} />保留作品文件</label>
        {info.canDeleteFiles === true && <label><input type="radio" name={id} checked={permanent} disabled={busy}
          onChange={() => setPermanent(true)} />同时永久删除作品目录</label>}
      </div>)}
      <div className="dialog-actions">
        <button ref={cancel} type="button" onClick={close} disabled={busy}>取消</button>
        {step.kind === "error" && <button type="button" onClick={() => void prepare()}>重新核对</button>}
        {info && <button type="button" className="danger-button" disabled={busy || (final && !confirmed)}
          onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); event.stopPropagation(); } }}
          onClick={() => void submit()}>
          {busy ? "处理中…" : final ? "确认永久删除" : permanent ? "下一步" : "确认移除"}
        </button>}
      </div>
    </ModalDialog>, document.body)}
  </>;
}
