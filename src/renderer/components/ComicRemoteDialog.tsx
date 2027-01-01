import { X } from "@phosphor-icons/react";
import { useId, useState } from "react";
import type { VoiceComicConnectionSettings, VoiceComicSetupInput } from "../../shared/voiceComics";
import { ModalDialog } from "./ModalDialog";
import { ServiceConnectionForm } from "./ServiceConnectionForm";
import "./comic-remote-dialog.css";

interface ComicRemoteDialogProps {
  connection?: VoiceComicConnectionSettings;
  error: string | null;
  kikoeru?: string;
  onRetry: () => void;
  onSetup: (input: VoiceComicSetupInput) => Promise<void>;
  onEnable: () => Promise<void>;
  onClose: () => void;
}

export function ComicRemoteDialog({ connection, error, kikoeru, onRetry, onSetup, onEnable, onClose }: ComicRemoteDialogProps) {
  const id = useId();
  const [busy, setBusy] = useState(false);
  const [enableError, setEnableError] = useState(false);

  async function submit(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
      onClose();
    } finally {
      setBusy(false);
    }
  }

  return <ModalDialog titleId={id} className="comic-folders comic-remote-dialog" busy={busy} onClose={onClose}>
    <div className="comic-folder-heading">
      <h3 id={id}>远程音声漫画</h3>
      <button type="button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={20} aria-hidden="true" /></button>
    </div>
    <div className="settings-view comic-remote-fields">
      {error ? <>
        <p className="settings-error" role="alert">{error}</p>
        <button type="button" className="settings-secondary-button" onClick={onRetry}>重试</button>
      </> : !connection ? <p role="status">正在读取连接…</p>
        : connection.configured && !connection.serviceUrl ? <>
          {/* When disabled, the native API discloses only that a profile exists. */}
          <button type="button" className="settings-save-button" disabled={busy}
            onClick={() => void submit(onEnable).catch(() => setEnableError(true))}>使用已保存的连接</button>
          {enableError && <p className="settings-error" role="alert">无法启用已保存的连接，请重试。</p>}
        </> : <ServiceConnectionForm service="音声漫画" heading={null} settings={connection}
          startAdding kikoeru={kikoeru} onCancel={onClose} onSetup={input => submit(() => onSetup(input))} />}
    </div>
  </ModalDialog>;
}
