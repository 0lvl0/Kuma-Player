import { CopySimple, Minus, Square, Waveform, X } from "@phosphor-icons/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { RendererApi } from "../../shared/rendererApi";
import { canCloseAfterTraySave, pendingTraySave } from "../trayPreference";
import "./windows-titlebar.css";

export function WindowsTitleBar({ desktop }: { desktop: RendererApi }) {
  const [maximized, setMaximized] = useState(false);
  const closing = useRef<AbortController | null>(null);

  useEffect(() => {
    let acceptInitialState = true;
    const unsubscribe = desktop.on(channels.windowMaximizedChanged, (value) => {
      if (typeof value === "boolean") {
        acceptInitialState = false;
        setMaximized(value);
      }
    });
    void desktop.invoke<boolean>(channels.windowIsMaximized).then((value) => {
      if (acceptInitialState) setMaximized(value);
    }).catch((error) => console.error("读取窗口状态失败", error));
    return () => {
      closing.current?.abort();
      acceptInitialState = false;
      unsubscribe();
    };
  }, [desktop]);

  const sizeAction = maximized ? "还原" : "最大化";
  const run = useCallback(async (action: Parameters<RendererApi["invoke"]>[0]) => {
    closing.current?.abort();
    if (action === channels.windowClose && pendingTraySave()) {
      // A later click or keypress takes priority over a delayed close.
      const pending = new AbortController();
      closing.current = pending;
      const cancel = () => pending.abort();
      const options = { capture: true, signal: pending.signal };
      window.addEventListener("pointerdown", cancel, options);
      window.addEventListener("keydown", cancel, options);
      const saved = await canCloseAfterTraySave();
      if (pending.signal.aborted) return;
      cancel();
      closing.current = null;
      if (!saved) return;
    }
    void desktop.invoke(action).catch(() => console.warn("窗口操作未完成。"));
  }, [desktop]);
  useEffect(() => {
    if (desktop.platform !== "win32") return;
    return desktop.on(channels.windowCloseWhileSaving, () => {
      // Ignore a late event if its save (including a possible rollback) ended.
      if (pendingTraySave()) void run(channels.windowClose);
    });
  }, [desktop, run]);
  const SizeIcon = maximized ? CopySimple : Square;
  return (
    <header className="window-titlebar" aria-label="窗口标题栏">
      <span className="window-titlebar-brand">
        <Waveform aria-hidden="true" size={16} weight="bold" />
        Kuma Player
      </span>
      <div className="window-titlebar-controls">
        <button type="button" aria-label="最小化" title="最小化" onClick={() => run(channels.windowMinimize)}>
          <Minus aria-hidden="true" size={16} />
        </button>
        <button type="button" aria-label={sizeAction} title={sizeAction} onClick={() => run(channels.windowToggleMaximize)}>
          <SizeIcon aria-hidden="true" size={14} />
        </button>
        <button className="window-titlebar-close" type="button" aria-label="关闭" title="关闭" onClick={() => run(channels.windowClose)}>
          <X aria-hidden="true" size={16} />
        </button>
      </div>
    </header>
  );
}
