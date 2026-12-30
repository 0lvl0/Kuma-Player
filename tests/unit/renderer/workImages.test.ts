import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearWorkImages, prepareWorkImages, watchWorkImage } from "../../../src/renderer/hooks/workImages";

const url = (i: number) => "http://127.0.0.1:5241/kuma/" + "a".repeat(32) + "/image" + String(i).padStart(96, "0") + "/file.jpg";
const jpeg = () => new Uint8Array([255, 216, 255, 217]).buffer;
const read = vi.fn(async (_url: string) => jpeg() as ArrayBuffer);
const revoke = vi.fn();
const tick = () => vi.advanceTimersByTimeAsync(0);
const preview = (src: string, show = vi.fn()) => watchWorkImage(src, { priority: 2, preview: true, show });

function pendingImage() {
  let resolve!: (data: ArrayBuffer) => void;
  const promise = new Promise<ArrayBuffer>(finish => { resolve = finish; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
  let next = 0;
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL() { return "blob:work/" + ++next; }
    static revokeObjectURL = revoke;
  });
  vi.stubGlobal("dlsitePlayer", { readWorkImage: read, isTauri: true, platform: "darwin" });
});

afterEach(() => {
  clearWorkImages();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("大图集只预热首批，先满足当前图，离开后取消未开始的任务", async () => {
  const gate = pendingImage();
  read.mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise);
  const stop = prepareWorkImages(Array.from({length:100}, (_, i) => ({url:url(i),cover:i===0})));
  const show = vi.fn();
  const close = watchWorkImage(url(62), {priority:0,preview:false,show});
  await tick();
  expect(read.mock.calls.map(call=>call[0])).toEqual([url(62),url(0)]);
  stop();
  gate.resolve(jpeg());
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  expect(show).toHaveBeenCalledOnce();
  close();
  const end = prepareWorkImages(Array.from({length:100}, (_, i) => ({url:url(i),cover:i===0})));
  await tick();
  expect(read).toHaveBeenCalledTimes(14);
  end();
});

it("预取失败后可见缩略图能重试，多个视图共用同一次恢复", async () => {
  read.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("network"));
  const end = prepareWorkImages([{url:url(0)}]);
  await tick();
  const a = vi.fn(), b = vi.fn();
  const stopA = preview(url(0),a);
  const stopB = preview(url(0),b);
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(701);
  expect(read).toHaveBeenCalledTimes(3);
  expect(a).toHaveBeenCalledWith("blob:work/1",false);
  expect(a.mock.calls).toEqual(b.mock.calls);
  stopA(); stopB(); end();
});

it("本机缩略图生成失败时保留原图，不重复下载", async () => {
  vi.stubGlobal("Image", class {
    naturalWidth = 1200;
    naturalHeight = 900;
    decode() { return Promise.resolve(); }
  });
  const fail = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockImplementationOnce(() => { throw new Error("canvas unavailable"); });
  const large = vi.fn(), small = vi.fn();
  const leave = watchWorkImage(url(2), {priority:0, preview:false, show:large});
  const stop = preview(url(2), small);
  await vi.advanceTimersByTimeAsync(3000);
  expect(fail).toHaveBeenCalledOnce();
  fail.mockRestore();
  expect(read).toHaveBeenCalledOnce();
  expect(large).toHaveBeenCalledWith("blob:work/1",false);
  expect(small.mock.calls).toEqual(large.mock.calls);
  expect(revoke).not.toHaveBeenCalled();
  leave(); stop();
});

it("缓存清空后旧请求不回填，不会让正在等图的组件一直处于加载中", async () => {
  const gate = pendingImage();
  read.mockImplementationOnce(() => gate.promise);
  const old = vi.fn();
  const leave = preview(url(0),old);
  await tick();
  clearWorkImages();
  expect(old).toHaveBeenCalledWith(null,false);
  const now = vi.fn();
  const stop = preview(url(0),now);
  gate.resolve(jpeg());
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  expect(old).toHaveBeenCalledOnce();
  expect(now).toHaveBeenCalledWith("blob:work/1",false);
  leave(); stop();
});

it("按预算淘汰闲置资源，仍在显示的图保留到最后一个读者离开", async () => {
  const stop = preview(url(0));
  await tick();
  for (let i = 1; i <= 50; i++) {
    const done = preview(url(i));
    await tick();
    done();
  }
  expect(revoke).toHaveBeenCalledWith("blob:work/2");
  expect(revoke).not.toHaveBeenCalledWith("blob:work/1");
  clearWorkImages();
  expect(revoke).not.toHaveBeenCalledWith("blob:work/1");
  stop();
  expect(revoke).toHaveBeenCalledWith("blob:work/1");
});

it("账号或签名变化不复用，移动端不额外预取", async () => {
  const suffix = url(0).replace(/0{96}/, "1".repeat(64)+"."+"a".repeat(44));
  const other = suffix.replace(".aaaa", ".bbbb");
  const done = prepareWorkImages([{url:suffix}, {url:other}, {url:suffix}]);
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  done();
  window.dlsitePlayer.isMobile = true;
  prepareWorkImages([{url:url(5)}])();
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
});
