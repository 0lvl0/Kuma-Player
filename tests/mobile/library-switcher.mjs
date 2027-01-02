// node tests/mobile/library-switcher.mjs — render the real mobile page stack with isolated libraries.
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

async function run(browser, platform, width, height, comics = "both") {
  const mobile = platform === "ios" || platform === "android";
  const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", msg => { if (["error", "warning"].includes(msg.type())) errors.push(msg.text()); });
  await page.route("**/*", route => route.request().isNavigationRequest() ? route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: '<!doctype html><html class="mobile-app"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Kuma Player</title><body><div id="root"></div></body></html>',
  }) : route.abort());
  await page.goto("https://player.invalid/");
  await page.evaluate(({ platform, comics, mobile }) => {
    document.documentElement.classList.toggle("mobile-app", mobile);
    window.setupCalls = [];
    const roots = ["https://api.asmr-200.com", "https://catalog.invalid"].map((path, i) =>
      ({ id: i + 1, path, type: "kikoeru", name: "测试", workDirectoryDepth: 1, workCount: 0, status: "available" }));
    window.dlsitePlayer = { platform, isMobile: mobile, isTauri: true, supportsLocalComics: true, supportsVoiceComics: true,
      on: () => () => {}, offline: { list: async () => ({ albums: [], availableBytes: 1e9 }), progress: async () => null },
      async invoke(channel, payload) {
        if (channel === "settings:get") return payload === "voiceComic.enabled" ? true : null;
        if (channel === "library:listRoots") return roots;
        if (channel === "kikoeru:listWorks") return { items: [], totalCount: 0, currentPage: 1, totalPages: 1, pageSize: 50 };
        if (channel === "voiceComic:getConfig") return comics === "local" ? { configured: false } : { configured: true, sourceId: "test" };
        if (channel === "voiceComic:getScanStatus") return { running: false };
        if (channel === "voiceComic:localRoots") return {
          roots: comics === "remote" ? [] : [{ id: 1, name: "测试", workCount: 0, imported: true }], workCount: 0,
        };
        if (channel === "voiceComic:addLocalFolder" || channel === "voiceComic:getConnection") window.setupCalls.push(channel);
        if (channel === "voiceComic:listWorks" || channel === "voiceComic:localList") {
          return payload.mode === "page" ? { items: [], totalCount: 0, nextCursor: null } : [];
        }
        return [];
      },
    };
  }, { platform, comics, mobile });
  await page.addStyleTag({ content: bundle.outputFiles.find(item => item.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(item => item.path.endsWith(".js")).text });
  assert.equal(page.url(), "https://player.invalid/");
  assert.equal(await page.title(), "Kuma Player");
  assert.equal(await page.locator("vite-error-overlay").count(), 0);
  const tabs = page.locator(".mobile-tabs");
  const group = page.locator(".mobile-page:not([inert]) .library-switcher");
  const marker = group.locator(".library-switcher-marker");
  const selected = group.getByRole("button", { pressed: true });
  const tap = name => group.getByRole("button", { name, exact: true }).tap();
  const box = async () => {
    await marker.waitFor();
    return marker.boundingBox();
  };
  const settled = async name => {
    await group.getByRole("button", { name, pressed: true }).waitFor();
    await marker.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    assert.deepEqual(await box(), await selected.boundingBox());
    assert.equal(await page.locator("[data-departing], [data-revealed]").count(), 0);
  };
  if (!mobile) {
    await page.getByLabel("资料库导航").getByRole("button", { name: "音声漫画" }).click();
    await settled("远程音声漫画");
    const pan = async distance => {
      if (platform === "darwin") {
        await page.evaluate(distance => {
          for (const [delta, phase] of [[distance / 3, "start"], [distance, "move"], [distance, "end"]]) {
            window.routeSwipe([innerWidth / 2, innerHeight / 2, delta, phase]);
          }
        }, distance);
      } else {
        await page.mouse.move(width / 2, height / 2);
        await page.mouse.wheel(distance, 0);
      }
    };
    await pan(-170);
    await settled("本地音声漫画");
    await page.getByRole("button", { name: "添加文件夹", exact: true }).waitFor();
    await pan(170);
    await settled("远程音声漫画");
    const nav = page.getByLabel("资料库导航");
    const open = name => nav.getByRole("button", { name, exact: true }).click();
    await open("在线库");
    await settled("ASMR.ONE");
    await pan(170);
    await settled("Kikoeru");
    await open("本地音声");
    await settled("已缓存");
    await pan(-170);
    await settled("本机文件");
    await open("播放列表");
    await settled("最近播放");
    await pan(170);
    await settled("我喜欢的");
    await pan(170);
    await settled("自建列表");
    await pan(-170);
    await settled("我喜欢的");
    await open("在线库");
    await settled("Kikoeru");
    await pan(-170);
    await settled("ASMR.ONE");
    assert.deepEqual(await page.evaluate(() => window.setupCalls), []);
    assert.deepEqual(errors, []);
    await page.close();
    console.log("Passed library trackpad", platform, width, height);
    return;
  }
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: x === undefined ? [] : [{ x, y, id: 1 }],
  });
  const start = (x = width / 2, y = height * .55) => touch("touchStart", x, y);
  const move = (dx, dy = 0) => touch("touchMove", width / 2 + dx, height * .55 + dy);
  const end = () => touch("touchEnd");
  for (const [tab, left, right] of [["播放列表", "最近播放", "我喜欢的"], ["本地", "本机文件", "已缓存"],
    ["在线库", "ASMR.ONE", "Kikoeru"], ["音声漫画", "本地音声漫画", "远程音声漫画"]]) {
    await tabs.getByRole("button", { name: tab, exact: true }).tap();
    await tap(left);
    await settled(left);
    if (tab === "音声漫画" && comics === "remote") await page.getByRole("button", { name: "添加文件夹", exact: true }).waitFor();
    const before = await box();
    const target = await group.getByRole("button", { name: right }).boundingBox();
    await tap(right);
    const half = await marker.evaluate(el => {
      const animation = el.getAnimations()[0];
      if (!animation) return null;
      animation.pause();
      animation.currentTime = animation.effect.getTiming().duration * .35;
      return el.getBoundingClientRect().left;
    });
    assert.ok(half > before.x && half < target.x, tab + " tap must move across the gap");
    await tap(left);
    const reversed = await marker.evaluate(el => {
      const animation = el.getAnimations()[0];
      animation.pause();
      animation.currentTime = 0;
      const left = el.getBoundingClientRect().left;
      animation.play();
      return left;
    });
    assert.ok(Math.abs(half - reversed) < 1, tab + " reverse jumped");
    await settled(left);
    await start();
    await move(-55);
    const partial = await box();
    await move(-146);
    const further = await box();
    assert.ok(before.x < partial.x && partial.x < further.x && further.x < target.x, tab + " not following drag");
    assert.equal(await selected.textContent(), left);
    await end();
    const release = await marker.evaluate(el => {
      const animation = el.getAnimations()[0];
      const first = animation.effect.getKeyframes()[0];
      return el.parentElement.getBoundingClientRect().left + new DOMMatrix(first.transform).m41;
    });
    assert.ok(Math.abs(release - further.x) < 1, tab + " jumped on release");
    await settled(right);
    await start();
    await move(160);
    await move(25);
    await end();
    await settled(right);
    await start();
    await move(160);
    await end();
    await settled(left);
    const x = before.x + before.width / 2, y = before.y + before.height / 2;
    await start(x, y);
    await touch("touchMove", x + 44, y);
    assert.ok(Math.abs((await box()).x - before.x - 44) < 1);
    await touch("touchMove", x + before.width * .8, y);
    await end();
    await settled(right);
    if (tab === "音声漫画" && comics === "local") await page.getByRole("button", { name: "连接服务", exact: true }).waitFor();
  }
  assert.deepEqual(await page.evaluate(() => window.setupCalls), []);
  assert.equal(await page.getByRole("dialog").count(), 0);
  await tabs.getByRole("button", { name: "播放列表", exact: true }).tap();
  await settled("最近播放");
  const home = await box();
  const last = await group.getByRole("button", { name: "自建列表" }).boundingBox();
  const centerY = home.y + home.height / 2;
  await start(home.x + home.width / 2, centerY);
  await touch("touchMove", home.x + home.width * 1.5, centerY);
  await touch("touchMove", last.x + last.width / 2, centerY);
  assert.ok(Math.abs((await box()).x - last.x) < 1);
  await end();
  await settled("自建列表");
  await tap("最近播放");
  await settled("最近播放");
  await tap("自建列表");
  await settled("自建列表");
  await start();
  await move(160);
  await touch("touchCancel");
  await settled("自建列表");
  await start();
  await move(12, -55);
  await move(155, -105);
  await end();
  await settled("自建列表");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await tap("最近播放");
  assert.equal(await marker.evaluate(el => el.getAnimations().length), 0);
  const first = await box();
  await start();
  await move(-160);
  assert.deepEqual(await box(), first);
  await end();
  await settled("我喜欢的");
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Passed library indicators", platform, width, height);
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  await run(browser, "darwin", 1280, 800, "remote");
  await run(browser, "win32", 1024, 768, "remote");
  await run(browser, "ios", 393, 852, "remote");
  await run(browser, "ios", 820, 1180, "local");
  await run(browser, "ios", 1180, 820);
  await run(browser, "android", 412, 915);
} finally { await browser.close(); }
