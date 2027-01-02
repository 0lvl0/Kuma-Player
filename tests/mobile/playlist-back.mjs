// node tests/mobile/playlist-back.mjs — production renderer, synthetic ASMR.ONE login and device input.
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

async function exercise(browser, platform, width, height, { wheel = false, connected = false } = {}) {
  const mobile = platform === "ios" || platform === "android";
  const mac = platform === "darwin";
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: !mac && !wheel, isMobile: mobile });
  const errors = [];
  page.setDefaultTimeout(4000);
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (["error", "warning"].includes(m.type())) errors.push(m.text()); });
  await page.route("**/*", route => route.request().isNavigationRequest() ? route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="zh-CN" class="${mobile ? "mobile-app" : ""}">
      <meta name="viewport" content="width=device-width,initial-scale=1"><title>Kuma Player · ASMR.ONE</title>
      <body><div id="root"></div></body></html>`,
  }) : route.abort());
  await page.goto("https://player.invalid/");
  await page.evaluate(({ mobile, platform, connected }) => {
    const root = { id: 32, path: "https://api.asmr-200.com", name: "ASMR.ONE", type: "kikoeru", status: "available",
      workDirectoryDepth: 1, workCount: 1 };
    const works = title => ({ currentPage: 1, pageSize: 40, totalCount: 1, totalPages: 1, items: [{
      id: "kikoeru:root-32:100001", sourceType: "kikoeru", title, workKind: "folder", language: "ja",
      creator: "海边", rootPaths: [root.path], mediaFiles: [], subtitleFiles: [], metadataJson: { kikoeruWorkId: "100001" },
    }] });
    let username = connected ? "listener" : undefined;
    window.playlistRequests = 0;
    window.dlsitePlayer = { isTauri: true, isMobile: mobile, platform, on: () => () => {},
      nativeGallerySwipes: platform === "darwin",
      async invoke(channel, payload) {
        if (channel === "library:listRoots") return [root];
        if (channel === "settings:get") return null;
        if (channel === "kikoeru:accounts") return username ? [{ username, serverUrl: root.path, hasSavedPassword: true }] : [];
        if (channel === "kikoeru:connect") {
          username = payload.username || username;
          return { root, probe: { online: true } };
        }
        if (channel === "kikoeru:listWorks") return works("公共作品");
        if (platform === "ios") {
          if (channel === "asmrPlaylists:get") return { username, playlists: [] };
          if (channel === "asmrPlaylists:sync") await new Promise(resolve => { window.finishLoading = resolve; });
        }
        if (channel === "asmrPlaylists:get" || channel === "asmrPlaylists:sync") return {
          username, syncedAt: "2026-11-08T00:00:00Z", playlists: [
            { id: "list", name: "我的睡前列表", workCount: 1, owned: true, liked: false },
            ...Array.from({ length: innerWidth === 820 ? 36 : 0 }, (_, i) => ({
              id: String(i), name: "雨声列表 " + i, workCount: 1, owned: false, liked: true,
            })),
          ],
        };
        if (channel === "asmrPlaylists:works") {
          window.playlistRequests++;
          return works("个人列表作品");
        }
        return [];
      },
    };
  }, { mobile, platform, connected });
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  const button = name => page.getByRole("button", { name, exact: true });
  assert.equal(page.url(), "https://player.invalid/");
  assert.match(await page.title(), /Kuma Player/);
  assert.equal(await page.locator("vite-error-overlay").count(), 0);
  const catalog = button("选择作品 公共作品");
  await button(await button("在线库").isVisible() ? "在线库" : "ASMR.ONE").click();
  await catalog.waitFor();
  if (connected || width < 500) await button("ASMR.ONE 列表").click();
  if (!connected) {
    await button("登录 ASMR.ONE").click();
    await page.getByLabel("ASMR.ONE 用户名").fill("listener");
    await page.getByLabel("ASMR.ONE 密码").fill("fixture-only");
    await button("登录并连接 ASMR.ONE").click();
  }
  const playlist = page.getByRole("button", { name: /我的睡前列表/ });
  const directory = page.locator(".asmr-playlists-directory");
  const session = await page.context().newCDPSession(page);
  const send = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
  if (platform === "ios") {
    // A sync replaces the touched element before the first move or after
    // direction lock. Swap the timing on repeat visits with a saved login.
    const loading = directory.locator(".asmr-playlists-empty strong");
    await page.waitForFunction(() => typeof window.finishLoading === "function");
    await loading.waitFor();
    await loading.evaluate(el => el.addEventListener("touchstart", () => { window.touchedLoading = true; }, { passive: true }));
    const box = await loading.boundingBox();
    const x = box.x + 10, y = box.y + box.height / 2;
    await send("touchStart", { x, y });
    assert.ok(await page.evaluate(() => window.touchedLoading), "The touch must start on the loading message");
    if ((width < 500) !== connected) await send("touchMove", { x: x + 90, y });
    await page.evaluate(() => window.finishLoading());
    await playlist.waitFor();
    await loading.waitFor({ state: "detached" });
    await send("touchMove", { x: x + 190, y });
    assert.equal(await page.evaluate(() => parseFloat(document.querySelector("[data-departing]")?.style.translate)), 190,
      "The directory should still follow the finger after its sync completes");
    await send("touchEnd");
    await catalog.waitFor();
    assert.equal(await page.locator("[data-departing],[data-revealed]").count(), 0);
    assert.equal(await page.evaluate(() => window.playlistRequests), 0);
    if (connected) {
      assert.deepEqual(errors, []);
      await page.close();
      console.log("Passed ASMR.ONE playlist back", platform, width, "saved login");
      return;
    }
    await button("ASMR.ONE 列表").click();
  }
  await playlist.waitFor();
  assert.match(await directory.evaluate(el => getComputedStyle(el).touchAction), /pan-y/);
  const swipe = async (source, next, nonCancelable = platform === "ios") => {
    await source.waitFor();
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a =>
      a.timeline === document.timeline && a.effect.getTiming().iterations !== Infinity)
      .map(a => a.finished.catch(() => {}))));
    const box = await source.boundingBox();
    const x = box.x + box.width / 3, y = box.y + box.height / 2;
    if (nonCancelable) {
      const preview = await page.evaluate(({ x, y }) => {
        const target = document.elementFromPoint(x, y);
        const send = (type, dx) => {
          const touch = new Touch({ target, identifier: 7, clientX: x + dx, clientY: y });
          target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: false, changedTouches: [touch],
            touches: type === "touchend" ? [] : [touch] }));
        };
        send("touchstart", 0);
        send("touchmove", 90);
        send("touchmove", 190);
        const offset = parseFloat(document.querySelector("[data-departing]")?.style.translate);
        const revealed = document.querySelector("[data-revealed]")?.innerText;
        send("touchend", 190);
        return { offset, revealed };
      }, { x, y });
      assert.equal(preview.offset, 190, "The page should follow the stroke");
      assert.match(preview.revealed, next === catalog ? /公共作品/ : /我的睡前列表/);
    } else if (mac) {
      await page.evaluate(({ x, y }) => {
        for (const [phase, dx] of [["start", -20], ["move", -190], ["end", -190]]) {
          window.routeSwipe([x, innerHeight - y, dx, phase]);
        }
      }, { x, y });
    } else if (wheel) {
      await page.mouse.move(x, y);
      await page.mouse.wheel(-190, 0);
    } else {
      await send("touchStart", { x, y });
      await send("touchMove", { x: x + 90, y });
      await send("touchMove", { x: x + 190, y });
      await send("touchEnd");
    }
    await next.waitFor();
    assert.equal(await source.isVisible(), false);
  };
  await swipe(playlist, catalog, false);
  await button("ASMR.ONE 列表").click();
  await playlist.waitFor();
  if (width === 820) {
    await directory.evaluate(el => el.scrollTop = el.scrollHeight);
    assert.ok(await directory.evaluate(el => el.scrollTop > 0));
  }
  await swipe(directory, catalog);
  assert.equal(await page.evaluate(() => window.playlistRequests), 0, "Swipes should never open a playlist");
  await button("ASMR.ONE 列表").click();
  await playlist.click();
  await swipe(button("选择作品 个人列表作品"), playlist);
  await swipe(playlist, catalog);
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Passed ASMR.ONE playlist back", platform, width, mac || wheel ? "trackpad" : "touch");
}
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  await exercise(browser, "ios", 820, 1180);
  await exercise(browser, "ios", 393, 852);
  await exercise(browser, "ios", 820, 1180, { connected: true });
  await exercise(browser, "ios", 393, 852, { connected: true });
  await exercise(browser, "darwin", 1280, 860);
  await exercise(browser, "android", 412, 915);
  await exercise(browser, "win32", 1280, 860);
  await exercise(browser, "win32", 1280, 860, { wheel: true });
} finally {
  await browser.close();
}
