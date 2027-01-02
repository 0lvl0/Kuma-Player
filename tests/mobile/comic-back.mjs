// node tests/mobile/comic-back.mjs — production renderer, paged comic catalog and synthetic device input.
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

async function settle(page) {
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a =>
    a.timeline === document.timeline && a.effect.getTiming().iterations !== Infinity)
    .map(a => a.finished.catch(() => {}))));
}

async function resume(page) {
  const session = await page.context().newCDPSession(page);
  // A CDP freeze alone can leave visibilityState "visible" in headless Chromium.
  const visibility = hidden => page.evaluate(hidden => {
    for (const [key, value] of Object.entries({ hidden: true, visibilityState: "hidden" })) {
      if (hidden) Object.defineProperty(document, key, { configurable: true, value });
      else delete document[key];
    }
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  try {
    await visibility(true);
    await session.send("Page.setWebLifecycleState", { state: "frozen" });
    await session.send("Page.setWebLifecycleState", { state: "active" });
    await visibility(false);
  } finally {
    await session.detach();
  }
  await settle(page);
}

async function checkToolbar(page, detail, buttons) {
  const toolbar = page.locator(".work-detail-toolbar:visible");
  await toolbar.waitFor();
  await settle(page);
  assert.ok(await toolbar.evaluate(el => !el.closest("[data-detail-viewport]")),
    "Keep the iOS toolbar outside the reused scroll surface");
  assert.deepEqual(await toolbar.evaluate(el => [null, "::after"].map(pseudo =>
    getComputedStyle(el, pseudo).backdropFilter)), ["none", "none"]);
  const clip = await toolbar.boundingBox();
  assert.ok(clip.y >= 0 && clip.y < 1 && clip.height >= 44, detail + " toolbar moved off the top");
  async function snapshot(stage) {
    assert.deepEqual(await toolbar.boundingBox(), clip);
    const png = await page.screenshot({ clip, scale: "css" });
    // A blank compositor layer can still be clickable, with two identical
    // screenshots. Measure the glyphs inside each button, excluding borders.
    const readings = await toolbar.evaluate(async (bar, data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = new OffscreenCanvas(image.width, image.height);
      const context = canvas.getContext("2d", { willReadFrequently: true });
      context.drawImage(image, 0, 0);
      const box = bar.getBoundingClientRect();
      return Array.from(bar.querySelectorAll("button"), button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        const hit = button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        const pixels = context.getImageData(x - box.x + 7, y - box.y + 7, width - 14, height - 14).data;
        const brightness = i => (pixels[i] + 2 * pixels[i + 1] + pixels[i + 2]) / 4;
        const background = brightness(0);
        const red = pixels[0] > 1.5 * Math.max(pixels[1], pixels[2]);
        let ink = 0;
        for (let i = 4; i < pixels.length; i += 4) if (Math.abs(brightness(i) - background) > 60) ink++;
        return { name: button.getAttribute("aria-label") || button.textContent.trim(), hit, ink, red };
      });
    }, png.toString("base64"));
    for (const name of buttons) {
      assert.ok(readings.some(button => name.test(button.name)), `${detail} ${stage}: missing ${name}`);
    }
    for (const { name, hit, ink, red } of readings) {
      assert.ok(hit && ink > 24, `${detail} ${stage} ${name}: hit=${hit}, contrasting pixels=${ink}`);
      if (name === "从 Kikoeru 删除作品") assert.ok(red, `${detail} ${stage}: expected red delete button`);
    }
    return png;
  }
  const before = await snapshot("before resume");
  await resume(page);
  assert.ok(before.equals(await snapshot("after resume")), detail + " toolbar changed after resume");
  return clip;
}

async function recentVideoToAudio(page) {
  await page.locator('[data-recent-source="comic"] .work-card-main').click();
  await page.waitForFunction(() => document.querySelector(".video-immersive video")?.currentTime > 0);
  await page.getByRole("button", { name: "暂停", exact: true }).click();
  assert.ok(await page.locator(".video-immersive video").evaluate(el => el.paused && !el.ended));
  await resume(page);
  assert.ok(await page.locator('.mobile-page[data-page="recent"]').evaluate(el =>
    el.inert && getComputedStyle(el).visibility === "visible" && getComputedStyle(el).pointerEvents === "none"),
    "Keep the covered iOS page painted but inert through video resume");
  await page.locator(".now-playing-video-back").click();
  const dock = page.locator(".player-video-dock video");
  await dock.waitFor();
  const audio = page.getByRole("button", { name: "打开作品 潮声" });
  await audio.click();
  const buttons = [/^返回/, /^刷新数据$/, /^从 Kikoeru 删除作品$/];
  const top = await checkToolbar(page, "Audio after docking paused video", buttons);
  const actions = page.locator(".work-detail-actions");
  const cache = actions.getByRole("button", { name: "缓存到本地", exact: true });
  await cache.waitFor();
  await page.locator(".work-detail-toolbar-actions").getByRole("button", { name: "刷新数据", exact: true }).waitFor();
  await actions.getByRole("button", { name: "添加到 Kuma 播放列表", exact: true }).waitFor();
  assert.ok(await actions.getByRole("button").evaluateAll(buttons => {
    const boxes = buttons.map(button => button.getBoundingClientRect());
    return boxes.length === 3 && boxes.every((box, i) => box.top === boxes[0].top && box.height === boxes[0].height
      && box.left >= (boxes[i - 1]?.right ?? 0) && box.right <= innerWidth && buttons[i].scrollWidth <= buttons[i].clientWidth);
  }), "The three single-target actions must fit in one row");
  assert.ok(await dock.evaluate(el => el.paused && el.videoWidth > 0));
  assert.ok(await page.locator(".detail-stack").evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0;
  }));
  assert.deepEqual(await checkToolbar(page, "Scrolled audio", buttons), top);
  const tabs = await page.locator(".work-detail-tabs").boundingBox();
  assert.equal(tabs.y, top.y + top.height, "Pinned tabs must meet the toolbar without an empty row");
  await page.locator(".detail-stack").evaluate(el => el.scrollTop = 0);
  await cache.click();
  await page.getByRole("dialog", { name: "缓存到本地" }).getByRole("group", { name: "离线文件" }).waitFor();
  await page.getByRole("button", { name: "关闭本地缓存" }).click();
  await page.locator(".work-detail-back").click();
  await audio.waitFor();
}

async function exercise(browser, platform, width, height, wheel = false) {
  const mobile = platform === "ios" || platform === "android";
  const mac = platform === "darwin";
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: !mac && !wheel, isMobile: mobile });
  const errors = [];
  page.setDefaultTimeout(4000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (["error", "warning"].includes(m.type())) errors.push(m.text()); });
  await page.route("**/*", route => route.request().isNavigationRequest() ? route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="zh-CN" class="${mobile ? "mobile-app" : ""}">
      <meta name="viewport" content="width=device-width,initial-scale=1"><title>Kuma Player · 音声漫画</title>
      <body><div id="root"></div></body></html>`,
  }) : route.abort());
  await page.goto("https://player.invalid/");
  await page.evaluate(async ({ mobile, platform }) => {
    const items = Array.from({ length: 32 }, (_, i) => {
      const id = "voice-comic:test:video-" + i;
      return { id: "voice-comic:test:work-" + i, title: "夏日漫画 " + (i + 1), videoCount: 1, subtitleFiles: [],
        mediaFiles: [{ id, type: "video", path: id, relativePath: "原版.mp4", url: "voice-comic://media/test/" + i }] };
    });
    const ios = platform === "ios";
    const lastPlayedAt = new Date().toISOString();
    const root = { id: 1, type: "kikoeru", path: "https://catalog.invalid", status: "available", name: "测试",
      workDirectoryDepth: 1, workCount: 1 };
    const audio = { id: "kikoeru:root-1:101", title: "潮声", sourceType: "kikoeru", rootPaths: [root.path],
      lastPlayedAt, workKind: "folder", language: "zh", audioCount: 30, imageCount: 0, videoCount: 0,
      subtitleFiles: [], mediaFiles: Array.from({ length: 30 }, (_, i) => ({ type: "audio", id: "a" + i,
        path: i + ".wav", relativePath: i + ".wav", url: root.path + "/" + i + ".wav" })) };
    if (ios) {
      localStorage.setItem("mobile.showLocalLibrary", "true");
      // Exercise the real video element with a silent, in-memory clip.
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d");
      const stream = canvas.captureStream(10);
      const recorder = new MediaRecorder(stream);
      const clip = new Promise(resolve => recorder.ondataavailable = event => resolve(event.data));
      recorder.start();
      for (let i = 0; i < 10; i++) {
        context.fillRect(10 * i, 10, 10, 10);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      recorder.stop();
      stream.getTracks().forEach(track => track.stop());
      items[0].mediaFiles[0].url = URL.createObjectURL(await clip);
    }
    window.dlsitePlayer = { isTauri: true, isMobile: mobile, platform, supportsVoiceComics: true, supportsKikoeruDelete: true,
      offline: ios ? { list: async () => ({ albums: [], availableBytes: 1e9 }), progress: async () => null } : undefined,
      nativeGallerySwipes: platform === "darwin", on: () => () => {},
      async invoke(channel, payload) {
        if (ios && channel === "library:listRoots") return [root];
        if (ios && channel === "library:listWorks") return [audio];
        if (ios && (channel === "kikoeru:getTracks" || channel === "kikoeru:getWork")) return audio;
        if (ios && channel === "voiceComic:recentWorks") return [{ ...items[0], lastPlayedAt }];
        if (ios && channel === "voiceComic:rememberWork") return { lastPlayedAt };
        if (channel === "settings:get") return payload === "voiceComic.enabled" ? true : null;
        if (channel === "voiceComic:getConfig") return { configured: true, sourceId: "test" };
        if (channel === "voiceComic:getScanStatus") return { running: false };
        if (channel === "voiceComic:listWorks") return payload.mode === "page"
          ? { items, totalCount: items.length, nextCursor: null } : items;
        return [];
      },
    };
  }, { mobile, platform });
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  assert.equal(page.url(), "https://player.invalid/");
  assert.match(await page.title(), /Kuma Player/);
  assert.equal(await page.locator("vite-error-overlay").count(), 0);
  if (platform === "ios") {
    const compact = width <= 740 || (height <= 520 && width <= 960);
    await recentVideoToAudio(page);
    const tabs = page.locator(".mobile-tabs");
    assert.deepEqual(await tabs.getByRole("button").allTextContents(), compact
      ? ["最近播放", "本地", "在线库", "漫画", "设置"]
      : ["最近播放", "已缓存", "ASMR.ONE", "Kikoeru", "漫画", "本机", "设置"]);
  }
  await page.getByRole("button", { name: mobile ? "漫画" : "音声漫画", exact: true }).click();
  const list = page.locator(".voice-comic-library");
  await list.locator(".voice-comic-card").first().waitFor();
  await list.evaluate(el => el.scrollTop = el.scrollHeight);
  const card = page.getByRole("button", { name: "查看作品 夏日漫画 32" });
  await card.waitFor();
  const top = await list.evaluate(el => el.scrollTop);
  assert.ok(top > 0);
  await card.click();
  const row = page.locator(".comic-work-version");
  await row.waitFor();
  if (platform === "ios") {
    await checkToolbar(page, "Comic", [/^返回音声漫画$/, /^添加到 Kuma 播放列表$/]);
    await page.locator(".work-detail-toolbar .work-detail-collection-button").click();
    const name = page.getByRole("textbox", { name: "新列表名称" });
    await name.waitFor();
    // Chromium does not zoom on focus like iOS. Check the actual focused
    // field's computed size, including the portal outside the app shell.
    assert.ok(await name.evaluate(input => document.activeElement === input
      && parseFloat(getComputedStyle(input).fontSize) >= 16), "iOS playlist field can trigger focus zoom");
    await page.getByRole("button", { name: "关闭列表选择" }).click();
    await checkToolbar(page, "Comic after closing the list picker", [/^返回音声漫画$/, /^添加到 Kuma 播放列表$/]);
  } else await settle(page);
  const { x, y } = await row.evaluate(target => {
    target.addEventListener("click", () => { throw Error("A swipe started playback"); });
    const r = target.getBoundingClientRect();
    return { x: r.x + r.width / 3, y: r.y + r.height / 2 };
  });
  if (platform === "ios") {
    assert.match(await row.evaluate(el => getComputedStyle(el.closest(".detail-stack")).touchAction), /pan-y/);
    // WKWebView can report the entire stroke as non-cancelable.
    for (const end of ["touchcancel", "touchend"]) {
      const offset = await page.evaluate(({ x, y, end }) => {
        const target = document.elementFromPoint(x, y);
        const send = (type, dx) => {
          const touch = new Touch({ target, identifier: 7, clientX: x + dx, clientY: y });
          target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: false, changedTouches: [touch],
            touches: type === end ? [] : [touch] }));
        };
        send("touchstart", 0);
        send("touchmove", 90);
        send("touchmove", 190);
        const offset = parseFloat(document.querySelector("[data-departing]")?.style.translate);
        send(end, 190);
        return offset;
      }, { x, y, end });
      assert.equal(offset, 190, "The detail should follow a rightward drag from a version row");
      await page.waitForFunction(() => !document.querySelector("[data-departing],[data-revealed]"));
      if (end === "touchcancel") assert.ok(await row.isVisible());
    }
  } else if (mac) {
    await page.evaluate(({ x, y }) => {
      for (const [phase, dx] of [["start", -20], ["move", -190], ["end", -190]]) {
        window.routeSwipe([x, innerHeight - y, dx, phase]);
      }
    }, { x, y });
  } else if (wheel) {
    await page.mouse.move(x, y);
    for (const dx of [-26, -54, -73, -37]) await page.mouse.wheel(dx, 0);
  } else {
    const session = await page.context().newCDPSession(page);
    const send = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
    await send("touchStart", { x, y });
    await send("touchMove", { x: x + 90, y });
    await send("touchMove", { x: x + 190, y });
    await send("touchEnd");
  }
  await card.waitFor();
  assert.equal(await row.count(), 0);
  assert.equal(await list.evaluate(el => el.scrollTop), top);
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Passed comic back", platform, mac || wheel ? "trackpad" : "touch");
}
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  await exercise(browser, "android", 412, 915);
  await exercise(browser, "win32", 1280, 860);
  await exercise(browser, "darwin", 1280, 860);
  await exercise(browser, "ios", 393, 852);
  await exercise(browser, "ios", 820, 1180);
  await exercise(browser, "ios", 1366, 1024);
  await exercise(browser, "win32", 1280, 860, true);
} finally {
  await browser.close();
}
