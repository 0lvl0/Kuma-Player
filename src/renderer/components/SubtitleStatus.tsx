import { X } from "@phosphor-icons/react";
import type { SubtitleSelection } from "../hooks/usePlaybackSubtitles";
import "./subtitle-status.css";

export function SubtitleStatus({ selection, switching, floating }: {
  selection?: SubtitleSelection;
  switching: boolean;
  floating?: boolean;
}) {
  if (!selection) return null;
  const { error, retry, dismiss } = selection;
  const message = error
    ? (retry ? (switching ? "字幕切换失败，继续显示原字幕。" : "字幕读取失败。") : "") + error
    : switching ? "正在切换字幕…" : "正在读取字幕…";
  return <div className="subtitle-status" data-floating={floating || undefined} role={error ? "alert" : "status"}>
    <span>{message}</span>
    {retry && <button type="button" onClick={retry} aria-label="重试加载字幕">重试</button>}
    {dismiss && <button type="button" onClick={dismiss} aria-label="关闭字幕提示"><X size={16} aria-hidden="true" /></button>}
  </div>;
}
