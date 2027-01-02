import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import type { NasDownloadJob, NasDownloadNativeConfig } from "../../../src/shared/nasDownload";
import { NasDownloadCenter, jobFeedback } from "../../../src/renderer/components/NasDownloadCenter";
import { nasDownloadTargetKey, nasJobSummary } from "../../../src/renderer/hooks/nasJobStatus";
import { useNasDownloadJobs } from "../../../src/renderer/hooks/useNasDownloadJobs";

const target: NasDownloadNativeConfig = {
  mode: "native", serviceUrl: "https://catalog.invalid", hasToken: false, rootFolderName: "Voice",
  watcherEnabled: true, kikoeruRootId: 2, independentServiceUrl: "", independentHasToken: false,
};
const queued: NasDownloadJob = {
  id: "job-1", workId: "RJ100001", title: "沿海慢车", sourceUrl: "https://asmr.one", state: "preparing",
  totalFiles: 4, completedFiles: 0, totalBytes: 80, downloadedBytes: 0, serverAccepted: true,
  currentFile: null, error: null, destination: null, createdAt: "", updatedAt: "",
};
const completed = { ...queued, state: "completed", completedFiles: 4, succeededFiles: 4, failedFiles: 0 } as const;
let listed: NasDownloadJob[];
const list = vi.fn(async () => listed);
const start = vi.fn(async () => queued);
const open = vi.fn();
function Reader({ config = target }: { config?: NasDownloadNativeConfig }) {
  const { perform, jobs } = useNasDownloadJobs(true, nasDownloadTargetKey(config), config);
  return <>
    <button disabled={!jobs} onClick={() => void perform("enqueue", queued)}>开始下载</button>
    <button onClick={() => void perform("retry", { jobId: queued.id })}>手动重试</button>
  </>;
}
function app(show = true, config = target) {
  return <NasDownloadCenter rootId={2} onOpenJobs={open}>{show && <Reader config={config} />}</NasDownloadCenter>;
}
beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  listed = [{...completed, title:"历史任务", id:"other"}];
  vi.stubGlobal("dlsitePlayer", { isTauri: true, supportsNasDownload: true, invoke: async (channel: string) => {
    if (channel === channels.nasDownloadConfig) return target;
    if (channel === channels.nasDownloadJobs) return list();
    if (channel === channels.nasDownloadEnqueue || channel === channels.nasDownloadRetry) return start();
    throw Error(channel);
  } });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); localStorage.clear(); });
const tick = async (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = async (name: string) => {
  const button = screen.getByRole("button", { name });
  expect(button).toBeEnabled();
  await act(async () => { fireEvent.click(button); });
};

it("提交后离开详情仍只轮询一份，核对入库后提示一次，历史任务不弹窗", async () => {
  const view = render(app());
  await tick();
  expect(list).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("status")).toBeNull();
  await click("开始下载");
  expect(screen.getByRole("status")).toHaveTextContent("RJ100001 · 已提交下载");
  expect(screen.getByRole("status")).not.toHaveTextContent(queued.title);
  expect(screen.getByRole("status")).toHaveTextContent("可以关闭此页或退出播放器");
  view.rerender(app(false));
  listed = [completed];
  await tick(3050);
  expect(list).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("status")).toHaveTextContent("RJ100001 · 已下载完成");
  expect(screen.getByRole("status")).toHaveTextContent("共 4 个文件 · 成功 4 · 失败 0");
  await tick(6100);
  expect(screen.queryByRole("status")).toBeNull();
  view.rerender(app());
  await tick();
  expect(screen.queryByRole("status")).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
});

it("退出后再次启动只按 RJ 号补报自己提交的任务，不保存作品名或同步链接", async () => {
  const view = render(app());
  await tick();
  await click("开始下载");
  view.unmount();
  const stored = JSON.stringify(localStorage);
  expect(stored).toContain(queued.workId);
  expect(stored).not.toContain(queued.title);
  expect(stored).not.toContain(queued.sourceUrl);
  listed = [...listed, completed];
  const restarted = render(app(false));
  await tick();
  expect(screen.getByRole("status")).toHaveTextContent("RJ100001 · 已下载完成");
  restarted.unmount();
  render(app(false));
  await tick();
  expect(screen.queryByRole("status")).toBeNull();
  expect(start).toHaveBeenCalledTimes(1);
});

it("回执未确认时不承诺退出，网络恢复后只读复核，手动重试后仍能收到结果", async () => {
  start.mockResolvedValueOnce({...queued,serverAccepted:false,error:"回执未确认"});
  render(app());
  await tick();
  await click("开始下载");
  expect(screen.getByRole("status")).toHaveTextContent("尚未收到服务端确认");
  expect(screen.queryByText(/可以关闭/)).toBeNull();
  list.mockRejectedValueOnce(new Error("网络中断"));
  await tick(3100);
  expect(start).toHaveBeenCalledTimes(1);
  listed = [{ ...queued, state: "failed", retryInSeconds: null, succeededFiles: 2, failedFiles: 1 }];
  await act(async () => { window.dispatchEvent(new Event("online")); });
  expect(screen.getByRole("alert")).toHaveTextContent("RJ100001 · 下载未完成");
  expect(screen.getByRole("alert")).toHaveTextContent("成功 2 · 失败 1 · 未完成 1");
  await click("查看任务");
  expect(open).toHaveBeenCalledWith(queued.id);
  await click("手动重试");
  listed = [completed];
  await tick(3100);
  expect(screen.getByRole("status")).toHaveTextContent("已下载完成");
  expect(start).toHaveBeenCalledTimes(2);
});

it("切换目标后不显示之前的任务，切回才恢复跟踪", async () => {
  const view = render(app());
  await tick();
  await click("开始下载");
  listed = [completed];
  view.rerender(app(true, {...target,rootFolderName:"另一目录"}));
  await tick();
  expect(screen.queryByRole("status")).toBeNull();
  view.rerender(app());
  await tick();
  expect(screen.getByRole("status")).toHaveTextContent("已下载完成");
});

it("已处理不等于成功，附件未核实、等待扫描、旧服务和自动重试分别处理", () => {
  expect(nasJobSummary({ ...queued, state: "failed", completedFiles: 2 }, true)).not.toMatch(/成功|失败 2/);
  expect(nasJobSummary({ ...queued, state: "failed", completedFiles: 2 }, false)).toContain("成功 2 · 2 项待核实");
  const uncertain = jobFeedback({...completed, succeededFiles:3, failedFiles:undefined}, true, "accepted");
  expect(uncertain.notice?.detail).toContain("成功 3 · 1 个附件待核实");
  expect(uncertain.notice?.status).toBe("音视频已入库");
  expect(jobFeedback({...queued,state:"scan_pending"},true,"submitted").notice?.status).toBe("正在核对入库");
  expect(jobFeedback({...queued,error:"状态读取失败"},true,"submitted").notice).toBeUndefined();
  expect(jobFeedback({...queued,state:"scan_pending"},true,"accepted").notice).toBeUndefined();
  const saved = jobFeedback({...completed,state:"scan_pending"},false,"accepted");
  expect(saved.notice?.detail).toContain("等待入库");
  expect(jobFeedback(completed,false,"saved").notice).toBeUndefined();
  const error = {...queued,state:"failed",retryInSeconds:300} as const;
  expect(jobFeedback(error,false,"retry").notice).toBeUndefined();
  expect(jobFeedback({...error,resubmitRequired:true,retryInSeconds:null},true,"accepted").notice?.detail).toContain("重新选择文件");
});

it("提交请求尚未返回时离开详情，仍跟踪同一份回执", async () => {
  let finish!: (result: NasDownloadJob) => void;
  start.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const view = render(app());
  await tick();
  await click("开始下载");
  view.rerender(app(false));
  expect(screen.queryByRole("status")).toBeNull();
  await act(async () => finish(queued));
  expect(screen.getByRole("status")).toHaveTextContent("已提交下载");
  listed = [completed];
  await tick(3050);
  expect(screen.getByRole("status")).toHaveTextContent("已下载完成");
  expect(start).toHaveBeenCalledTimes(1);
});

it("弹窗遮挡时不消耗结果，多份任务在重启后分别提示", async () => {
  const view = render(app());
  await tick();
  await click("开始下载");
  await click("关闭下载通知");
  start.mockResolvedValueOnce({ ...queued, id: "job-2", title: "雨后", workId: "rj1000002" });
  await click("开始下载");
  await click("关闭下载通知");
  const dialog = document.createElement("section");
  dialog.setAttribute("aria-modal", "true");
  document.body.appendChild(dialog);
  try {
    listed = [completed, { ...completed, id: "job-2", title: "雨后", workId: "rj1000002" }];
    await tick(3200);
    expect(screen.queryByRole("status")).toBeNull();
    view.unmount();
    const next = render(app(false));
    await tick();
    expect(screen.queryByRole("status")).toBeNull();
    dialog.hidden = true;
    await tick();
    expect(screen.getByRole("status")).toHaveTextContent("RJ100001 · 已下载完成");
    next.unmount();
    render(app(false));
    await tick();
    expect(screen.getByRole("status")).toHaveTextContent("RJ01000002 · 已下载完成");
    await click("关闭下载通知");
    expect(screen.queryByRole("status")).toBeNull();
  } finally { dialog.remove(); }
});

it("暂时缺少的任务会只读复查，持续缺失只提示核对，绝不重新提交", async () => {
  const view = render(app());
  await tick();
  await click("开始下载");
  view.rerender(app(false));
  listed = [];
  await tick(3100);
  for (let i = 0; i < 3; i++) await tick(10050);
  expect(screen.getByRole("alert")).toHaveTextContent("RJ100001 · 未找到原下载任务");
  expect(screen.getByRole("alert")).not.toHaveTextContent(/成功|失败/);
  expect(start).toHaveBeenCalledTimes(1);
  const calls = list.mock.calls.length;
  await tick(30000);
  expect(list).toHaveBeenCalledTimes(calls);
});

it("通知跟随底栏和播放条，展开播放器时忽略滑入动画的位移", async () => {
  let resize!: () => void;
  const disconnect = vi.fn();
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { resize = callback; }
    observe() {}
    unobserve() {}
    disconnect = disconnect;
  });
  const view = render(<NasDownloadCenter rootId={2} onOpenJobs={open}>
    <main className="app-shell"><section className="workspace"><Reader /></section></main>
  </NasDownloadCenter>);
  const workspace = view.container.querySelector<HTMLElement>(".workspace")!;
  let reserved = 59;
  vi.spyOn(workspace, "getBoundingClientRect").mockImplementation(() =>
    new DOMRect(0, 0, window.innerWidth, window.innerHeight - reserved));
  await tick();
  await click("开始下载");
  const notice = screen.getByRole("status").closest<HTMLElement>(".download-notice")!;
  const offset = () => notice.style.getPropertyValue("--download-offset");
  expect(offset()).toBe("59px");
  reserved += 62;
  resize();
  expect(offset()).toBe("121px");
  const player = document.createElement("section");
  player.className = "mobile-player";
  const controls = document.createElement("section");
  controls.className = "mobile-transport";
  Object.defineProperty(controls, "offsetTop", { value: window.innerHeight - 205 });
  player.append(controls);
  workspace.append(player);
  await tick();
  expect(offset()).toBe("205px");
  player.remove();
  await tick();
  expect(offset()).toBe("121px");
  await click("关闭下载通知");
  expect(disconnect).toHaveBeenCalledOnce();
});
