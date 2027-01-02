// node tests/mobile/settings-back.mjs — production renderer with a local silent track and synthetic AppKit samples.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '"https://player.invalid/"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import "./src/renderer/main";
    import "./src/renderer/tauri/mobile.css";
    import { gallerySwipeRouter } from "./src/renderer/hooks/reelGesture";
    window.routeSwipe = gallerySwipeRouter();
  ` },
});

async function exercise(browser, platform, width, height, deviceScaleFactor = 1) {
  const mobile = platform === "ios" || platform === "android";
  const mac = platform === "darwin";
  const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor, hasTouch: !mac, isMobile: mobile });
  const errors = [];
  page.setDefaultTimeout(4000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  await page.route("**/*", route => route.request().isNavigationRequest() ? route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="zh-CN" class="${mobile ? "mobile-app" : ""}">
      <meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>`,
  }) : route.abort());
  await page.goto("https://player.invalid/");
  await page.evaluate(({ mobile, platform }) => {
    // PCM WAV, mono, 8 kHz, 16-bit. Exercise the actual audio element.
    const seconds = 60;
    const size = seconds * 16000;
    const header = new Uint32Array([0x46464952, size + 36, 0x45564157, 0x20746d66, 16,
      0x00010001, 8000, 16000, 0x00100002, 0x61746164, size]);
    const url = URL.createObjectURL(new Blob([header, new Uint8Array(size)], { type: "audio/wav" }));
    const work = { id: "test", title: "潮声", sourceType: "local", workKind: "folder",
      language: "zh", audioCount: 1, imageCount: 0, videoCount: 0, lastPlayedAt: new Date().toISOString(),
      mediaFiles: [{ type: "audio", path: "海岸.wav", relativePath: "海岸.wav", durationMs: seconds * 1000, url }],
      subtitleFiles: Array.from({ length: 32 }, (_, i) => ({ path: i + ".lrc", relativePath: i + ".lrc", url })) };
    window.dlsitePlayer = { isTauri: true, isMobile: mobile, platform, supportsNasDownload: mobile, supportsMediaCache: mobile,
      on: () => () => {},
      offline: { list: async () => ({ albums: [], availableBytes: 1e9 }), progress: async () => null },
      async invoke(channel) {
        if (channel === "library:listWorks") return [work];
        if (channel === "favorite:list") return [{ id: work.id, remote: null }];
        if (channel === "collection:list" && mobile) return Array.from({ length: 30 }, (_, i) =>
          ({ id: i + 1, name: "列表 " + (i + 1), workIds: [work.id] }));
        if (channel === "settings:get") return null;
        return [];
      },
    };
  }, { mobile, platform });
  await page.addStyleTag({content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text});
  await page.addScriptTag({content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text});
  const nav = page.locator(mobile ? ".mobile-tabs" : ".sidebar");
  const navigate = name => nav.getByRole("button", { name, exact: true }).click();
  await page.locator(".work-card-main").click();
  await page.getByRole("button", { name: /播放音轨/ }).first().click();
  await page.waitForFunction(() => document.querySelector("audio")?.currentTime > 0);
  await page.locator(".work-detail-back").click();
  await page.locator(".work-card-main").waitFor();
  const player = page.locator(".player-bar");
  const audio = await page.locator("audio").elementHandle();
  const baseline = await player.boundingBox();
  const time = await audio.evaluate(el => el.currentTime);
  const session = await page.context().newCDPSession(page);
  const send = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
  const stroke = async ({ x, y }, distance) => {
    const pan = (phase, dx) => page.evaluate(([x, y, dx, phase]) =>
      window.routeSwipe([x, innerHeight - y, -dx, phase]), [x, y, dx, phase]);
    if (mac) {
      await pan("start", distance / 2);
      await pan("move", distance);
      return () => pan("end", distance);
    }
    await send("touchStart", { x, y });
    await send("touchMove", { x: x + distance / 2, y });
    await send("touchMove", { x: x + distance, y });
    return () => send("touchEnd");
  };
  const settings = page.getByRole("region", { name: "设置", exact: true });
  const rest = async () => {
    await page.waitForFunction(() => !document.querySelector("[data-departing],[data-revealed]") &&
      !document.getAnimations().some(a => a.playState === "running" && a.effect.target?.matches(".mobile-page")));
    assert.deepEqual(errors, []);
    assert.deepEqual(await player.boundingBox(), baseline);
    assert.ok(await audio.evaluate(el => el.isConnected && !el.paused));
  };
  if (mobile) {
    const switcher = page.getByRole("group", { name: "播放列表分类" });
    await switcher.getByRole("button", { name: "我喜欢的" }).click();
    await page.getByRole("region", { name: "我喜欢的" }).locator(".work-card-main").waitFor();
    await switcher.getByRole("button", { name: "自建列表" }).click();
    const directory = page.locator(".mobile-lists .local-library-body");
    const top = await directory.evaluate(el => { el.scrollTop = 600; return el.scrollTop; });
    assert.ok(top > 0);
    await directory.locator(".mobile-list-open").nth(9).click();
    await page.getByRole("button", { name: "返回自建列表" }).waitFor();
    const end = await stroke({ x: 5, y: height * .6 }, 185);
    assert.equal(await page.locator("[data-revealed]").getAttribute("data-page"), "collections");
    await end();
    await rest();
    assert.equal(await switcher.getByRole("button", { pressed: true }).innerText(), "自建列表");
    assert.equal(await directory.evaluate(el => el.scrollTop), top);
    await navigate("播放列表");
    assert.equal(await switcher.getByRole("button", { pressed: true }).innerText(), "最近播放");
    await rest();
  }
  const open = async () => {
    await navigate("设置");
    await settings.waitFor();
    await rest();
  };
  const blank = edge => settings.evaluate((el, edge) => {
    const rect = el.getBoundingClientRect();
    const x = rect.left + (edge ? 5 : .35 * rect.width);
    // Hit the margin, the unused lower area or a gap between groups, never a button.
    for (let y = rect.bottom - 35; y > rect.top + 16; y -= 3) {
      if (document.elementFromPoint(x, y)?.matches(".settings-view,.settings-page-shell")) return { x, y };
    }
    throw Error("Missing blank area");
  }, edge);
  const protectedArea = async locator => {
    const box = await locator.boundingBox();
    const x = Math.min(box.x + box.width / 2, width - 175);
    assert.ok(x > box.x, "Gesture must start inside the control");
    const end = await stroke({ x, y: box.y + box.height / 2 }, 165);
    assert.equal(await page.locator("[data-departing]").count(), 0);
    await end();
    await rest();
    assert.ok(await settings.isVisible());
  };
  const wheel = () => page.locator(".workspace").evaluate(el =>
    !el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaX: -20 })));
  const drag = async (title, commit, point) => {
    const distance = commit ? 175 : 38;
    const start = await settings.boundingBox();
    const end = await stroke(point ?? await blank(), distance);
    const front = page.locator("[data-departing]");
    const back = page.locator("[data-revealed]");
    assert.ok(await front.isVisible(), platform + " " + width + " missed settings swipe");
    assert.ok(Math.abs((await front.boundingBox()).x - start.x - distance) < 1);
    assert.equal(await back.locator("h1").innerText(), title);
    assert.ok((await back.boundingBox()).x < start.x);
    assert.deepEqual(await player.boundingBox(), baseline);
    if (mac) assert.ok(await wheel(), "WebKit must not process the same horizontal movement");
    // Sample computed positions, including the actual animation after release.
    await front.evaluate(el => {
      window.framesSeen = [];
      function sample() {
        if (!el.matches("[data-departing]")) return;
        window.framesSeen.push(el.getBoundingClientRect().x);
        requestAnimationFrame(sample);
      }
      sample();
    });
    await end();
    await rest();
    if (mac) assert.equal(await wheel(), false, "Wheel listener survived release");
    const frames = await page.evaluate(() => window.framesSeen);
    const from = start.x + distance;
    const to = start.x + (commit ? start.width : 0);
    assert.ok(frames.some(x => x > Math.min(from, to) + 1 && x < Math.max(from, to) - 1),
      platform + " missing " + (commit ? "exit" : "snap back") + " frames " + frames);
    if (!commit) assert.deepEqual(await settings.boundingBox(), start);
    else assert.equal(await page.locator(".workspace h1:visible").innerText(), title);
  };

  // Settings should expose the same mounted detail during a cancelled drag
  // and after a committed return, including its active tab and scroll offset.
  await page.locator(".work-card-main").click();
  const captions = page.getByRole("tab", { name: /字幕/ });
  await captions.click();
  await page.getByRole("tab", { name: /字幕/, selected: true }).waitFor();
  await rest();
  const detail = await page.locator(".detail-stack:visible").last().elementHandle();
  const offset = await detail.evaluate(el => { el.scrollTop = 280; return el.scrollTop; });
  assert.ok(offset > 0);
  await open();
  assert.ok(await detail.evaluate(el => el.isConnected && !!el.closest("[inert]")));
  if (mobile) {
    await settings.getByRole("button", { name: "Kikoeru" }).click();
    await rest();
    await drag("设置", true);
  }
  await drag("潮声", false);
  await drag("潮声", true);
  assert.ok(await detail.evaluate(el => el.isConnected && !el.closest("[inert]")));
  assert.equal(await detail.evaluate(el => el.scrollTop), offset);
  assert.equal(await captions.getAttribute("aria-selected"), "true");
  await page.locator(".work-detail-back:visible").click();
  await page.locator(".work-card-main").waitFor();
  await rest();

  await open();
  await protectedArea(player);
  if (mobile) {
    await protectedArea(nav);
    const services = settings.locator(".mobile-settings-services");
    // A swipe in the gap after the service list should still go back.
    const gap = await services.evaluate(el => {
      const x = innerWidth * 192 / 1080, y = el.getBoundingClientRect().bottom + 4;
      if (!document.elementFromPoint(x, y)?.matches(".settings-page-shell")) throw Error("Missing gap below services");
      return { x, y };
    });
    await drag("最近播放", true, gap);
    await open();
    assert.equal(await settings.locator(".mobile-settings-local").count(), 0);
  }
  await protectedArea(settings.locator("input[type=number]").first());
  if (width < 500) {
    const { x, y } = await blank(true);
    await send("touchStart", { x, y });
    for (let i = 1; i <= 5; i++) await send("touchMove", { x: x + i * 3, y: y - i * 24 });
    await send("touchEnd");
    await page.waitForFunction(() => document.querySelector(".settings-view").scrollTop > 0);
    await rest();
  }
  // WKWebView can mark the very first touchmove non-cancelable.
  if (platform === "ios") {
    const dx = await page.evaluate(({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      for (const type of ["touchstart", "touchmove", "touchcancel"]) {
        const touch = new Touch({ target, identifier: 7, clientX: x + (type === "touchstart" ? 0 : 55), clientY: y });
        target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: false, changedTouches: [touch],
          touches: type === "touchcancel" ? [] : [touch] }));
      }
      return parseFloat(document.querySelector("[data-departing]")?.style.translate);
    }, await blank());
    assert.equal(dx, 55);
    await rest();
  }
  await drag("最近播放", false);
  if (mobile) {
    const service = settings.getByRole("button", { name: "Kikoeru" });
    const box = await service.boundingBox();
    const release = await stroke({ x: box.x + box.width / 3, y: box.y + box.height / 2 }, 165);
    await release();
    await settings.waitFor({ state: "hidden" });
    await rest();
    await open();
    await service.click();
    await rest();
  }
  await settings.getByRole("button", { name: "添加Kikoeru 服务器" }).click();
  const field = settings.locator("input[autocomplete=url]");
  await field.fill("https://server.invalid");
  await protectedArea(field);
  if (mobile) {
    await drag("设置", false);
    assert.equal(await field.inputValue(), "https://server.invalid");
    await drag("设置", true);
    assert.ok(await settings.isVisible());
  }
  await drag("最近播放", true, await blank(true));
  await navigate(mobile ? "本地" : "本地音声");
  await page.getByRole("group", { name: "本地内容" }).getByRole("button", { name: "本机文件", pressed: true }).waitFor();
  await open();
  await drag("本机文件", true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  if (mobile) {
    await page.locator(".work-card-main:visible").first().click();
    await page.locator(".work-detail-back:visible").waitFor();
  }
  await open();
  const release = await stroke(await blank(), 175);
  assert.equal(await page.locator("[data-departing],[data-revealed]").count(), 0);
  await release();
  await settings.waitFor({ state: "hidden" });
  await rest();
  if (mobile) {
    await page.locator(".work-detail-back:visible").waitFor();
    assert.equal(await page.locator(".work-detail h1:visible").innerText(), "潮声");
  } else {
    assert.equal(await page.locator(".workspace h1:visible").innerText(), "本机文件");
    assert.equal(await page.locator(".work-detail").count(), 0);
  }
  assert.ok(await audio.evaluate(el => el.currentTime) > time);
  await page.close();
  console.log("Passed settings gestures on", platform, width);
}
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const [platform, width, height, scale] of [["android", 393, 873, 2.75], ["ios", 393, 852], ["ios", 1024, 1024], ["android", 412, 915],
    ["win32", 1280, 860], ["darwin", 1280, 860]]) {
    await exercise(browser, platform, width, height, scale);
  }
} finally { await browser.close(); }
