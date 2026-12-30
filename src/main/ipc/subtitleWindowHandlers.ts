import type { SubtitleOverlayStyle } from "../../shared/types.js";

export interface SubtitleWindowUpdatePayload {
  text?: string;
  style?: Partial<SubtitleOverlayStyle>;
}

interface CreateSubtitleWindowUpdateHandlerOptions {
  sendSubtitleText: (text: string, style?: Partial<SubtitleOverlayStyle>) => void;
}

export function createSubtitleWindowUpdateHandler({ sendSubtitleText }: CreateSubtitleWindowUpdateHandlerOptions) {
  return async (payload: SubtitleWindowUpdatePayload = {}) => {
    if (payload.style) {
      sendSubtitleText(payload.text ?? "", payload.style);
    } else {
      sendSubtitleText(payload.text ?? "");
    }
    return { ok: true };
  };
}
