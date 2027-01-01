import type { IpcEventChannel, IpcInvokeChannel } from "../../main/ipc/channels";
import type { RendererApi } from "../../shared/rendererApi";

export type { RendererApi };

declare global {
  interface Window {
    dlsitePlayer: RendererApi;
    subtitleOverlayHost?: {
      onUpdate(listener: (payload: unknown) => void): () => void;
      reportLayout(size: { height: number; width: number; session?: number }): void | Promise<void>;
      dismissAfterFailure?(): void;
    };
  }
}

export const api = {
  invoke<T>(channel: IpcInvokeChannel, payload?: unknown) {
    if (!window.dlsitePlayer) {
      return Promise.reject(new Error("桌面 API 未连接。"));
    }
    return arguments.length === 1 ? window.dlsitePlayer.invoke<T>(channel) : window.dlsitePlayer.invoke<T>(channel, payload);
  },
  on: (channel: IpcEventChannel, listener: (payload: unknown) => void) => {
    if (!window.dlsitePlayer) {
      return () => {};
    }
    return window.dlsitePlayer.on(channel, listener);
  },
};
