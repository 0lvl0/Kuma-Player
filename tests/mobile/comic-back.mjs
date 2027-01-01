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
  await page.evaluate(({ mobile, platform }) => {
    const items = Array.from({ length: 32 }, (_, i) => {
      const id = "voice-comic:test:video-" + i;
      return { id: "voice-comic:test:work-" + i, title: "夏日漫画 " + (i + 1), videoCount: 1, subtitleFiles: [],
        mediaFiles: [{ id, type: "video", path: id, relativePath: "原版.mp4", url: "voice-comic://media/test/" + i }] };
    });
    window.dlsitePlayer = { isTauri: true, isMobile: mobile, platform, supportsVoiceComics: true,
      nativeGallerySwipes: platform === "darwin", on: () => () => {},
      async invoke(channel, payload) {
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
  await page.evaluate(() => Promise.all(document.getAnimations().filter(a =>
    a.timeline === document.timeline && a.effect.getTiming().iterations !== Infinity)
    .map(a => a.finished.catch(() => {}))));
  if (platform === "ios") {
    const toolbar = page.locator(".work-detail-toolbar");
    const clip = await toolbar.boundingBox();
    const before = await page.screenshot({ clip });
    const session = await page.context().newCDPSession(page);
    await session.send("Page.setWebLifecycleState", { state: "frozen" });
    await session.send("Page.setWebLifecycleState", { state: "active" });
    await session.detach();
    // A lost WebKit layer can still pass a DOM visibility or click check.
    assert.ok(before.equals(await page.screenshot({ clip })), "Toolbar changed after resume");
    assert.deepEqual(await toolbar.evaluate(el => [null, "::after"].map(pseudo =>
      getComputedStyle(el, pseudo).backdropFilter)), ["none", "none"]);
    await toolbar.locator(".work-detail-collection-button").click();
    await page.getByRole("button", { name: "关闭列表选择" }).click();
  }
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
  await exercise(browser, "ios", 820, 1180);
  await exercise(browser, "ios", 1366, 1024);
  await exercise(browser, "win32", 1280, 860, true);
} finally {
  await browser.close();
}
