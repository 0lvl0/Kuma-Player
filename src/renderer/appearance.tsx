import { Desktop, MoonStars, Sun } from "@phosphor-icons/react";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { channels } from "../main/ipc/channels";
import { appearanceSettingKey, isAppearance, type Appearance } from "../shared/appearance";
import { api } from "./api/client";

// Follow system changes while the application theme is set to automatic.
const scheme = window.matchMedia?.("(prefers-color-scheme: dark)");

function subscribe(listener: () => void) {
  scheme?.addEventListener("change", listener);
  return () => scheme?.removeEventListener("change", listener);
}

function isDark() {
  return scheme?.matches ?? true;
}

export function useDarkAppearance(playerExpanded: boolean) {
  const systemDark = useSyncExternalStore(subscribe, isDark);
  const preference = useContext(AppearanceContext)?.choice;
  // A frameless Windows WebView can keep reporting the system scheme even
  // after the native window theme changes. Use the saved choice directly.
  const host = window.dlsitePlayer;
  const explicit = host?.isMobile || (host?.isTauri && host.platform === "win32");
  const dark = explicit && preference && preference !== "system"
    ? preference === "dark" : systemDark;

  // The player always has a dark backdrop. Pass the saved choice back on
  // dismissal, including "system" so UIKit can resume following the device.
  const windowAppearance = playerExpanded ? "dark" : preference;
  useLayoutEffect(() => {
    if (windowAppearance) void window.dlsitePlayer?.setWindowAppearance?.(windowAppearance).catch(() => {
      // A host without native appearance support still has the CSS palette.
    });
  }, [windowAppearance]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = dark ? "dark" : "light";
    // Swap text and surface colors in the same paint, including when entering
    // the fixed dark stage. Restore hover transitions on the next frame.
    root.classList.add("changing-theme");
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => root.classList.remove("changing-theme"));
    });
    return () => {
      cancelAnimationFrame(frame);
      root.classList.remove("changing-theme");
    };
  }, [dark, playerExpanded]);

  return dark;
}

const options = [
  { value: "system", label: "跟随系统", icon: Desktop },
  { value: "light", label: "奶油白", icon: Sun },
  { value: "dark", label: "深蓝灰", icon: MoonStars },
] as const;

const AppearanceContext = createContext<{
  choice: Appearance | null;
  error: string;
  change: (value: Appearance, onSaved?: () => void) => void;
} | null>(null);

type AppearanceSave = { value: Appearance; onSaved?: () => void; recheck?: () => void };

function startupAppearance() {
  const value = document.documentElement.dataset.appearance;
  return isAppearance(value) ? value : null;
}

// Keep the preference alive while switching pages. Opening Settings should
// neither re-read it nor briefly select a different radio button.
export function AppearanceProvider({ children }: { children: ReactNode }) {
  const [choice, setChoice] = useState<Appearance | null>(startupAppearance);
  const [error, setError] = useState("");
  const confirmed = useRef<Appearance>(choice ?? "system");
  const pending = useRef<AppearanceSave | null>(null);
  const reading = useRef<symbol | null>(null);

  function confirm(value: Appearance) {
    confirmed.current = value;
    // Only hosts that supplied a snapshot need to refresh it on retry/reload.
    const root = document.documentElement;
    if (!root.dataset.appearance || root.dataset.appearance === value) return;
    root.dataset.appearance = value;
    try { sessionStorage.setItem(appearanceSettingKey, value); }
    catch { /* The selection is already saved by the native host. */ }
  }

  useEffect(() => {
    async function read() {
      const request = Symbol();
      reading.current = request;
      try {
        const value = await api.invoke(channels.settingsGet, appearanceSettingKey);
        if (reading.current !== request) return;
        if (isAppearance(value)) confirm(value);
        setError("");
      } catch {
        if (reading.current !== request) return;
        setError("未能读取外观设置");
      }
      reading.current = null;
      setChoice(confirmed.current);
    }
    const stop = window.dlsitePlayer?.onAppearanceChange?.(value => {
      // Windows also echoes local writes, without a request id. Verify a
      // conflicting notification against storage before changing the UI.
      if (!isAppearance(value)) return;
      if (pending.current) {
        if (value !== pending.current.value) pending.current.recheck = read;
        return;
      }
      if (value !== confirmed.current || reading.current) void read();
    });
    void read();
    return () => {
      reading.current = null;
      stop?.();
    };
  }, []);

  async function change(value: Appearance, onSaved?: () => void) {
    reading.current = null;
    setChoice(value);
    setError("");
    // Apply the selection immediately, but serialize writes so an older
    // request cannot win on disk. Keep just the latest queued selection.
    const busy = pending.current !== null;
    pending.current = { value, onSaved };
    if (busy) return;
    while (pending.current) {
      const saving: AppearanceSave = pending.current;
      try {
        await api.invoke(channels.settingsUpdate, { key: appearanceSettingKey, value: saving.value });
        confirm(saving.value);
      } catch {
        if (pending.current !== saving) continue;
        pending.current = null;
        setChoice(confirmed.current);
        setError("无法保存外观，请重试");
        return;
      }
      if (pending.current.value !== saving.value) continue;
      const latest = pending.current;
      pending.current = null;
      latest.recheck?.();
      latest.onSaved?.();
      return;
    }
  }

  return <AppearanceContext.Provider value={{ choice, change, error }}>{children}</AppearanceContext.Provider>;
}

export function AppearancePicker({ onSaved }: { onSaved?: () => void }) {
  const preference = useContext(AppearanceContext);
  if (!preference) return null;
  const { choice, change, error } = preference;

  return <>
    <div className="appearance-picker" role="radiogroup" aria-label="界面外观">
      {options.map(({ value, label, icon: Icon }) => (
        <label key={value}>
          <input className="visually-hidden" type="radio" name="appearance" value={value}
            checked={choice === value} disabled={choice === null} onChange={() => change(value, onSaved)} />
          <span><Icon aria-hidden="true" size={16} weight="duotone" />{label}</span>
        </label>
      ))}
    </div>
    {error && <span className="settings-error" role="alert">{error}</span>}
  </>;
}
