import type { SubtitleTiming } from "../hooks/usePlaybackSubtitles";
import { subtitleDelayLimitMs, subtitleDelayStepMs } from "../subtitleTimeline";
import "./subtitle-timing.css";

export function SubtitleTimingControls({ timing, video }: { timing: SubtitleTiming; video?: boolean }) {
  const { delayMs, hideFuture, setDelayMs, setHideFuture, saved } = timing;
  const status = delayMs === 0 ? "无偏移" : `${delayMs < 0 ? "提前" : "延后"} ${Math.abs(delayMs) / 1000} 秒`;
  return <div className="subtitle-timing mobile-option-group" role="group" aria-label="字幕校准">
    <div className="subtitle-timing-label">
      <span>字幕校准</span><output aria-label="字幕时间偏移">{status}</output>
    </div>
    <div className="subtitle-timing-steps">
      <button type="button" aria-label="字幕提前 0.5 秒" disabled={delayMs <= -subtitleDelayLimitMs}
        onClick={() => setDelayMs(delayMs - subtitleDelayStepMs)}>提前 0.5 秒</button>
      <button type="button" aria-label="重置字幕校准" disabled={delayMs === 0}
        onClick={() => setDelayMs(0)}>重置</button>
      <button type="button" aria-label="字幕延后 0.5 秒" disabled={delayMs >= subtitleDelayLimitMs}
        onClick={() => setDelayMs(delayMs + subtitleDelayStepMs)}>延后 0.5 秒</button>
    </div>
    {!video && <button className="subtitle-hide-future" type="button" role="switch" aria-checked={hideFuture}
      onClick={() => setHideFuture(!hideFuture)}>
      防剧透，隐藏后续台词
    </button>}
    {!saved && <small role="status">未能保存字幕设置，本次播放仍然生效。</small>}
  </div>;
}
