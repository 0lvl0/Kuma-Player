import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MobileLists } from "../../../src/renderer/mobile/MobileLists";

const list = { id: 42, name: "睡前听", workIds: ["work-1"] };

function directory(collections = [list], mobile = false) {
  vi.stubGlobal("dlsitePlayer", { isMobile: mobile });
  const onCreate = vi.fn(async (_name: string) => true);
  const onNavigate = vi.fn();
  const onManage = vi.fn();
  render(<MobileLists creating={false} collections={collections}
    onNavigate={onNavigate} onCreate={onCreate} onManage={onManage} />);
  return { onCreate, onNavigate, onManage };
}

afterEach(() => vi.unstubAllGlobals());

it("空目录仍可切换播放列表分类，创建失败保留名称，重试成功再收起", async () => {
  const { onCreate, onNavigate } = directory([]);
  const tabs = within(screen.getByRole("group", { name: "播放列表分类" }));
  expect(tabs.getByRole("button", { pressed: true })).toHaveAccessibleName("自建列表");
  expect(screen.getByText("还没有自建列表")).toBeVisible();
  fireEvent.click(tabs.getByRole("button", { name: "我喜欢的" }));
  expect(onNavigate).toHaveBeenCalledWith("favorites");

  fireEvent.click(screen.getByRole("button", { name: "新建列表" }));
  const input = screen.getByRole("textbox", { name: "新列表名称" });
  const create = screen.getByRole("button", { name: "创建" });
  expect(input).toHaveFocus();
  fireEvent.change(input, { target: { value: "   " } });
  expect(create).toBeDisabled();
  fireEvent.change(input, { target: { value: " 通勤听 " } });
  onCreate.mockResolvedValueOnce(false);
  fireEvent.click(create);
  expect(onCreate).toHaveBeenCalledWith("通勤听");
  await onCreate.mock.results[0].value;
  expect(input).toHaveValue(" 通勤听 ");
  fireEvent.click(create);
  await waitFor(() => expect(input).not.toBeInTheDocument());
});

it("新建列表时先让输入法取消候选，再按 Esc 才放弃名称", () => {
  const { onCreate } = directory();
  fireEvent.click(screen.getByRole("button", { name: "新建列表" }));
  const input = screen.getByRole("textbox", { name: "新列表名称" });
  fireEvent.change(input, { target: { value: "通勤听" } });
  expect(fireEvent.keyDown(input, { key: "Escape", isComposing: true })).toBe(true);
  expect(fireEvent.keyDown(input, { key: "Escape", keyCode: 229 })).toBe(true);
  expect(input).toHaveFocus();
  expect(input).toHaveValue("通勤听");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(input).not.toBeInTheDocument();
  expect(onCreate).not.toHaveBeenCalled();
});

it.each([true, false])("列表行进入详情，铅笔单独打开管理，移动端 %s", mobile => {
  const { onManage, onNavigate } = directory([list], mobile);
  const open = screen.getByRole("button", { name: mobile ? "睡前听 1 部" : "睡前听" });
  expect(open).toHaveTextContent("1 部");
  fireEvent.click(open);
  fireEvent.click(screen.getByRole("button", { name: "管理睡前听" }));
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith("collection:42");
  expect(onManage).toHaveBeenCalledExactlyOnceWith(list, "manage");
  if (mobile) {
    fireEvent.contextMenu(open);
    expect(screen.queryByRole("menu")).toBeNull();
  }
});

it("桌面右键菜单保留重命名和删除入口，退出菜单时焦点回到原行", () => {
  const { onNavigate, onManage } = directory();
  const open = screen.getByRole("button", { name: "睡前听" });
  fireEvent.contextMenu(open.parentElement!);
  const menu = screen.getByRole("menu", { name: "列表操作" });
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(menu).not.toBeInTheDocument();
  expect(open).toHaveFocus();

  for (const [label, action] of [["重命名", "rename"], ["删除列表", "delete"]]) {
    fireEvent.contextMenu(open);
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    expect(onManage).toHaveBeenLastCalledWith(list, action);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(open).toHaveFocus();
  }
  expect(onNavigate).not.toHaveBeenCalled();
});
