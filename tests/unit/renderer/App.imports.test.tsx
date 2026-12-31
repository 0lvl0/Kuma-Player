import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { channels } from "../../../src/main/ipc/channels";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each(["ios", "android"])("%s 隐藏最后一份导入后仍能在来源中恢复，永久删除必须再次确认", async platform => {
  const root = { id: 7, name: "雨声", type: "local", workDirectoryDepth: 0, path: "/imports/batch/雨声",
    status: "available", imported: true, workCount: 1 };
  const manageImport = vi.fn(async (id, op) => {
    expect(id).toBe(root.id);
    root.status = op === "hide" ? "removed" : op === "restore" ? "available" : "deleted";
  });
  const invoke = vi.fn(async (channel: string) => {
    if (channel === channels.libraryListRoots) return root.status === "deleted" ? [] : [{ ...root }];
    if (channel === channels.settingsGet) return null;
    return [];
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal("dlsitePlayer", { invoke, on: () => () => {}, isMobile: true, isTauri: true, manageImport, platform });
  localStorage.setItem("mobile.showLocalLibrary", "true");
  render(<App />);
  const click = async (name: string | RegExp) => {
    const button = await screen.findByRole("button", { name });
    await act(async () => { fireEvent.click(button); });
  };
  await click("本机");
  const show = async (name: string) => {
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    await click(/^来源/);
    await click(name);
  };
  const hide = async () => {
    await show("隐藏 雨声");
    expect(screen.getByRole("alertdialog")).toHaveTextContent("仍占用本机空间");
    await click("隐藏作品");
  };
  await hide();
  await show("管理副本 雨声");
  await click("恢复作品");
  await hide();
  await show("管理副本 雨声");
  await click("删除副本");
  expect(manageImport.mock.calls).toEqual([[7, "hide"], [7, "restore"], [7, "hide"]]);
  expect(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消" })).toHaveFocus();
  await click("确认永久删除");
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(manageImport).toHaveBeenLastCalledWith(7, "delete");
  expect(screen.queryByRole("button", { name: /^来源/ })).toBeNull();
  expect(invoke).not.toHaveBeenCalledWith(channels.libraryScan, expect.anything());
});
