import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearWorkImages, prepareWorkImages, trimWorkImages, updateWorkImages, watchWorkImage } from "../../../src/renderer/hooks/workImages";
import { gatewayReady } from "../../../src/renderer/tauri/mediaRecovery";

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
  expect(read).toHaveBeenCalledTimes(65);
  expect(read).not.toHaveBeenCalledWith(url(65));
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

it("详情慢滑时先交付原图，等滑动结束后再缩图", async () => {
  vi.stubGlobal("Image", class {
    naturalWidth = 2000;
    naturalHeight = 1500;
    decode() { return Promise.resolve(); }
  });
  const strip = document.createElement("div");
  strip.className = "work-detail-strip";
  strip.dataset.turning = "";
  document.body.append(strip);
  const draw = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const large = vi.fn(), small = vi.fn();
  const leave = watchWorkImage(url(2), {priority:0, preview:false, show:large});
  const stop = preview(url(2), small);
  try {
    await vi.advanceTimersByTimeAsync(650);
    expect(large).toHaveBeenCalledWith("blob:work/1", false);
    expect(draw).not.toHaveBeenCalled();
    expect(small).not.toHaveBeenCalled();
    delete strip.dataset.turning;
    await vi.advanceTimersByTimeAsync(180);
    expect(draw).toHaveBeenCalledOnce();
    expect(small).toHaveBeenCalledOnce();
    expect(read).toHaveBeenCalledOnce();
  } finally {
    draw.mockRestore();
    strip.remove();
    leave(); stop();
  }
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
  for (let i = 1; i <= 192; i++) {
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

it("后台读取占满时，点选新图直接开始，同图的原图和预览只读取一次", async () => {
  const gate = pendingImage();
  read.mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise);
  const end = prepareWorkImages([0, 1, 2, 3].map(i => ({ url: url(i) })));
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  const selected = vi.fn();
  const stop = watchWorkImage(url(3), { priority: 0, preview: false, show: selected });
  const close = preview(url(3));
  await tick();
  expect(read.mock.calls.map(([src]) => src)).toEqual([url(0), url(1), url(3)]);
  expect(selected).toHaveBeenCalledOnce();
  gate.resolve(jpeg());
  await tick();
  expect(read).toHaveBeenCalledTimes(4);
  close(); stop(); end();
});

it("滚动、拖动和播放缓冲让后台队列暂停，交互结束自动继续", async () => {
  const root = document.createElement("div");
  const video = document.createElement("video");
  const paused = vi.spyOn(video, "paused", "get").mockReturnValue(false);
  root.append(video);
  document.body.append(root);
  const end = prepareWorkImages([{ url: url(1) }, { url: url(2) }]);
  try {
    await vi.advanceTimersByTimeAsync(200);
    root.dataset.catalogScrolling = "";
    paused.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(200);
    delete root.dataset.catalogScrolling;
    root.dataset.turning = "";
    await vi.advanceTimersByTimeAsync(2000);
    expect(read).not.toHaveBeenCalled();
    delete root.dataset.turning;
    await vi.advanceTimersByTimeAsync(110);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    end(); paused.mockRestore(); root.remove();
  }
});

it("超过原图预算后保留小图，后台和切页不重读，只有打开大图才补一次", async () => {
  vi.stubGlobal("Image", class {
    naturalWidth = 1200;
    naturalHeight = 900;
    decode() { return Promise.resolve(); }
  });
  const context = vi.spyOn(HTMLCanvasElement.prototype, "getContext")
    .mockReturnValue({ drawImage() {} } as unknown as CanvasRenderingContext2D);
  const encode = vi.spyOn(HTMLCanvasElement.prototype, "toBlob")
    .mockImplementation(resolve => resolve(new Blob(["small"])));
  // Keep the test small while accounting for ten 24 MiB IPC responses.
  read.mockImplementation(async () => Object.defineProperty(jpeg(), "byteLength", { value: 24 << 20 }));
  const album = Array.from({length: 10}, (_, i) => ({url:url(i)}));
  const end = prepareWorkImages(album);
  const first = vi.fn(), again = vi.fn();
  const stop = preview(url(0), first);
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(10);
    expect(revoke).toHaveBeenCalled();
    const repeat = prepareWorkImages(album);
    const leave = preview(url(1), again);
    await tick();
    expect(again).toHaveBeenCalledWith(expect.stringMatching(/^blob:/), true);
    expect(read).toHaveBeenCalledTimes(10);
    const full = watchWorkImage(url(1), { priority: 0, preview: false, show: vi.fn() });
    await tick();
    expect(read).toHaveBeenCalledTimes(11);
    expect(again).toHaveBeenCalledOnce();
    expect(encode).toHaveBeenCalledTimes(10);
    full(); leave(); repeat();
  } finally {
    stop(); end(); context.mockRestore(); encode.mockRestore();
    read.mockImplementation(async () => jpeg());
  }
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


it("缓冲期间缩图让出读取名额，连续两次点图都能立刻交付，结束后才续预读", async () => {
  const gate = pendingImage();
  read.mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise);
  const end = prepareWorkImages([0,1,2,3,4].map(i => ({ url: url(i) })));
  const tiny = vi.fn();
  const first = preview(url(0), tiny);
  const audio = document.createElement("audio");
  const paused = vi.spyOn(audio, "paused", "get").mockReturnValue(false);
  const done = [end, first];
  try {
    await tick();
    expect(read).toHaveBeenCalledTimes(2);
    document.body.append(audio);
    gate.resolve(jpeg());
    await tick();
    for (const i of [2, 3]) {
      const full = vi.fn();
      done.push(watchWorkImage(url(i), { priority: 0, preview: false, show: full }));
      await tick();
      expect(full).toHaveBeenCalledOnce();
      expect(read).toHaveBeenLastCalledWith(url(i));
    }
    await vi.advanceTimersByTimeAsync(1100);
    expect(read).toHaveBeenCalledTimes(4);
    expect(tiny).not.toHaveBeenCalled();
    paused.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(110);
    expect(read).toHaveBeenCalledTimes(5);
    expect(tiny).toHaveBeenCalledOnce();
  } finally {
    paused.mockRestore();
    audio.remove();
    done.forEach(close => close());
  }
});

it("一张缩图正在解码时限定后台积压，刚进入视野的缩图先于后台队列完成", async () => {
  const gate = pendingImage();
  const decode = vi.fn().mockImplementationOnce(() => gate.promise);
  vi.stubGlobal("Image", class { decode = decode; });
  const end = prepareWorkImages([0,1,2,3,4,5].map(i => ({ url: url(i) })));
  await tick();
  expect(decode).toHaveBeenCalledOnce();
  expect(read).toHaveBeenCalledTimes(2);
  const shown = vi.fn();
  const select = watchWorkImage(url(4), { priority: 0, preview:false, show:shown });
  const thumb = vi.fn();
  const see = preview(url(4), thumb);
  await tick();
  expect(read).toHaveBeenCalledTimes(3);
  expect(shown).toHaveBeenCalledOnce();
  expect(thumb).not.toHaveBeenCalled();
  expect(decode).toHaveBeenCalledOnce();
  gate.resolve(jpeg());
  await tick();
  expect(thumb).toHaveBeenCalledOnce();
  expect(thumb.mock.invocationCallOrder[0]).toBeLessThan(decode.mock.invocationCallOrder[2]);
  expect(read).toHaveBeenCalledTimes(6);
  see(); select(); end();
});

it("内存压力只回收闲置图片和预热，保留用户仍在等待的图片，不发失败通知", async () => {
  const gate = pendingImage();
  read.mockImplementationOnce(() => gate.promise).mockImplementationOnce(() => gate.promise);
  const end = prepareWorkImages([0,1,2].map(i => ({ url:url(i) })));
  const full = vi.fn();
  const stop = watchWorkImage(url(0), {priority:0, preview:false, show:full});
  const thumb = vi.fn();
  const small = preview(url(0),thumb);
  await tick();
  trimWorkImages();
  expect(full).not.toHaveBeenCalled();
  expect(thumb).not.toHaveBeenCalled();
  gate.resolve(jpeg());
  await tick();
  expect(full).toHaveBeenCalledExactlyOnceWith("blob:work/1",false);
  expect(thumb).toHaveBeenCalledExactlyOnceWith("blob:work/1",false);
  expect(read).toHaveBeenCalledTimes(2);
  expect(revoke).not.toHaveBeenCalled();
  stop(); small();
  trimWorkImages();
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:work/1");
  end();
});

it("离开十分钟仍先交付旧图，校验等空闲再做，失败也不撤掉已显示的原图", async () => {
  const first = vi.fn();
  const release = watchWorkImage(url(1), { priority:0, preview:false, show:first });
  await tick();
  release();
  await vi.advanceTimersByTimeAsync(600_001);
  const again = vi.fn();
  document.body.dataset.panning = "";
  read.mockRejectedValueOnce(new Error("offline"));
  const close = watchWorkImage(url(1), { priority:0, preview:false, show:again });
  try {
    expect(again).toHaveBeenCalledExactlyOnceWith("blob:work/1",true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toHaveBeenCalledTimes(1);
    delete document.body.dataset.panning;
    await vi.advanceTimersByTimeAsync(110);
    expect(read).toHaveBeenCalledTimes(2);
    expect(again).toHaveBeenCalledOnce();
    expect(revoke).not.toHaveBeenCalled();
  } finally {
    close();
    delete document.body.dataset.panning;
  }
});

it("缩图读取正在等待重试时，主动点开原图不等后台退避计时", async () => {
  read.mockRejectedValueOnce(new Error("temporary"));
  const stop = preview(url(1));
  await tick();
  expect(read).toHaveBeenCalledOnce();
  const shown = vi.fn();
  const close = watchWorkImage(url(1), {priority:0, preview:false, show:shown});
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  expect(shown).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2_000);
  expect(read).toHaveBeenCalledTimes(2);
  close(); stop();
});

it("断网重试耗尽后，网关恢复只补已挂载的缩图，同图多个视图只读一次", async () => {
  const offline = new Error("offline");
  read.mockRejectedValueOnce(offline).mockRejectedValueOnce(offline).mockRejectedValueOnce(offline);
  const a = vi.fn(), b = vi.fn();
  const first = preview(url(1), a);
  const second = preview(url(1), b);
  await tick();
  await vi.advanceTimersByTimeAsync(3000);
  expect(read).toHaveBeenCalledTimes(3);
  expect(a).toHaveBeenCalledExactlyOnceWith(null, false);
  read.mockRejectedValueOnce(offline);
  const warm = prepareWorkImages([{ url: url(2) }]);
  await tick();
  window.dispatchEvent(new CustomEvent(gatewayReady, {detail: {reason: "online"}}));
  await tick();
  expect(read).toHaveBeenCalledTimes(5);
  expect(read).toHaveBeenLastCalledWith(url(1));
  expect(a).toHaveBeenLastCalledWith("blob:work/1", false);
  expect(b.mock.calls).toEqual(a.mock.calls);
  first(); second(); warm();
});

it("收到原图更新后无需等重试，清除旧计时，保留其它图片的重试延迟", async () => {
  read.mockRejectedValueOnce("offline").mockRejectedValueOnce("offline");
  const a = vi.fn(), b = vi.fn();
  const first = preview(url(1), a);
  const second = preview(url(2), b);
  await tick();
  expect(read).toHaveBeenCalledTimes(2);
  updateWorkImages("1".padStart(64, "0"));
  await tick();
  expect(a).toHaveBeenCalledExactlyOnceWith("blob:work/1", false);
  expect(b).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(read).toHaveBeenCalledTimes(4);
  expect(b).toHaveBeenCalledExactlyOnceWith("blob:work/2", false);
  first(); second();
});
