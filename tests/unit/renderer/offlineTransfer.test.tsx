import { fireEvent, render, screen, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { OfflineTransferView } from "../../../src/renderer/components/OfflineProgressBar";
import { readTransfer, type Transfer } from "../../../src/renderer/hooks/offlineTransfer";
import type { OfflineStore } from "../../../src/shared/offline";

const files = [
  { relativePath: "MP3/01.mp3", sizeBytes: 100 },
  { relativePath: "WAV/01.wav", sizeBytes: 400 },
  { relativePath: "字幕/01.lrc", sizeBytes: 50 },
];
const first: Transfer = {
  jobId: "a", workId: "kikoeru:root-1:42", title: "晚风", files,
  relativePath: files[0].relativePath, bytes: 50, fileBytes: 50, fileSize: 100, completed: 0, total: 3,
};
const speed = () => 50;

it("按实际顺序显示逐项进度，合计按字节计算，轮询只补充新完成的文件大小", async () => {
  const progress = vi.fn<OfflineStore["progress"]>()
    .mockResolvedValueOnce({ ...first, files: files.map(f => ({ ...f, sizeBytes: null })) })
    .mockResolvedValueOnce({ ...first, completed: 1, files: undefined, completedSizes: [110],
      bytes: 310, relativePath: files[1].relativePath, fileBytes: 200, fileSize: 400 });
  const store = { progress } as unknown as OfflineStore;
  const start = await readTransfer(store, null, { ...first, files: files.slice().reverse() }, speed);
  expect(start?.totalBytes).toBe(550);
  const update = await readTransfer(store, start, first, speed);
  expect(progress).toHaveBeenLastCalledWith({ knownJobId: "a", knownCompleted: 0 });
  expect(start?.files?.[0].sizeBytes).toBe(100);
  expect(update?.totalBytes).toBe(560);
  const cancel = vi.fn();
  render(<OfflineTransferView expanded transfer={update!} cancel={cancel} cancelling={false} />);
  const rows = screen.getAllByRole("listitem").map(row => within(row));
  expect(rows[0].getByText("110 B / 110 B")).toBeVisible();
  expect(rows[0].getByText("已完成")).toBeVisible();
  expect(rows[1].getByText("200 B / 400 B")).toBeVisible();
  expect(rows[1].getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  expect(rows[1].getByText("剩余约 4 秒")).toBeVisible();
  expect(rows[2].getByText("0 B / 50 B")).toBeVisible();
  expect(rows[2].getByText("等待中")).toBeVisible();
  expect(screen.getByText("310 B / 560 B")).toBeVisible();
  expect(screen.getByText("剩余约 5 秒")).toBeVisible();
  expect(screen.getByRole("progressbar", { name: "缓存进度" })).toHaveAttribute("aria-valuenow", "55");
  fireEvent.click(screen.getByRole("button", { name: "取消下载" }));
  expect(cancel).toHaveBeenCalledOnce();
});

it("切到另一来源的同名文件不保留旧任务大小，收到响应长度前不显示虚构进度或剩余时间", async () => {
  const unknown = { ...first, workId: "kikoeru:root-2:42", jobId: "b", fileSize: null,
    files: [{ ...files[0], sizeBytes: null }], total: 1 };
  const progress = vi.fn<OfflineStore["progress"]>().mockResolvedValueOnce(unknown)
    .mockResolvedValueOnce({ ...unknown, files: undefined, fileSize: 250 });
  const store = { progress } as unknown as OfflineStore;
  const initial = await readTransfer(store, first, first, speed);
  const view = (transfer: Transfer) => <OfflineTransferView expanded transfer={transfer} cancel={vi.fn()} cancelling={false} />;
  const { rerender } = render(view(initial!));
  expect(screen.getAllByText("50 B / 大小未知")).toHaveLength(2);
  for (const meter of screen.getAllByRole("progressbar")) expect(meter).not.toHaveAttribute("aria-valuenow");
  expect(screen.getAllByText("剩余时间未知")).toHaveLength(2);
  const updated = await readTransfer(store, initial, undefined, speed);
  rerender(view(updated!));
  expect(screen.getAllByText("50 B / 250 B")).toHaveLength(2);
  expect(screen.getAllByText("剩余约 4 秒")).toHaveLength(2);
});
