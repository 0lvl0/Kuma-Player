import { MoonStars, X } from "@phosphor-icons/react";
import { useContext, useId, useState } from "react";
import { createPortal } from "react-dom";
import type { SleepChoice } from "../../shared/rendererApi";
import { maxSleepMinutes, SleepTimerContext, type useSleepTimer } from "../hooks/useSleepTimer";
import { ModalDialog } from "./ModalDialog";
import { SleepStatus, useSleepMinutes } from "./SleepTimerSettings";
import "./sleep-timer.css";

function SleepPanel({ controller, close }: { controller: ReturnType<typeof useSleepTimer>; close: () => void }) {
  const { timer, pending, change, error } = controller;
  const { value, setDraft, minutes, valid } = useSleepMinutes(timer);
  const title = useId();
  const hint = useId();
  const choose = async (choice: SleepChoice) => {
    if (await change(choice)) close();
  };
  return <ModalDialog className="sleep-panel" titleId={title} onClose={close}>
    <header>
      <h2 id={title}>定时关闭</h2>
      <button type="button" aria-label="关闭定时面板" onClick={close}><X size={20} /></button>
    </header>
    <p id={hint}><SleepStatus timer={timer} /></p>
    <div className="sleep-presets">
      {[15, 30, 60].map(n => <button type="button" key={n} disabled={pending}
        onClick={() => void choose(n)}>{n} 分钟</button>)}
    </div>
    <button className="sleep-track" type="button" disabled={pending || timer?.track}
      aria-pressed={!!timer?.track} onClick={() => void choose("track")}>播完本轨暂停</button>
    <form noValidate onSubmit={event => {
      event.preventDefault();
      if (valid) void choose(minutes);
    }}>
      <label>自定义
        <input type="number" min={1} max={maxSleepMinutes} step={1} inputMode="numeric" required
          aria-label="自定义定时分钟数" aria-invalid={!valid} aria-describedby={hint}
          value={value} onChange={event => setDraft(event.target.value)} />
        分钟
      </label>
      <button type="submit" disabled={pending || !valid}>{timer ? "重新计时" : "开始定时"}</button>
    </form>
    {!valid && <p role="alert">请输入 1–{maxSleepMinutes} 之间的整数。</p>}
    {error && <p role="alert">{error}</p>}
    {timer && <button className="sleep-cancel" type="button" disabled={pending}
      onClick={() => void choose(null)}>取消定时</button>}
  </ModalDialog>;
}

export function SleepTimerButton() {
  const controller = useContext(SleepTimerContext);
  const [open, setOpen] = useState(false);
  if (!controller) return null;
  const active = !!controller.timer;
  return <>
    <button type="button" className="sleep-trigger" aria-label="定时关闭" aria-haspopup="dialog"
      aria-expanded={open} aria-pressed={active} title={active ? "查看或取消定时" : "定时关闭"}
      onClick={() => setOpen(true)}>
      <MoonStars aria-hidden="true" weight={active ? "fill" : "regular"} size={22} />
    </button>
    {open && createPortal(<SleepPanel controller={controller} close={() => setOpen(false)} />,
      document.fullscreenElement ?? document.body)}
  </>;
}
