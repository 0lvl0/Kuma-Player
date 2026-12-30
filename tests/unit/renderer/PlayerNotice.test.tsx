import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AppShell } from "../../../src/renderer/components/AppShell";

const message = "ASMR.ONE 自动选线超时（HTTP 522），已保留原节点。";
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const marker = () => screen.queryByRole("button", { name: "确认并关闭提示" });
function Shell({ text = message }: { text?: string }) {
  const [visible, setVisible] = useState(true);
  return <AppShell player={null} activeView="kikoeru" onNavigate={() => {}}
    notice={visible ? { kind: "info", text } : null} onDismissNotice={() => setVisible(false)}>
    <div>作品详情</div>
  </AppShell>;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("dlsitePlayer", { isTauri: true });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("fades a persistent notice without rearming on playback renders, then acknowledges it from the corner", () => {
  const {rerender} = render(<Shell />);
  advance(3000);
  rerender(<Shell />);
  advance(999);
  expect(screen.getByRole("status")).not.toHaveAttribute("data-fading");
  advance(1);
  expect(screen.getByRole("status")).toHaveAttribute("data-fading","true");
  advance(240);
  expect(screen.queryByRole("status")).toBeNull();
  expect(marker()).toBeVisible();
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.mouseEnter(marker()!);
  expect(screen.getByRole("tooltip")).toHaveTextContent(message);
  fireEvent.mouseLeave(marker()!);
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.focus(marker()!);
  expect(screen.getByRole("tooltip")).toBeVisible();
  fireEvent.keyDown(marker()!, {key:"Escape"});
  expect(screen.queryByRole("tooltip")).toBeNull();
  fireEvent.click(marker()!);
  expect(marker()).toBeNull();
  expect(screen.queryByText(message)).toBeNull();
});

it("点击提醒文字或留白都能确认，无需单独关闭按钮", () => {
  const { unmount } = render(<Shell />);
  const banner = screen.getByRole("status");
  expect(screen.getByRole("button", { name: message })).toHaveAccessibleDescription("确认并关闭提示");
  expect(banner.querySelector("svg")).toBeNull();
  fireEvent.click(screen.getByText(message));
  expect(screen.queryByRole("status")).toBeNull();
  unmount();
  render(<Shell />);
  fireEvent.click(screen.getByRole("status"));
  expect(screen.queryByText(message)).toBeNull();
  advance(5000);
  expect(marker()).toBeNull();
});

it("缩小后也可以点击展开的提示文字确认", () => {
  render(<Shell />);
  advance(4000);
  advance(240);
  fireEvent.mouseEnter(marker()!);
  fireEvent.click(screen.getByRole("tooltip"));
  expect(marker()).toBeNull();
  expect(screen.queryByText(message)).toBeNull();
});

it("allows time to read, then starts a fresh timer for a new message", () => {
  const {rerender} = render(<Shell />);
  fireEvent.mouseEnter(screen.getByRole("status"));
  advance(10000);
  expect(screen.getByRole("status")).not.toHaveAttribute("data-fading");
  fireEvent.mouseLeave(screen.getByRole("status"));
  advance(4000);
  advance(240);
  expect(marker()).toBeVisible();
  rerender(<Shell text="连接已断开" />);
  expect(marker()).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("连接已断开");
  fireEvent.click(screen.getByText("连接已断开"));
  advance(6000);
  expect(marker()).toBeNull();
  expect(screen.queryByRole("status")).toBeNull();
});
