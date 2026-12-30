import { render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import SubtitleOverlay from "../../../src/subtitle-renderer/SubtitleOverlay";

describe("SubtitleOverlay", () => {
  afterEach(() => {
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
});
