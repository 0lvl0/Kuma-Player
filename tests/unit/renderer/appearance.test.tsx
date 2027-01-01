import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import startupScript from "../../../src-tauri/src/startup-appearance.js?raw";
import { channels } from "../../../src/main/ipc/channels";
import { AppearancePicker, AppearanceProvider, useDarkAppearance } from "../../../src/renderer/appearance";
import { appearanceSettingKey, type Appearance } from "../../../src/shared/appearance";

// The renderer subscribes to this MediaQueryList once at module load.
const scheme = vi.hoisted(() => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  return media;
});

afterEach(() => {
  vi.unstubAllGlobals();
  scheme.matches = true;
  sessionStorage.removeItem(appearanceSettingKey);
  delete document.documentElement.dataset.appearance;
  delete document.documentElement.dataset.theme;
});

function Stage({ expanded = true }: { expanded?: boolean }) {
  return <output>{useDarkAppearance(expanded) ? "dark" : "light"}</output>;
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (cause: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function windowsHost() {
  const invoke = vi.fn();
  const stop = vi.fn();
  let notify!: (value: string) => void;
  vi.stubGlobal("dlsitePlayer", {
    platform: "win32", isTauri: true, invoke,
    onAppearanceChange(listener: typeof notify) { notify = listener; return stop; },
  });
  return { invoke, stop, notify: (value: string) => notify(value) };
}

describe("startup appearance", () => {
  function initialize(saved: Appearance, explicit = true) {
    runInNewContext(`(${startupScript})(saved, explicit);`, {
      document, window: { matchMedia: () => scheme }, sessionStorage, saved, explicit,
    });
  }

  it("uses the native scheme for the macOS backdrop even with an explicit preference", () => {
    scheme.matches = false;
    initialize("dark", false);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.appearance).toBe("dark");
  });

  it.each([
    ["win32", "dark"], ["win32", "light"], ["ios", "dark"], ["android", "light"],
  ] as const)("paints %s in saved %s before verification and keeps it on read failure", async (platform, saved) => {
    const read = deferred<string>();
    const setWindowAppearance = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("dlsitePlayer", {
      platform, isTauri: true, isMobile: platform !== "win32", invoke: vi.fn(() => read.promise),
      setWindowAppearance: platform === "ios" ? setWindowAppearance : undefined,
    });
    scheme.matches = saved === "light";
    initialize(saved);
    expect(document.documentElement.dataset.theme).toBe(saved);
    render(<AppearanceProvider><AppearancePicker /><Stage expanded={false} /></AppearanceProvider>);
    expect(screen.getByRole("status")).toHaveTextContent(saved);
    expect(screen.getByRole("radio", { checked: true })).toHaveAttribute("value", saved);
    if (platform === "ios") expect(setWindowAppearance).toHaveBeenCalledWith(saved);
    await act(async () => read.reject(new Error("read failed")));
    expect(document.documentElement.dataset.theme).toBe(saved);
  });

  it("keeps an immediate change over a stale startup read, then reloads the last confirmed choice", async () => {
    const { invoke } = windowsHost();
    const read = deferred<string>();
    invoke.mockReturnValueOnce(read.promise).mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error("failed"));
    initialize("light");
    render(<AppearanceProvider><AppearancePicker /><Stage /></AppearanceProvider>);
    fireEvent.click(screen.getByText("深蓝灰"));
    await act(async () => read.resolve("light"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    fireEvent.click(screen.getByText("跟随系统"));
    await screen.findByRole("alert");
    expect(screen.getByRole("radio", { name: "深蓝灰" })).toBeChecked();
    initialize("light");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("keeps system mode live during verification and adopts a newer native preference", async () => {
    const { invoke } = windowsHost();
    const read = deferred<string>();
    invoke.mockReturnValueOnce(read.promise);
    initialize("system");
    expect(document.documentElement.dataset.theme).toBe("dark");
    render(<AppearanceProvider><AppearancePicker /><Stage /></AppearanceProvider>);
    act(() => {
      scheme.matches = false;
      scheme.dispatchEvent(new Event("change"));
    });
    expect(document.documentElement.dataset.theme).toBe("light");
    await act(async () => read.resolve("dark"));
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});

it.each(["light", "system"] as const)("iOS 展开时协调深色状态栏，收起恢复 %s，且不覆盖偏好", async saved => {
  const invoke = vi.fn().mockResolvedValue(saved);
  const setWindowAppearance = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("dlsitePlayer", { isMobile: true, platform: "ios", invoke, setWindowAppearance });
  function Shell({ expanded }: { expanded: boolean }) {
    useDarkAppearance(expanded);
    return null;
  }
  const shell = (expanded: boolean) => <AppearanceProvider><Shell expanded={expanded} /></AppearanceProvider>;
  const view = render(shell(false));
  await waitFor(() => expect(setWindowAppearance).toHaveBeenCalledWith(saved));
  view.rerender(shell(true));
  view.rerender(shell(false));
  expect(setWindowAppearance.mock.calls).toEqual([[saved], ["dark"], [saved]]);
  expect(invoke.mock.calls).toEqual([[channels.settingsGet, appearanceSettingKey]]);
});

describe("desktop appearance preference", () => {
  it("keeps Tauri macOS playback in sync with the native WebView theme", async () => {
    vi.stubGlobal("dlsitePlayer", {
      platform: "darwin", isTauri: true, invoke: vi.fn().mockResolvedValue("light"),
    });
    render(<AppearanceProvider><AppearancePicker /><Stage /></AppearanceProvider>);
    await screen.findByRole("radio", { name: "奶油白", checked: true });
    // A native window can apply the preference after the IPC reply.
    expect(document.documentElement.dataset.theme).toBe("dark");
    for (const dark of [false, true, false]) {
      act(() => {
        scheme.matches = dark;
        scheme.dispatchEvent(new Event("change"));
      });
      expect(document.documentElement.dataset.theme).toBe(dark ? "dark" : "light");
    }
  });

  it("applies saved and live Windows preferences even when the WebView reports a fixed system scheme", async () => {
    const { invoke, stop, notify } = windowsHost();
    invoke.mockResolvedValueOnce("light").mockResolvedValue({ ok: true });
    const view = render(<AppearanceProvider><AppearancePicker /><Stage /></AppearanceProvider>);
    await screen.findByText("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    fireEvent.click(screen.getByRole("radio", { name: "深蓝灰" }));
    await screen.findByText("dark");
    invoke.mockResolvedValueOnce("light");
    await act(async () => notify("light"));
    expect(document.documentElement.dataset.theme).toBe("light");
    invoke.mockResolvedValueOnce("system");
    await act(async () => notify("system"));
    expect(screen.getByRole("radio", { name: "跟随系统" })).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("dark");
    view.unmount();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("keeps the last Windows choice through delayed native echoes and out-of-order reads", async () => {
    const first = deferred<void>();
    const last = deferred<void>();
    const stale = deferred<string>();
    const onSaved = vi.fn();
    const { invoke, notify } = windowsHost();
    invoke.mockResolvedValueOnce("system")
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise).mockResolvedValueOnce("light");
    render(<AppearanceProvider><AppearancePicker onSaved={onSaved} /><Stage /></AppearanceProvider>);
    await screen.findByRole("radio", { name: "跟随系统", checked: true });
    fireEvent.click(screen.getByText("深蓝灰"));
    fireEvent.click(screen.getByText("奶油白"));
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(invoke).toHaveBeenCalledTimes(2);
    await act(async () => { notify("dark"); first.resolve(); });
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(invoke.mock.calls.slice(1)).toEqual(["dark", "light"].map(value =>
      [channels.settingsUpdate, { key: appearanceSettingKey, value }]));
    expect(onSaved).not.toHaveBeenCalled();
    await act(async () => { notify("light"); last.resolve(); });
    expect(invoke).toHaveBeenLastCalledWith(channels.settingsGet, appearanceSettingKey);
    expect(onSaved).toHaveBeenCalledOnce();

    // A late echo has no request id. Only the current stored value is authoritative.
    invoke.mockResolvedValueOnce("light");
    await act(async () => notify("dark"));
    expect(document.documentElement.dataset.theme).toBe("light");
    invoke.mockReturnValueOnce(stale.promise).mockResolvedValueOnce("system");
    act(() => notify("dark"));
    await act(async () => notify("system"));
    await act(async () => stale.resolve("dark"));
    expect(screen.getByRole("radio", { name: "跟随系统" })).toBeChecked();
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it("keeps a confirmed theme on read failure and ignores a read overtaken by a click", async () => {
    const { invoke, notify } = windowsHost();
    const stale = deferred<string>();
    invoke.mockResolvedValueOnce("light").mockRejectedValueOnce(new Error("read failed"))
      .mockReturnValueOnce(stale.promise).mockResolvedValue({ ok: true });
    render(<AppearanceProvider><AppearancePicker /><Stage /></AppearanceProvider>);
    await screen.findByText("light");
    await act(async () => notify("dark"));
    expect(screen.getByRole("alert")).toHaveTextContent("未能读取外观设置");
    expect(document.documentElement.dataset.theme).toBe("light");
    act(() => notify("system"));
    fireEvent.click(screen.getByText("深蓝灰"));
    await act(async () => stale.resolve("system"));
    expect(screen.getByRole("radio", { name: "深蓝灰" })).toBeChecked();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reads once per session and keeps the saved selection across page changes", async () => {
    const invoke = vi.fn().mockResolvedValueOnce("dark").mockResolvedValue({ ok: true });
    vi.stubGlobal("dlsitePlayer", { invoke });
    const view = render(<AppearanceProvider><AppearancePicker /></AppearanceProvider>);
    const radio = (name: string) => screen.getByRole("radio", { name });
    expect(await screen.findByRole("radio", { name: "深蓝灰", checked: true })).toBeEnabled();
    fireEvent.click(radio("奶油白"));
    await screen.findByRole("radio", { name: "奶油白", checked: true });
    view.rerender(<AppearanceProvider><div /></AppearanceProvider>);
    view.rerender(<AppearanceProvider><AppearancePicker /></AppearanceProvider>);
    expect(radio("奶油白")).toBeChecked();
    expect(invoke.mock.calls).toEqual([
      [channels.settingsGet, appearanceSettingKey],
      [channels.settingsUpdate, { key: appearanceSettingKey, value: "light" }],
    ]);
  });

  it("falls back to the system and keeps the selected radio on a failed save", async () => {
    const invoke = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error("write failed"));
    vi.stubGlobal("dlsitePlayer", { invoke });
    render(<AppearanceProvider><AppearancePicker /></AppearanceProvider>);
    const current = await screen.findByRole("radio", { name: "跟随系统", checked: true });
    fireEvent.click(screen.getByRole("radio", { name: "深蓝灰" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法保存外观");
    expect(current).toBeChecked();
  });
});

describe("rapid appearance changes", () => {
  it.each(["win32", "ios"])("accepts a quick return to the selected theme on %s", async platform => {
    const first = deferred<void>();
    const last = deferred<void>();
    const onSaved = vi.fn();
    const invoke = vi.fn().mockResolvedValueOnce("light")
      .mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    vi.stubGlobal("dlsitePlayer", { platform, isMobile: platform === "ios", isTauri: true, invoke });
    render(<AppearanceProvider><AppearancePicker onSaved={onSaved} /><Stage /></AppearanceProvider>);
    const light = await screen.findByRole("radio", { name: "奶油白", checked: true });
    fireEvent.click(screen.getByText("深蓝灰"));
    expect(document.documentElement.dataset.theme).toBe("dark");
    fireEvent.click(screen.getByText("跟随系统"));
    fireEvent.click(screen.getByText("奶油白"));
    expect(light).toBeChecked();
    await act(async () => first.reject(new Error("obsolete failure")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(invoke).toHaveBeenLastCalledWith(channels.settingsUpdate, { key: appearanceSettingKey, value: "light" });
    await act(async () => last.resolve());
    expect(onSaved).toHaveBeenCalledOnce();
    expect(document.documentElement.dataset.theme).toBe("light");
  });

  it("rolls back only the failed final choice to the last successful save and allows retry", async () => {
    const first = deferred<void>();
    const onSaved = vi.fn();
    const invoke = vi.fn().mockResolvedValueOnce("light").mockReturnValueOnce(first.promise)
      .mockRejectedValueOnce(new Error("write failed")).mockResolvedValue({ ok: true });
    vi.stubGlobal("dlsitePlayer", { invoke });
    render(<AppearanceProvider><AppearancePicker onSaved={onSaved} /></AppearanceProvider>);
    await screen.findByRole("radio", { name: "奶油白", checked: true });
    fireEvent.click(screen.getByText("深蓝灰"));
    fireEvent.click(screen.getByText("奶油白"));
    await act(async () => first.resolve());
    expect(screen.getByRole("alert")).toHaveTextContent("无法保存外观");
    expect(screen.getByRole("radio", { name: "深蓝灰" })).toBeChecked();
    expect(onSaved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("奶油白"));
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
