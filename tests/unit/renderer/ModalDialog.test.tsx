import { createRef } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ModalDialog } from "../../../src/renderer/components/ModalDialog";

function renderDialog(options: { role?: "dialog" | "alertdialog"; withInitialFocus?: boolean } = {}) {
  const onClose = vi.fn();
  const cancelRef = createRef<HTMLButtonElement>();
  const rendered = render(
    <ModalDialog
      descriptionId="test-dialog-description"
      initialFocusRef={options.withInitialFocus ? cancelRef : undefined}
      onClose={onClose}
      role={options.role}
      titleId="test-dialog-title"
    >
      <h3 id="test-dialog-title">测试对话框</h3>
      <p id="test-dialog-description">说明文本</p>
      <input aria-label="输入" />
      <button ref={cancelRef} type="button">取消</button>
      <button type="button">确定</button>
    </ModalDialog>,
  );
  return { cancelRef, onClose, unmount: rendered.unmount };
}

describe("ModalDialog", () => {
  it("renders an accessible modal with title and description wired up", () => {
    renderDialog();

    const dialog = screen.getByRole("dialog", { name: "测试对话框" });
    expect(dialog.getAttribute("aria-describedby")).toBe("test-dialog-description");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("closes on Escape from anywhere inside the dialog", () => {
    const { onClose } = renderDialog();
    const input = screen.getByLabelText("输入");

    fireEvent.keyDown(input, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("lets the IME handle Escape before dismissing the dialog", () => {
    const { onClose } = renderDialog();
    const input = screen.getByLabelText("输入");
    expect(fireEvent.keyDown(input, { key: "Escape", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Escape", keyCode: 229 })).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("accepts backdrop taps but ignores drags, canceled presses and releases across the dialog boundary", () => {
    const { onClose } = renderDialog();
    const overlay = screen.getByRole("dialog").parentElement!;
    const input = screen.getByLabelText("输入");
    const pointer = (target: HTMLElement, type: string, clientX = 0) => {
      const event = new MouseEvent(type, { bubbles: true, clientX });
      fireEvent(target, Object.assign(event, { pointerId: 1, isPrimary: true }));
    };
    const release = (target = overlay) => {
      pointer(target, "pointerup", 2);
      fireEvent.click(overlay, { detail: 1 });
    };
    pointer(input, "pointerdown");
    release();
    pointer(overlay, "pointerdown");
    release(input);
    pointer(overlay, "pointerdown");
    pointer(overlay, "pointermove", 20);
    release();
    pointer(overlay, "pointerdown");
    pointer(overlay, "pointercancel");
    release();
    expect(onClose).not.toHaveBeenCalled();

    pointer(overlay, "pointerdown");
    release();
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(overlay); // 使用辅助技术或程序触发，无指针序列
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("focuses the initial focus target on mount and restores focus on unmount", () => {
    const outside = document.createElement("button");
    outside.textContent = "外部按钮";
    document.body.appendChild(outside);
    outside.focus();

    const { cancelRef, onClose, unmount } = renderDialog({ withInitialFocus: true });
    void onClose;
    expect(document.activeElement).toBe(cancelRef.current);

    unmount();
    // 关闭后焦点恢复到打开前的元素
    expect(document.activeElement).toBe(outside);
    document.body.removeChild(outside);
  });

  it("keeps the user's focus when late data changes the initial target", () => {
    const field = createRef<HTMLInputElement>();
    const dialog = (loaded: boolean) => (
      <ModalDialog titleId="title" initialFocusRef={loaded ? undefined : field} onClose={vi.fn()}>
        <h3 id="title">列表</h3>
        <button type="button">关闭</button>
        <input ref={field} aria-label="名称" />
      </ModalDialog>
    );
    const { rerender } = render(dialog(false));
    expect(field.current).toHaveFocus();
    rerender(dialog(true));
    expect(field.current).toHaveFocus();
  });

  it("keeps Tab focus inside the dialog (wraps from last to first and back)", () => {
    renderDialog({ withInitialFocus: true });
    const [input, cancel, confirm] = [
      screen.getByLabelText("输入"),
      screen.getByRole("button", { name: "取消" }),
      screen.getByRole("button", { name: "确定" }),
    ];

    confirm.focus();
    fireEvent.keyDown(confirm, { key: "Tab" });
    expect(document.activeElement).toBe(input);

    input.focus();
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(confirm);

    cancel.focus();
    // 中间的取消键不是边界：交给浏览器原生 Tab 顺序（jsdom 不移动焦点，也不应被圈定逻辑改动）
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(cancel);
  });

  it("supports the alertdialog role for destructive confirmations", () => {
    renderDialog({ role: "alertdialog" });

    expect(screen.getByRole("alertdialog", { name: "测试对话框" })).toBeTruthy();
  });
});
