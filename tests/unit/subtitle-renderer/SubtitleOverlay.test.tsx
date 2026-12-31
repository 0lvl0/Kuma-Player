import { render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SubtitleOverlay from "../../../src/subtitle-renderer/SubtitleOverlay";

describe("SubtitleOverlay", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete window.subtitleOverlayHost;
  });

  it("renders no surface or placeholder before receiving subtitle text", () => {
    window.dlsitePlayer = {
      invoke: vi.fn(),
      on: vi.fn(() => vi.fn()),
    };

    const { container } = render(<SubtitleOverlay />);

    expect(screen.queryByLabelText("字幕浮窗")).toBeNull();
    expect(container.querySelector(".subtitle-line")).toBeNull();
    expect(container).not.toHaveTextContent("Subtitle overlay placeholder");
  });

  it("removes the visible surface for empty and whitespace-only updates", async () => {
    let listener: ((payload: unknown) => void) | null = null;
    window.dlsitePlayer = {
      invoke: vi.fn(),
      on: vi.fn((_channel, callback) => {
        listener = callback;
        return vi.fn();
      }),
    };

    const { container } = render(<SubtitleOverlay />);
    act(() => listener?.({ text: "こんにちは" }));
    await waitFor(() => expect(screen.getByText("こんにちは")).toBeTruthy());

    act(() => listener?.({ text: "  \n\t" }));
    await waitFor(() => expect(container.querySelector(".subtitle-overlay")).toBeNull());
    expect(container.querySelector(".subtitle-line")).toBeNull();
  });

  it("updates text from subtitle overlay events", async () => {
    let listener: ((payload: unknown) => void) | null = null;
    window.dlsitePlayer = {
      invoke: vi.fn(),
      on: vi.fn((_channel, callback) => {
        listener = callback;
        return vi.fn();
      }),
    };

    render(<SubtitleOverlay />);
    act(() => {
      listener?.({ text: "こんにちは\n你好" });
    });

    await waitFor(() => expect(screen.getByText("こんにちは")).toBeTruthy());
    expect(screen.getByText("你好")).toBeTruthy();
  });

  it("reports the exact visible surface size to the native host", async () => {
    let listener: ((payload: unknown) => void) | null = null;
    const reportLayout = vi.fn();
    window.subtitleOverlayHost = {
      onUpdate: (callback) => {
        listener = callback;
        return vi.fn();
      },
      reportLayout,
    };
    window.dlsitePlayer = {
      invoke: vi.fn(),
      on: vi.fn((_channel, callback) => {
        listener = callback;
        return vi.fn();
      }),
    };
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      bottom: 50.2,
      height: 50.2,
      left: 0,
      right: 351.4,
      top: 0,
      width: 351.4,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    render(<SubtitleOverlay />);
    act(() => listener?.({ text: "こんにちは" }));

    await waitFor(() => expect(reportLayout).toHaveBeenCalledWith({ width: 352, height: 51 }));
  });

  it("applies the requested subtitle font scale", async () => {
    let listener: ((payload: unknown) => void) | null = null;
    window.dlsitePlayer = {
      invoke: vi.fn(),
      on: vi.fn((_channel, callback) => {
        listener = callback;
        return vi.fn();
      }),
    };

    render(<SubtitleOverlay />);
    act(() => {
      listener?.({ text: "こんにちは\n你好", style: { fontScale: "large" } });
    });

    await waitFor(() => expect(screen.getByLabelText("字幕浮窗").getAttribute("data-font-scale")).toBe("large"));
  });

  function delayedDisplay() {
    vi.useFakeTimers();
    let send!: (payload: unknown) => void;
    const reportLayout = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("找不到屏幕"));
    window.subtitleOverlayHost = { onUpdate: listener => { send = listener; return vi.fn(); }, reportLayout };
    const bounds = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 150, height: 60 } as DOMRect);
    const view = render(<SubtitleOverlay />);
    const line = (text: string, session?: number) => act(async () => send({ text, session }));
    return { line, reportLayout, view, bounds };
  }

  it.each(["timer", "resize", "new-line"])("显示器恢复时重试失败的相同尺寸，成功后不重复测量 %s", async signal => {
    const { line, reportLayout } = delayedDisplay();
    await line("暂停时");
    expect(reportLayout).toHaveBeenCalledOnce();
    reportLayout.mockResolvedValue(undefined);
    if (signal === "timer") await act(async () => vi.advanceTimersByTimeAsync(150));
    if (signal === "resize") await act(async () => { window.dispatchEvent(new Event("resize")); });
    if (signal === "new-line") await line("下一句");
    expect(reportLayout).toHaveBeenCalledTimes(2);
    await line("再一句");
    await act(async () => vi.advanceTimersByTimeAsync(5000));
    expect(reportLayout).toHaveBeenCalledTimes(2);
  });

  it("短暂断屏时只做有限次重试，收到恢复事件再重排，并在空行时停止", async () => {
    const { line, reportLayout } = delayedDisplay();
    await line("仍在播放");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(reportLayout).toHaveBeenCalledTimes(5);
    await act(async () => { window.dispatchEvent(new Event("pageshow")); });
    expect(reportLayout).toHaveBeenCalledTimes(6);
    await line("新的一句");
    await line("");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expect(reportLayout).toHaveBeenCalledTimes(7);
  });

  it("快速跳回原句时，覆盖还未收到回执的中间尺寸", async () => {
    const { line, reportLayout, bounds } = delayedDisplay();
    let finish!: () => void;
    reportLayout.mockResolvedValue(undefined);
    await line("原句");
    reportLayout.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    bounds.mockReturnValueOnce({ width: 400, height: 60 } as DOMRect);
    await line("较长的中间台词");
    await line("原句");
    expect(reportLayout).toHaveBeenCalledTimes(3);
    expect(reportLayout).toHaveBeenLastCalledWith({ width: 150, height: 60 });
    await act(async () => finish());
    await line("相同尺寸");
    expect(reportLayout).toHaveBeenCalledTimes(3);
  });

  it("快速重开同一句也必须回报新窗口会话的首帧尺寸", async () => {
    const { line, reportLayout } = delayedDisplay();
    reportLayout.mockResolvedValue(undefined);
    await line("原句", 1);
    await line("原句", 3);
    expect(reportLayout).toHaveBeenCalledTimes(2);
    expect(reportLayout).toHaveBeenLastCalledWith({ width: 150, height: 60, session: 3 });
  });

  it("浮窗切到不同缩放和窄屏时，按新工作区重新计算宽度", async () => {
    const { line, reportLayout } = delayedDisplay();
    const width = vi.spyOn(window.screen, "availWidth", "get").mockReturnValue(1280);
    reportLayout.mockResolvedValue(undefined);
    await line("窗口换屏");
    const surface = screen.getByLabelText("字幕浮窗");
    expect(surface.style.getPropertyValue("--subtitle-line-max-width")).toBe("860px");
    width.mockReturnValue(720);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(surface.style.getPropertyValue("--subtitle-line-max-width")).toBe("616px");
    expect(reportLayout).toHaveBeenCalledTimes(2);
  });
});
