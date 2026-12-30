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
