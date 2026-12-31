import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ManageCollectionDialog, UrlInputDialog } from "../../../src/renderer/components/Dialogs";

function submitRename() {
  let reject!: (reason: Error) => void;
  const onSubmit = vi.fn(() => new Promise<void>((_, fail) => { reject = fail; }));
  const onCancel = vi.fn();
  const { unmount } = render(<ManageCollectionDialog name="原名" onCancel={onCancel} onSubmit={onSubmit} />);
  const dialog = screen.getByRole("dialog");
  const input = screen.getByLabelText("列表名称");
  fireEvent.change(input, { target: { value: "未保存草稿" } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  expect(onSubmit).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  expect(onSubmit).toHaveBeenCalledWith({ action: "rename", name: "未保存草稿" });
  return { dialog, input, onCancel, reject, unmount };
}

describe("ManageCollectionDialog", () => {
  it("keeps keyboard focus during submission and returns it to the draft after failure", async () => {
    const { dialog, input, onCancel, reject } = submitRename();
    expect(dialog).toHaveFocus();
    expect(fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true })).toBe(false);
    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(dialog.parentElement!);
    expect(onCancel).not.toHaveBeenCalled();

    reject(new Error("稍后重试"));
    expect(await screen.findByRole("alert")).toHaveTextContent("稍后重试");
    expect(input).toHaveFocus();
    expect(input).toHaveValue("未保存草稿");
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(screen.getByRole("button", { name: "重命名" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("does not reclaim focus from a newer dialog on rejection or unmount", async () => {
    const { reject, unmount } = submitRename();
    render(<UrlInputDialog title="添加来源" onCancel={vi.fn()} onSubmit={vi.fn()} />);
    const url = screen.getByPlaceholderText("http://nas.local:8888");
    expect(url).toHaveFocus();
    reject(new Error("稍后重试"));
    await screen.findByRole("alert");
    expect(url).toHaveFocus();
    unmount();
    expect(url).toHaveFocus();
  });
});
