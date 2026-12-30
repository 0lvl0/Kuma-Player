import { MoonStars } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import { maxSleepMinutes, type useSleepTimer } from "../hooks/useSleepTimer";
import type { SleepTimer } from "../../shared/rendererApi";

function Countdown({ deadline }: { deadline: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(tick);
  }, []);
  const seconds = Math.max(0, Math.ceil((deadline - now) / 1000));
  const two = (n: number) => String(n).padStart(2, "0");
  const hours = Math.floor(seconds / 3600);
  const end = new Date(deadline);
  return <span className="sleep-remaining" role="timer">
    剩余 {hours > 0 && hours + ":"}{two(Math.floor(seconds / 60) % 60)}:{two(seconds % 60)}
    {" · "}{two(end.getHours())}:{two(end.getMinutes())} 停止播放
  </span>;
}

export function SleepStatus({ timer }: { timer: SleepTimer | null }) {
  if (timer?.track) return <span className="sleep-remaining" role="status">播完本轨暂停，切换音轨后取消</span>;
  return timer ? <Countdown key={timer.deadline} deadline={timer.deadline} /> : <>到时停止音频和视频播放，保留播放进度。</>;
}

export function useSleepMinutes(timer: SleepTimer | null) {
  const [draft, setDraft] = useState<string>();
  const value = draft ?? String(timer && !timer.track ? timer.minutes : 30);
  const minutes = Number(value);
  const valid = /^\d+$/.test(value) && minutes >= 1 && minutes <= maxSleepMinutes;
  return { value, setDraft, minutes, valid };
}

export function SleepTimerSettings({ timer, pending, error, change }: ReturnType<typeof useSleepTimer>) {
  const { value, setDraft, minutes, valid } = useSleepMinutes(timer);
  return (
    <form className="settings-card sleep-timer" aria-labelledby="sleep-heading" noValidate
      onSubmit={event => {
        event.preventDefault();
        if (valid) void change(minutes);
      }}>
      <div>
        <h2 className="settings-card-title" id="sleep-heading">
          <MoonStars aria-hidden="true" size={21} weight="duotone" />定时关闭
        </h2>
        <p id="sleep-hint" className="settings-field-hint">
          <SleepStatus timer={timer} />
        </p>
      </div>
      <div className="sleep-controls">
        <label>
          <input type="number" min={1} max={maxSleepMinutes} step={1} inputMode="numeric" required
            aria-label="定时分钟数" aria-invalid={!valid} aria-describedby={valid ? "sleep-hint" : "sleep-error"}
            value={value} onChange={event => setDraft(event.target.value)} />
          分钟
        </label>
        <button type="submit" className="settings-save-button" disabled={pending || !valid}>
          {timer ? "重新计时" : "开始定时"}
        </button>
        {timer && <button type="button" className="settings-secondary-button" disabled={pending}
          onClick={() => void change(null)}>取消定时</button>}
      </div>
      {!valid && <p id="sleep-error" className="settings-error settings-field-wide" role="alert">
        请输入 1–{maxSleepMinutes} 之间的整数。
      </p>}
      {error && <p className="settings-error settings-field-wide" role="alert">{error}</p>}
    </form>
  );
}
