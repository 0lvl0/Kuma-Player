import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ContextMenu } from "../../../src/renderer/components/ContextMenu";

function openMenu() {
  const close = vi.fn();
  render(<ContextMenu point={{ x: 20, y: 30 }} label="列表操作" onClose={close} onEscape={vi.fn()}>
    <button role="menuitem"><span>第一项</span></button>
    <button role="menuitem" disabled>不可用</button>
    <button role="menuitem">最后一项</button>
  </ContextMenu>);
  return { close, menu: screen.getByRole("menu"), items: screen.getAllByRole("menuitem") };
}

it("菜单内部滚轮允许滚动，外部滚轮关闭菜单", () => {
  const { close, menu } = openMenu();
  fireEvent.wheel(screen.getByText("第一项"), { deltaY: 80 });
  fireEvent.wheel(menu, { deltaY: -80 });
  expect(close).not.toHaveBeenCalled();
  fireEvent.wheel(document.body, { deltaY: 80 });
  expect(close).toHaveBeenCalledOnce();
});

it("键盘跳转和循环时保持目标项可见并跳过禁用项", () => {
  const { items: [first, , last] } = openMenu();
  first.scrollIntoView = vi.fn();
  last.scrollIntoView = vi.fn();
  expect(first).toHaveFocus();
  fireEvent.keyDown(first, { key: "End" });
  expect(last).toHaveFocus();
  expect(last.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  fireEvent.keyDown(last, { key: "ArrowDown" });
  expect(first).toHaveFocus();
  expect(first.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  fireEvent.keyDown(first, { key: "ArrowDown" });
  expect(last).toHaveFocus();
});

it("缺少原生弹出层接口时使用可见的普通菜单", () => {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "showPopover");
  Object.defineProperty(HTMLElement.prototype, "showPopover", { configurable: true, value: undefined });
  try {
    const { menu } = openMenu();
    expect(menu).not.toHaveAttribute("popover");
    expect(menu).toBeVisible();
  } finally {
    if (original) Object.defineProperty(HTMLElement.prototype, "showPopover", original);
    else Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
  }
});
