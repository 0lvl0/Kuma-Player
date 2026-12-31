import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { AppearancePicker, AppearanceProvider, useDarkAppearance } from "../../../src/renderer/appearance";
import { appearanceSettingKey } from "../../../src/shared/appearance";

// The renderer subscribes to this MediaQueryList once at module load.
const scheme = vi.hoisted(() => {
  const media = Object.assign(new EventTarget(), { matches: true });
  vi.stubGlobal("matchMedia", () => media);
  return media;
});

afterEach(() => {
  vi.unstubAllGlobals();
  scheme.matches = true;
  delete document.documentElement.dataset.theme;
});

function Stage() {
  return <output>{useDarkAppearance(true) ? "dark" : "light"}</output>;
}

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
    const stop = vi.fn();
    let notify!: (value: unknown) => void;
    const invoke = vi.fn().mockResolvedValueOnce("light").mockResolvedValue({ ok: true });
    vi.stubGlobal("dlsitePlayer", {
      platform: "win32", isTauri: true, invoke,
      onAppearanceChange(listener: typeof notify) { notify = listener; return stop; },
    });
    const view = render(<AppearanceProvider><AppearancePicker /><Stage /></AppearanceProvider>);
    await screen.findByText("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    fireEvent.click(screen.getByRole("radio", { name: "深蓝灰" }));
    await screen.findByText("dark");
    act(() => notify("light"));
    expect(document.documentElement.dataset.theme).toBe("light");
    act(() => notify("system"));
    expect(screen.getByRole("radio", { name: "跟随系统" })).toBeChecked();
    expect(document.documentElement.dataset.theme).toBe("dark");
    view.unmount();
    expect(stop).toHaveBeenCalledOnce();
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
