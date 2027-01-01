import { createContext, useEffect, useState, useSyncExternalStore } from "react";
import type { AppUpdates, UpdateChannel, UpdateProgress, UpdateRelease } from "../../shared/rendererApi";
import { readPreference, rememberPreference } from "../uiPreferences";
import { lastUpdate, rememberUpdate } from "./updateHistory";
import { prepareUpdatePlayback } from "./updatePlayback";

type UpdateState = {
  channel: UpdateChannel;
  automatic: boolean;
  busy: "checking" | "saving" | "downloading" | "cancelling" | "opening" | "installing" | null;
  access: "loading" | "missing" | "saved" | "editing" | "expired" | "unknown";
  release: UpdateRelease | null;
  checked: boolean;
  probing: boolean;
  historical: boolean;
  retained: boolean;
  ready: boolean;
  restart: boolean;
  progress: UpdateProgress | null;
  error: string;
};

const channelKey = "updates.channel";
const autoKey = "updates.automatic";
const reset = {
  busy: null, release: null, ready: false, checked: false, progress: null,
  restart: false, error: "", probing: false, historical: false, retained: false,
};

function errorMessage(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback;
}

// Keep the download and the user's restart choice alive across settings navigation.
// Only the settings card needs each progress event. The sidebar watches a boolean.
function createUpdates(api: AppUpdates) {
  const desktop = api.desktop;
  let state: UpdateState = {
    ...reset,
    access: "loading",
    channel: readPreference(channelKey) === "beta" ? "beta" : "stable",
    automatic: readPreference(autoKey) !== "false",
  };
  const listeners = new Set<() => void>();
  function set(changes: Partial<UpdateState>) {
    state = { ...state, ...changes };
    listeners.forEach(listener => listener());
  }

  let accessRequest = 0;
  let timer: number | undefined;
  let started = false;
  let firstCheckAt = 0;
  let lastSuccess = 0;
  let retryDelay = 0;
  let retryAt = 0;
  let owner = "";
  let active: { automatic: boolean; result: Promise<boolean> } | undefined;
  const day = 86_400_000;

  function restore(channel: UpdateChannel) {
    const previous = lastUpdate(channel, owner);
    lastSuccess = previous?.at ?? 0;
    set({ ...reset, channel, access: "loading", release: previous?.release ?? null,
      historical: !!previous?.release, retained: previous?.retained ?? false });
  }

  function remember() {
    rememberUpdate(state.channel, owner, { at: lastSuccess, release: state.release, retained: state.retained });
  }

  function forgetCheck() {
    if (!active) return;
    active = undefined;
    void api.cancelCheck(state.channel).catch(() => {});
    set({ busy: null, probing: false, historical: !!state.release, checked: false });
  }

  // One startup timer, then one due date. A failed request never consumes the
  // daily allowance. A suspended WebView checks the due date again on resume.
  function schedule(delay = 0) {
    window.clearTimeout(timer);
    if (!started || !state.automatic || api.allowAutomaticCheck === false || state.ready) return;
    const now = Date.now();
    const due = lastSuccess && now >= lastSuccess ? lastSuccess + day : 0;
    timer = window.setTimeout(() => {
      if (document.hidden || navigator.onLine === false) return;
      if (!state.busy && !active) void check(true);
    }, Math.max(delay, firstCheckAt - now, due - now, Math.min(retryAt - now, 3_600_000), 0));
  }

  async function loadAccess(checkOnChange: boolean) {
    const id = ++accessRequest;
    try {
      const saved = await api.hasBetaCode();
      if (id !== accessRequest) return;
      set({ access: saved ? "saved" : "missing" });
      if (saved && checkOnChange && state.automatic) void check();
      else if (saved) schedule();
    } catch {
      if (id === accessRequest) set({ access: "unknown", error: "无法确认本机是否已保存访问码，请重新验证。" });
    }
  }

  function check(background = false, code?: string): Promise<boolean> {
    if (active) {
      // A tap takes over the exact same request and makes failures visible.
      if (!background && active.automatic) {
        active.automatic = false;
        set({ busy: "checking", probing: false, error: "" });
      }
      return active.result;
    }
    if (state.busy || state.ready || (background && !state.automatic)) return Promise.resolve(false);
    const { channel, access } = state;
    const entered = channel === "beta" ? code?.trim() : undefined;
    if (channel === "beta" && access !== "saved" && !entered) return Promise.resolve(false);
    window.clearTimeout(timer);
    const request = { automatic: background, result: Promise.resolve(false) };
    active = request;
    set({ busy: background ? null : entered ? "saving" : "checking", probing: background, error: "" });
    request.result = (async () => {
      try {
        const release = entered ? await api.check(channel, entered) : await api.check(channel);
        if (active !== request) return false;
        lastSuccess = Date.now();
        retryDelay = retryAt = 0;
        const cached = !!desktop && release?.cached === true;
        set({ ...reset, checked: true, release, ready: cached, retained: cached, access: entered ? "saved" : access });
        remember();
        return true;
      } catch (error) {
        if (active !== request) return false;
        const message = errorMessage(error, "检查更新失败，请稍后重试。");
        if (channel === "beta" && message === "请输入测试版访问码。") {
          if (!entered) set({ busy: null, probing: false, access: "expired", error: "已保存的访问码失效，请重新输入。" });
          else set({ busy: null, probing: false, error: access === "editing" ? "新访问码不正确，已保留原访问码。" : "访问码不正确，请重新输入。" });
        } else {
          retryDelay = Math.min(retryDelay ? retryDelay * 2 : 60_000, 3_600_000);
          retryAt = Date.now() + retryDelay;
          set({ busy: null, probing: false, checked: false, historical: !!state.release, error: request.automatic ? "" : message });
        }
        return false;
      } finally {
        if (active === request) {
          active = undefined;
          schedule(retryDelay || (state.checked ? 0 : day));
        }
      }
    })();
    return request.result;
  }

  // A restored summary cannot authorize an action. If a newer version replaced
  // it, show the new release and let the user decide about that version.
  async function confirmRelease() {
    const previous = state.release;
    if (!previous || state.busy) return false;
    if (!state.historical && !active) return true;
    const channel = state.channel;
    if (!await check() || state.channel !== channel || !state.release) return false;
    return state.release.version === previous.version && state.release.build === previous.build;
  }

  async function install() {
    if (!desktop || state.busy || !state.ready || !state.release) return;
    set({ busy: "installing", error: "" });
    let resume: (() => void) | undefined;
    try {
      resume = await prepareUpdatePlayback();
      await desktop.install(state.channel, state.release);
    } catch (error) {
      resume?.();
      set({ busy: null, error: errorMessage(error, "安装失败，请重试或手动下载。") });
    }
  }

  let transfer = 0;
  async function download(restart: boolean) {
    if (!desktop || state.busy || state.ready || !state.release) return;
    const wasRetained = state.historical && state.retained;
    if ((state.historical || active) && !await confirmRelease()) return;
    if (state.ready) {
      if (restart) await install();
      return;
    }
    if (state.busy || !state.release) return;
    if (wasRetained) {
      set({ error: "本机更新包已过期或不可用，请重新下载。" });
      return;
    }
    const id = ++transfer;
    set({ busy: "downloading", restart, progress: null, error: "" });
    try {
      const saved = await desktop.download(state.channel, state.release);
      if (id !== transfer) return;
      set({ busy: null, ready: true, retained: saved?.retained === true });
      remember();
      if (restart) await install();
    } catch (error) {
      if (id === transfer) set({ busy: null, error: errorMessage(error, "下载更新失败，请稍后重试。") });
    }
  }

  async function cancel() {
    if (!desktop || state.busy !== "downloading") return;
    // Revoke permission to restart immediately, even if native verification wins the race.
    ++transfer;
    set({ busy: "cancelling", restart: false });
    try {
      await desktop.cancel(state.channel);
      set({ busy: null, progress: null });
    } catch (error) {
      set({ ...reset, error: errorMessage(error, "取消下载失败，请重新检查更新。") });
    }
  }

  async function open() {
    if (state.busy || !state.release) return;
    if ((state.historical || active) && !await confirmRelease()) return;
    if (state.busy || !state.release) return;
    set({ busy: "opening", error: "" });
    try {
      await api.open(state.channel, state.release);
      set({ busy: null });
    } catch (error) {
      set({ busy: null, error: errorMessage(error, "无法打开下载页，请稍后重试。") });
    }
  }

  return {
    check, download, install, cancel, open,
    desktop: !!desktop,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    read: () => state,
    hasRelease: () => !!state.release && (state.channel !== "beta" || state.access === "saved"),
    editCode(editing: boolean) {
      if (state.busy || state.ready || state.channel !== "beta") return;
      if (state.access === (editing ? "saved" : "editing")) {
        forgetCheck();
        set({ access: editing ? "editing" : "saved", error: "" });
        if (!editing) schedule();
      }
    },
    setAutomatic(value: boolean) {
      if (!rememberPreference(autoKey, String(value))) return set({ error: "自动检查设置保存失败，请重试。" });
      if (!value && active?.automatic) forgetCheck();
      set({ automatic: value, error: "" });
      schedule();
    },
    setChannel(channel: UpdateChannel) {
      if ((state.busy && state.busy !== "checking") || state.channel === channel) return;
      if (!rememberPreference(channelKey, channel)) return set({ error: "更新渠道保存失败，请重试。" });
      forgetCheck();
      ++accessRequest;
      retryDelay = retryAt = 0;
      restore(channel);
      if (channel === "beta") void loadAccess(true);
      else if (state.automatic) void check();
    },
    start() {
      started = true;
      firstCheckAt = Date.now() + 15_000;
      let disposed = false;
      const initial = state.channel;
      if (initial === "beta") void loadAccess(false);
      const startupRequest = accessRequest;
      // This is local metadata only; it never blocks the startup catalog.
      void api.currentVersion().then(info => {
        if (disposed) return;
        owner = [window.dlsitePlayer?.platform, info.version, info.build].join("/");
        if (lastSuccess) remember();
        else if (!active && !state.busy && !state.release && initial === state.channel
          && accessRequest === startupRequest) {
          const previous = lastUpdate(initial, owner);
          if (previous) {
            lastSuccess = previous.at;
            set({ historical: !!previous.release, release: previous.release, retained: previous.retained });
            schedule();
          }
        }
      }).catch(() => {});
      schedule();
      const foreground = () => { if (!document.hidden) schedule(500); };
      const reconnected = () => {
        if (navigator.onLine !== false) retryAt = 0;
        foreground();
      };
      document.addEventListener("visibilitychange", foreground);
      window.addEventListener("online", reconnected);
      window.addEventListener("focus", foreground);
      const unsubscribe = desktop?.onProgress(progress => {
        if (state.busy === "downloading") set({ progress });
      });
      return () => {
        disposed = true;
        started = false;
        ++accessRequest;
        forgetCheck();
        window.clearTimeout(timer);
        document.removeEventListener("visibilitychange", foreground);
        window.removeEventListener("online", reconnected);
        window.removeEventListener("focus", foreground);
        unsubscribe?.();
        if (state.busy === "downloading") void cancel();
      };
    },
  };
}

export const AppUpdateContext = createContext<ReturnType<typeof createUpdates> | null>(null);
const inactive = () => () => {};
const noUpdate = () => false;

export function useAppUpdates() {
  const [updates] = useState(() => {
    const api = window.dlsitePlayer?.appUpdates;
    return api ? createUpdates(api) : null;
  });
  useEffect(() => updates?.start(), [updates]);
  const available = useSyncExternalStore(updates?.subscribe ?? inactive, updates?.hasRelease ?? noUpdate);
  return { updates, available };
}
