import { act, fireEvent, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { version } from "../../../package.json";
import { channels } from "../../../src/main/ipc/channels";
import { renderWithRecovery } from "../../../src/renderer/RenderBoundary";

const secret = "/Users/example/private.mp3?token=private";
function Broken(): never { throw new Error(secret); }

let root: ReturnType<typeof renderWithRecovery>;
function mount(entry: Parameters<typeof renderWithRecovery>[0], children: ReactNode) {
  const container = document.createElement("div");
  container.id = entry === "subtitle" ? "subtitle-root" : "root";
  document.body.append(container);
  act(() => { root = renderWithRecovery(entry, children); });
  return container;
}

afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each(["darwin", "ios", "android"])("持续出错时等待手动重试，恢复后重新挂载，平台 %s", async platform => {
  const isMobile = platform !== "darwin";
  const invoke = vi.fn().mockRejectedValue(new Error("host unavailable"));
  vi.stubGlobal("dlsitePlayer", { platform, isTauri: true, isMobile, invoke });
  let broken = true;
  let renders = 0;
  function Page() {
    renders++;
    if (broken) throw new Error(secret);
    return <h1>作品库</h1>;
  }

  mount("main", <Page />);
  expect(screen.getByRole("alert")).toHaveTextContent("暂时无法显示页面");
  if (isMobile) expect(invoke).not.toHaveBeenCalled();
  else expect(invoke).toHaveBeenCalledWith(channels.subtitleWindowHide);
  const attempts = renders;
  await act(async () => {});
  expect(renders).toBe(attempts);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(renders).toBeGreaterThan(attempts);
  broken = false;
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(screen.getByRole("heading")).toHaveTextContent("作品库");
  expect(screen.queryByRole("alert")).toBeNull();
});

it.each(["main", "voice-comic-web"] as const)("%s 仅复制固定字段，排除错误、路径和宿主隐私", async entry => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("navigator", { clipboard: { writeText }, userAgent: secret });
  vi.stubGlobal("dlsitePlayer", { platform: "ios" });
  const container = mount(entry, <Broken />);
  expect(container).not.toHaveTextContent(secret);
  expect(log).not.toHaveBeenCalled();
  expect(writeText).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制诊断信息" })); });
  expect(screen.getByRole("status")).toHaveTextContent("已复制");
  expect(JSON.parse(writeText.mock.calls[0][0])).toEqual({
    version, entry, platform: entry === "main" ? "ios" : "web", time: expect.stringMatching(/^\d{4}-.*Z$/),
  });
});

it("无法使用剪贴板时只展示可手动复制的安全信息，未知平台不透传", async () => {
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("dlsitePlayer", { platform: secret });
  mount("main", <Broken />);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "复制诊断信息" })); });
  const manual = screen.getByRole("textbox", { name: "诊断信息" }) as HTMLTextAreaElement;
  expect(manual.readOnly).toBe(true);
  expect(manual.value).not.toContain(secret);
  expect(JSON.parse(manual.value)).toMatchObject({ platform: "web", entry: "main" });
});

it("重试仍报错时只在用户点击重新加载后刷新页面", () => {
  const reload = vi.fn();
  vi.stubGlobal("location", { reload });
  mount("voice-comic-web", <Broken />);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(reload).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "重新加载" }));
  expect(reload).toHaveBeenCalledTimes(1);
});

it("字幕浮窗只通知宿主撤掉置顶窗口，不显示恢复控件", () => {
  const dismissAfterFailure = vi.fn();
  vi.stubGlobal("subtitleOverlayHost", { dismissAfterFailure });
  const container = mount("subtitle", <Broken />);
  expect(container).toBeEmptyDOMElement();
  expect(dismissAfterFailure).toHaveBeenCalledTimes(1);
  expect(dismissAfterFailure).toHaveBeenCalledWith();
});
