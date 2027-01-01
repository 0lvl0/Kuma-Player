import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import { WorkDetail } from "../../../src/renderer/components/WorkDetail";
import type { WorkSummary } from "../../../src/renderer/components/types";

const target = { rootId: 12, workId: "123456" };
const preview = {
  confirmationId: "test", serverUrl: "http://127.0.0.1:8888", workId: "RJ123456",
  title: "测试", rootFolderName: "音声", folder: "作品目录", canDeleteFiles: true,
};
const work: WorkSummary = {
  id: "kikoeru:root-12:123456", sourceType: "kikoeru", externalId: target.workId, rjCode: preview.workId,
  rootPaths: [preview.serverUrl], title: preview.title, creator: null, workKind: "folder", language: "ja",
  coverPath: null, audioCount: 1, imageCount: 0, videoCount: 0, hasSubtitles: false, progress: 0,
  mediaFiles: [], subtitleFiles: [], metadataJson: { kikoeruWorkId: target.workId },
};
const result = { workId: preview.workId, filesDeleted: false, warning: null };
const entry = { name: "从 Kikoeru 删除作品" };

function setup(supported = true) {
  const prepare = vi.fn().mockResolvedValue(preview);
  const remove = vi.fn().mockResolvedValue(result);
  const deleted = vi.fn();
  const invoke = vi.fn(async (channel: string, input?: unknown) => {
    if (channel === channels.kikoeruPrepareDelete) return prepare(input);
    if (channel === channels.kikoeruDeleteWork) return remove(input);
    throw new Error(`Unexpected IPC: ${channel}`);
  });
  vi.stubGlobal("dlsitePlayer", { isTauri: true, supportsKikoeruDelete: supported, invoke, on: vi.fn(() => vi.fn()) });
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No network in this test")));
  function detail(item: WorkSummary, selected?: typeof target) {
    return <WorkDetail work={item} onBack={vi.fn()} onSelectMedia={vi.fn()} onSelectSubtitle={vi.fn()}
      kikoeruDeleteTarget={selected} onKikoeruDeleted={deleted} />;
  }
  const view = render(detail(work, target));
  return { prepare, remove, deleted, change: (item: WorkSummary, selected?: typeof target) => view.rerender(detail(item, selected)) };
}

afterEach(() => vi.unstubAllGlobals());

async function open() {
  fireEvent.click(screen.getByRole("button", entry));
  await screen.findByRole("radio", { name: /保留作品文件/ });
  return within(screen.getByRole("alertdialog"));
}

async function choosePermanent() {
  const first = await open();
  fireEvent.click(first.getByRole("radio", { name: /同时永久删除作品目录/ }));
  fireEvent.click(first.getByRole("button", { name: "下一步" }));
  return within(screen.getByRole("alertdialog"));
}

it("宿主不支持时不显示删除入口", () => {
  const { prepare } = setup(false);
  expect(screen.queryByRole("button", entry)).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
});

it("未传入自建在线库删除目标时不提供删除入口", () => {
  const { change, prepare } = setup();
  change(work);
  expect(screen.queryByRole("button", entry)).toBeNull();
  change({ ...work, rootPaths: ["https://api.asmr-200.com"] }, target);
  expect(screen.queryByRole("button", entry)).toBeNull();
  change({ ...work, id: "local:offline:123456" }, target);
  expect(screen.queryByRole("button", entry)).toBeNull();
  change({ ...work, sourceType: "manual" }, target);
  expect(screen.queryByRole("button", entry)).toBeNull();
  expect(prepare).not.toHaveBeenCalled();
});

it("先核对目标，默认只移除索引并保留作品文件", async () => {
  const { prepare, remove, deleted } = setup();
  const dialog = await open();
  expect(prepare).toHaveBeenCalledExactlyOnceWith(target);
  expect(remove).not.toHaveBeenCalled();
  const box = screen.getByRole("alertdialog");
  for (const label of [preview.serverUrl, preview.workId, preview.title, preview.rootFolderName, preview.folder]) {
    expect(box).toHaveTextContent(label);
  }
  expect(dialog.getByRole("radio", { name: /保留作品文件/ })).toBeChecked();
  expect(dialog.getByRole("radio", { name: /同时永久删除作品目录/ })).not.toBeChecked();
  fireEvent.click(dialog.getByRole("button", { name: "确认移除" }));
  await waitFor(() => expect(deleted).toHaveBeenCalledExactlyOnceWith(result));
  expect(remove).toHaveBeenCalledExactlyOnceWith({ ...target, confirmationId: "test", deleteFiles: false });
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it("无法完整显示服务器作品目录时不允许确认", async () => {
  const { prepare, remove } = setup();
  prepare.mockResolvedValue({ ...preview, folder: "" });
  fireEvent.click(screen.getByRole("button", entry));
  expect(await screen.findByRole("alert")).toHaveTextContent("信息不完整");
  expect(screen.queryByRole("button", { name: "确认移除" })).toBeNull();
  expect(screen.queryByRole("radio")).toBeNull();
  expect(remove).not.toHaveBeenCalled();
});

it("无文件权限时只允许移除索引", async () => {
  const { prepare, remove } = setup();
  prepare.mockResolvedValue({ ...preview, canDeleteFiles: false });
  const dialog = await open();
  expect(dialog.queryByRole("radio", { name: /同时永久删除作品目录/ })).toBeNull();
  expect(dialog.queryByRole("button", { name: "下一步" })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "取消" }));
  expect(remove).not.toHaveBeenCalled();
});

it("核对结果的 RJ 编号不符时拒绝提交", async () => {
  const { prepare, remove } = setup();
  prepare.mockResolvedValue({ ...preview, workId: "RJ123457" });
  fireEvent.click(screen.getByRole("button", entry));
  expect(await screen.findByRole("alert")).toHaveTextContent("编号与当前作品不一致");
  expect(screen.queryByRole("button", { name: "确认移除" })).toBeNull();
  expect(remove).not.toHaveBeenCalled();
});

it("永久删除需再次核对完整编号，输入框按 Enter 也不提交", async () => {
  const { remove, deleted } = setup();
  remove.mockResolvedValue({ ...result, filesDeleted: true });
  const dialog = await choosePermanent();
  const input = dialog.getByRole("textbox");
  const confirm = dialog.getByRole("button", { name: "确认永久删除" });
  expect(confirm).toBeDisabled();
  for (const value of ["123456", "RJ12345", "rj123456", "RJ1234567", "RJ123456 "]) {
    fireEvent.change(input, { target: { value } });
    expect(confirm).toBeDisabled();
  }
  fireEvent.change(input, { target: { value: preview.workId } });
  expect(confirm).toBeEnabled();
  expect(fireEvent.keyDown(input, { key: "Enter", code: "Enter" })).toBe(false);
  expect(fireEvent.keyDown(confirm, { key: "Enter", code: "Enter" })).toBe(false);
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(deleted).toHaveBeenCalledExactlyOnceWith({ ...result, filesDeleted: true }));
  expect(remove).toHaveBeenCalledExactlyOnceWith({ ...target, confirmationId: "test", deleteFiles: true, confirmCode: preview.workId });
});

it("取消永久删除后再次打开会重新核对并恢复保留文件", async () => {
  const { prepare, remove } = setup();
  const dialog = await choosePermanent();
  fireEvent.change(dialog.getByRole("textbox"), { target: { value: preview.workId } });
  fireEvent.click(dialog.getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  const next = await open();
  expect(next.getByRole("radio", { name: /保留作品文件/ })).toBeChecked();
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(remove).not.toHaveBeenCalled();
});

it("提交中重复点击只发起一次移除，成功前不通知父组件", async () => {
  const { remove, deleted } = setup();
  let finish!: (value: typeof result) => void;
  remove.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const dialog = await open();
  const confirm = dialog.getByRole("button", { name: "确认移除" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(remove).toHaveBeenCalledTimes(1);
  expect(deleted).not.toHaveBeenCalled();
  await act(async () => finish(result));
  expect(deleted).toHaveBeenCalledTimes(1);
});

it("已提交后离开详情仍通知父组件处理原作品的结果", async () => {
  const { remove, deleted, change } = setup();
  let finish!: (value: typeof result) => void;
  remove.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  fireEvent.click((await open()).getByRole("button", { name: "确认移除" }));
  change({ ...work, id: "local:2", sourceType: "local" });
  await act(async () => finish(result));
  expect(deleted).toHaveBeenCalledExactlyOnceWith(result);
  expect(screen.queryByRole("alertdialog")).toBeNull();
});

it.each(["核对", "提交"])("%s失败后需重新核对，不能复用过期确认", async phase => {
  const { prepare, remove, deleted } = setup();
  if (phase === "核对") {
    prepare.mockRejectedValueOnce(new Error("核对失败"));
    fireEvent.click(screen.getByRole("button", entry));
  } else {
    remove.mockRejectedValueOnce(new Error("确认过期"));
    fireEvent.click((await open()).getByRole("button", { name: "确认移除" }));
  }
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(deleted).not.toHaveBeenCalled();
  prepare.mockResolvedValue({ ...preview, confirmationId: "fresh" });
  fireEvent.click(screen.getByRole("button", { name: "重新核对" }));
  fireEvent.click(await screen.findByRole("button", { name: "确认移除" }));
  await waitFor(() => expect(deleted).toHaveBeenCalledTimes(1));
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(remove).toHaveBeenLastCalledWith({ ...target, confirmationId: "fresh", deleteFiles: false });
});

it("切换作品后忽略上一部作品迟到的核对结果", async () => {
  const { prepare, remove, change } = setup();
  let finish!: (value: typeof preview) => void;
  prepare.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", entry));
  const next = { ...target, workId: "789012" };
  change({ ...work, id: "kikoeru:root-12:789012", externalId: next.workId, rjCode: "RJ789012",
    metadataJson: { kikoeruWorkId: next.workId } }, next);
  await act(async () => finish(preview));
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(remove).not.toHaveBeenCalled();
});

it("核对时取消再打开，迟到的旧确认不能恢复权限或替换新确认编号", async () => {
  const { prepare, remove, deleted } = setup();
  let finish!: (value: typeof preview) => void;
  prepare.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
    .mockResolvedValueOnce({ ...preview, confirmationId: "current", canDeleteFiles: false });
  fireEvent.click(screen.getByRole("button", entry));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消" }));
  const dialog = await open();
  await act(async () => finish(preview));
  expect(dialog.queryByRole("radio", { name: /同时永久删除作品目录/ })).toBeNull();
  fireEvent.click(dialog.getByRole("button", { name: "确认移除" }));
  await waitFor(() => expect(deleted).toHaveBeenCalledTimes(1));
  expect(remove).toHaveBeenCalledExactlyOnceWith({ ...target, confirmationId: "current", deleteFiles: false });
});
