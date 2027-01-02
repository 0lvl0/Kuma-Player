// node tests/mobile/catalog-search.mjs — real renderer and touch input, isolated catalog responses.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const covers = ["build/Icon.icon/Assets/cream.png", "src/renderer/assets/kuma-cloud-library.webp", "build/Icon.icon/Assets/midnight.png"];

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

async function exercise(browser, platform, width, height, reduced = false) {
  const mobile = platform === "ios" || platform === "android";
  const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile,
    colorScheme: mobile ? "dark" : "light", reducedMotion: reduced ? "reduce" : "no-preference" });
  page.setDefaultTimeout(4500);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (["warning", "error"].includes(m.type())) errors.push(m.text()); });
  await page.route("**/*", route => {
    if (route.request().isNavigationRequest()) return route.fulfill({ contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${mobile ? "mobile-app" : ""}"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>Kuma Player</title><body><div id="root"></div></body></html>` });
    const art = covers[Number(route.request().url().split("/").at(-1))];
    return art ? route.fulfill({ path: fileURLToPath(new URL("../../" + art, import.meta.url)) }) : route.abort();
  });
  await page.goto("https://player.invalid/");
  await page.evaluate(({ mobile, platform, coverCount }) => {
    const roots = ["https://catalog.invalid", "https://api.asmr-200.com"].map((path, i) => ({
      path, id: i + 1, type: "kikoeru", name: "测试", workDirectoryDepth: 1, workCount: 24, status: "available",
    }));
    const works = Array.from({ length: 28 }, (_, i) => {
      const type = i % 4;
      const id = type === 2 ? "voice-comic:test:work-" + i : type === 3 ? "local:" + i : "kikoeru:root-" + (2 - type) + ":" + (100001 + i);
      const name = ["海风与夏夜", "雨中的电车", "星河探险", "海边的日落"][type];
      const video = type >= 2;
      const path = id + ".mp4";
      return { id, title: name + " · " + (Math.floor(i / 4) + 1), sourceType: type === 2 ? "manual" : type === 3 ? "local" : "kikoeru",
        language: "zh", creator: "晴空社", workKind: "folder", rootPaths: video ? [] : [roots[1 - type].path],
        audioCount: +!video, videoCount: +video, imageCount: 0, coverPath: "https://player.invalid/" + i % coverCount,
        subtitleFiles: [], mediaFiles: video ? [{ type: "video", id: path, path, relativePath: path, url: path }] : [],
        progress: .12 + .08 * type, lastPlayedAt: new Date(Date.UTC(2026, 11, 30 - i)).toISOString() };
    });
    const comics = works.filter(w => w.sourceType === "manual");
    const dual = comics[0];
    const original = dual.mediaFiles[0];
    const translated = dual.id + "-zh.mp4";
    dual.mediaFiles.push({ type: "video", id: translated, path: translated, relativePath: "汉化版.mp4", url: translated });
    dual.videoCount = 2;
    dual.metadataJson = { voiceComicEditions: { [original.id]: "original", [translated]: "translated" },
      voiceComicLastPlayedMediaId: translated };
    const local = works.filter(w => w.sourceType !== "manual");
    local.push({ ...local[2], id: "local:new", progress: 0, lastPlayedAt: null, title: "海边的日落 · 未播放" });
    window.dlsitePlayer = { isMobile: mobile, isTauri: true, platform, supportsVoiceComics: true, on: () => () => {},
      async invoke(channel, payload) {
        if (channel === "settings:get") return payload === "voiceComic.enabled" ? true : null;
        if (channel === "library:listRoots") return roots;
        if (channel === "library:listWorks") return local;
        if (channel === "kikoeru:getWork" || channel === "kikoeru:getTracks") {
          return local.find(work => work.id === "kikoeru:root-" + payload.rootId + ":" + payload.workId);
        }
        if (channel === "kikoeru:listWorks") {
          const items = local.filter(w => w.rootPaths.includes(roots[payload.rootId - 1].path) && w.title.includes(payload.query ?? ""));
          return { items, totalCount: items.length, currentPage: 1, totalPages: 1, pageSize: payload.pageSize };
        }
        if (channel === "voiceComic:getConfig") return { configured: true, sourceId: "test" };
        if (channel === "voiceComic:getScanStatus") return { running: false };
        if (channel === "voiceComic:recentWorks") return comics;
        if (channel === "voiceComic:listWorks") return payload.mode === "page"
          ? { items: comics, totalCount: comics.length, nextCursor: null }
          : payload.mode === "selection" ? comics.filter(w => payload.ids.includes(w.id)) : comics;
        return [];
      },
    };
  }, { mobile, platform, coverCount: covers.length });
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  const nav = page.locator(mobile ? ".mobile-tabs" : ".sidebar");
  const list = page.locator(".catalog-page:visible > :is(.fs-library-results, .voice-comic-library, .local-library-body)");
  const input = page.getByRole("searchbox");
  const focused = () => input.evaluate(el => el === document.activeElement);
  const idle = () => page.waitForFunction(() => !document.querySelector(".catalog-page > [style*='blur(']"));
  const shot = async name => {
    if (!process.env.PULL_SHOTS) return;
    await page.waitForFunction(() => !document.getAnimations().some(a => a.playState === "running" &&
      a.effect.target?.closest(".library-pull, .library-header-search, .card-artwork, .comic-cover-frame, .voice-comic-cover") &&
      a.effect.getTiming().iterations !== Infinity));
    await page.screenshot({ path: process.env.PULL_SHOTS + "/" + platform + "-" + name + ".png" });
  };
  const session = await page.context().newCDPSession(page);
  const touch = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
  const start = async () => {
    const box = await list.boundingBox();
    const x = box.x + 86, y = box.y + 72;
    if (mobile) await touch("touchStart", { x, y });
    else { await page.mouse.move(x, y); await page.mouse.down(); }
    return dy => mobile ? touch("touchMove", { x, y: y + dy }) : page.mouse.move(x, y + dy);
  };
  const end = () => mobile ? touch("touchEnd") : page.mouse.up();
  const recentComic = list.locator('[data-recent-source="comic"]').first();
  await recentComic.waitFor();
  assert.equal(await recentComic.locator(".recent-media-badge").textContent(), "漫画");
  assert.match(await recentComic.locator("small").textContent(), /汉化版/);
  await list.locator("img[data-artwork=ready]").first().waitFor();
  assert.equal(page.url(), "https://player.invalid/");
  assert.equal(await page.title(), "Kuma Player");
  assert.equal(await page.locator("vite-error-overlay").count(), 0);
  await shot("recent");
  // A narrow phone alone cannot catch the old 600px cap on the recent search.
  const recentRow = page.locator('[data-library-mode="recent"] .library-header-toolbar');
  const checkRecentRow = async (hasActions = true) => {
    const row = await recentRow.evaluate(el => {
      const field = el.querySelector(".library-header-search").getBoundingClientRect();
      const actions = el.querySelector(".recent-actions")?.getBoundingClientRect();
      const button = el.querySelector(".recent-manage");
      const box = button?.getBoundingClientRect() ?? field;
      const style = getComputedStyle(el);
      return {
        right: el.getBoundingClientRect().right - parseFloat(style.paddingRight) - box.right,
        gap: actions ? actions.left - field.right - parseFloat(style.columnGap) : 0,
        offset: box.top - field.top, height: box.height - field.height,
        border: button && getComputedStyle(button).borderTopStyle,
      };
    });
    assert.ok([row.right, row.gap, row.offset, row.height].every(n => Math.abs(n) < 1), JSON.stringify(row));
    assert.equal(row.border, hasActions ? "solid" : null);
  };
  if (platform === "ios") await page.setViewportSize({ width: 1366, height: 1024 });
  await checkRecentRow();
  await recentRow.getByRole("button", { name: "管理" }).click();
  await recentRow.getByRole("button", { name: "移除" }).waitFor();
  await checkRecentRow();
  await recentRow.getByRole("button", { name: "取消" }).click();
  await input.fill("没有这部作品");
  await list.getByText("没有匹配的作品。", { exact: true }).waitFor();
  await checkRecentRow(false);
  await input.fill("");
  await input.blur();
  await recentRow.getByRole("button", { name: "管理" }).waitFor();
  if (platform === "ios") await page.setViewportSize({ width, height });
  await checkRecentRow();
  const move = await start();
  await move(54);
  const position = () => list.evaluate(el => parseFloat(el.style.translate.split(" ")[1]) || 0);
  await list.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  const half = await position();
  await shot("partial");
  await move(122);
  await page.locator(".library-pull[data-ready]").waitFor({ state: "attached" });
  assert.equal(await focused(), false);
  if (!reduced) {
    await page.waitForFunction(() => document.querySelector(".local-library-body")?.style.filter.includes("blur(5px)"));
    assert.ok(half > 0 && half < await position());
  } else assert.equal(await position(), 0);
  await shot("pull");
  await list.evaluate(el => {
    window.releaseFrames = [];
    function sample() {
      window.releaseFrames.push(parseFloat(el.style.translate.split(" ")[1]) || 0);
      if (el.style.translate) requestAnimationFrame(sample);
    }
    sample();
  });
  await end();
  assert.ok(await focused(), "focus must be synchronous with release");
  await idle();
  if (!reduced) {
    const frames = await page.evaluate(() => window.releaseFrames);
    assert.ok(frames.filter(n => n > 2 && n < 47).length >= 3, "missing release frames " + frames);
    console.log(platform, "release positions", frames.map(Math.round).join(" "));
  }
  await page.keyboard.insertText("海边的日落");
  await list.getByText("海边的日落 · 1", { exact: true }).waitFor();
  assert.equal(await list.getByText(/未播放|星河探险/).count(), 0);
  await list.locator("img[data-artwork=ready]").first().waitFor();
  await shot("filtered");
  if (mobile) {
    // Hold the finger still before lifting. A fast synthetic fling can carry
    // native scrolling into the next contact or away from the top.
    const lift = async () => { await page.waitForTimeout(140); await end(); };
    // Dismiss on the first vertical movement without blocking native scroll.
    const scroll = await start();
    await scroll(-40);
    assert.equal(await focused(), false, "scrolling must dismiss the keyboard before release");
    await scroll(-105);
    await lift();
    await page.waitForFunction(() => document.querySelector(".local-library-body").scrollTop > 0);
    const back = await start();
    await back(140);
    await back(340);
    await lift();
    await page.waitForFunction(() => document.querySelector(".local-library-body").scrollTop === 0);
    assert.equal(await focused(), false, "a return to the top must not reopen search");
    assert.equal(await input.inputValue(), "海边的日落");

    // A returning row's placeholder can be removed by image decode between
    // touchstart and touchend. Keep the timing deterministic without a real fetch.
    const placeholder = await list.evaluateHandle(el => {
      const node = document.createElement("span");
      node.style.cssText = "position:absolute;inset:0;z-index:1";
      node.addEventListener("touchstart", () => node.dataset.hit = "yes", { passive: true });
      el.querySelector(".cover").append(node);
      return node;
    });
    const retry = await start();
    await retry(42);
    assert.equal(await placeholder.evaluate(el => { el.remove(); return el.dataset.hit; }), "yes");
    await retry(128);
    await page.locator(".library-pull[data-ready]").waitFor({ state: "attached" });
    assert.equal(await focused(), false);
    await end();
    assert.ok(await focused(), "losing the cover under the finger must not lose the second pull");
    assert.equal(await input.inputValue(), "海边的日落");
    await idle();

    // Even at the top, the gesture dismissing the keyboard cannot reopen it.
    const dismiss = await start();
    await dismiss(42);
    assert.equal(await focused(), false, "pulling down must dismiss the keyboard before release");
    await dismiss(128);
    await lift();
    assert.equal(await focused(), false, "keyboard dismissal consumes just this contact");
    assert.equal(await input.inputValue(), "海边的日落");
    const reopen = await start();
    await reopen(120);
    await end();
    assert.ok(await focused(), "the very next pull must reactivate search");
    await idle();
  } else {
    // Replay AppKit contact phases and WebKit's independent wheel stream.
    // Even with the pointer over a different item, a pause is not a lift.
    const pan = (phase, y) => list.evaluate((el, [phase, y]) => {
      window.dlsitePlayer.nativeGallerySwipes = true;
      const box = el.getBoundingClientRect();
      window.routeSwipe([phase === "pull" ? box.left + 80 : 2, innerHeight - box.top - 12, y, phase]);
    }, [phase, y]);
    const selected = () => input.evaluate(el => [el.selectionStart, el.selectionEnd]);
    const advance = async (y, wait) => {
      await pan("move", y);
      await page.waitForTimeout(wait);
      assert.ok(await position() > 0, "slow pull lost between samples");
    };
    await input.fill("晴空社");
    await list.getByText("星河探险 · 1", { exact: true }).waitFor();
    await input.blur();
    await pan("pull", 0);
    await advance(40, 350);
    await advance(105, 550);
    assert.equal(await focused(), false);
    await pan("end", 105);
    assert.ok(await focused());
    await idle();
    await input.evaluate(el => el.setSelectionRange(2, 2));
    assert.ok(await list.evaluate(el => { el.scrollTop = 90; return el.scrollTop > 0; }));
    await pan("pull", 0);
    await list.evaluate(el => el.scrollTop = 0);
    await pan("move", 145);
    await pan("end", 145);
    assert.deepEqual(await selected(), [2, 2]);
    await pan("pull", 7);
    await advance(116, 300);
    assert.deepEqual(await selected(), [2, 2]);
    await pan("end", 116);
    assert.deepEqual(await selected(), [0, "晴空社".length]);
    await idle();
    await input.blur();
    await page.mouse.wheel(0, -260);
    await page.waitForTimeout(230);
    assert.equal(await focused(), false, "WebKit momentum was counted as a new pull");
    await page.evaluate(() => { window.dlsitePlayer.nativeGallerySwipes = false; });
  }
  await input.fill("");
  await input.blur();

  // Reverse across the threshold, or return from further down in one stroke.
  const reverse = await start();
  await reverse(115);
  await reverse(40);
  await end();
  await idle();
  assert.equal(await focused(), false);
  await list.evaluate(el => el.scrollTop = 90);
  const midway = await start();
  await midway(120);
  await midway(210);
  await end();
  assert.equal(await focused(), false);
  await list.evaluate(el => el.scrollTop = 0);
  for (const [name, term] of [["ASMR.ONE", "海风与夏夜"], ["Kikoeru", "雨中的电车"],
    ["音声漫画", "星河探险"], [mobile ? "本地" : "本地音声", "海边的日落"]]) {
    const online = name === "ASMR.ONE" || name === "Kikoeru";
    if (online) {
      if (name === "ASMR.ONE") await nav.getByRole("button", { name: "在线库", exact: true }).click();
      await page.getByRole("group", { name: "在线库来源" }).getByRole("button", { name, exact: true }).click();
    } else await nav.getByRole("button", { name, exact: true }).click();
    await list.getByText(term + " · 1", { exact: true }).first().waitFor();
    if (online) {
      const card = list.locator(".fs-work-card").first();
      const favorite = card.locator(".work-favorite");
      for (const liked of [false, true]) {
        await card.locator(`.work-favorite[aria-pressed="${liked}"]`).waitFor();
        // The transparent border increases the hit area without enlarging the painted circle.
        const [heart, play] = await card.evaluate(el => [".work-favorite", ".fs-quick-play"].map((selector, i) => {
          const button = el.querySelector(selector);
          const style = getComputedStyle(button);
          return { top: style.top, inset: i ? style.right : style.left, hit: [button.offsetWidth, button.offsetHeight],
            clip: style.backgroundClip, circle: [button.clientWidth, button.clientHeight], icon: button.querySelector("svg").clientWidth };
        }));
        assert.deepEqual(heart, play);
        assert.deepEqual(heart.hit, [44, 44]);
        assert.equal(heart.clip, "padding-box");
        assert.deepEqual(heart.circle, [34, 34]);
        if (mobile) await favorite.tap();
        else await favorite.click();
      }
      await card.locator('.work-favorite[aria-pressed="false"]').waitFor();
    }
    if (term === "星河探险") {
      const card = list.getByRole("button", { name: "查看作品 星河探险 · 1", exact: true });
      await card.locator('img[data-ready=true]').waitFor();
      assert.deepEqual(await card.locator(".voice-comic-card-editions > span").allTextContents(), ["中", "日"]);
      assert.equal(await list.locator(".recent-media-badge").count(), 0);
      await shot("editions");
    }
    assert.equal(await input.inputValue(), "");
    const drag = await start();
    await drag(44);
    await drag(132);
    await end();
    assert.ok(await focused(), name);
    await page.keyboard.insertText(term + " · 1");
    await list.getByText(term + " · 2", { exact: true }).waitFor({ state: "detached" });
    await list.getByText(term + " · 1", { exact: true }).first().waitFor();
    await idle();
    if (platform === "android") {
      // Android resizes the WebView to the space above the IME. At 440 dpi
      // this phone has only 110 CSS px left, even when the mini player is on.
      const mini = page.locator(".player-bar.mobile-mini");
      const result = list.locator(".fs-work-card-copy strong, .work-card-body strong, .voice-comic-card-title").first();
      const intersects = (el, minHeight) => {
        const r = el.getBoundingClientRect();
        const top = Math.max(0, r.top);
        const bottom = Math.min(innerHeight, r.bottom);
        return bottom - top >= minHeight && el.contains(document.elementFromPoint(r.left + r.width / 2, (top + bottom) / 2));
      };
      const landscape = { width: 840, height: 342 };
      const typing = { width: 840, height: 110 };
      for (const playing of [false, true]) {
        if (playing) {
          // Reuse the production footer, reserving its actual active row.
          await mini.evaluate(el => { el.hidden = false; el.dataset.hasMedia = "true"; });
          assert.ok(await mini.isVisible());
          await page.setViewportSize(landscape);
          await input.tap();
        }
        assert.ok(await focused());
        await page.setViewportSize(typing);
        await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.ok(await input.evaluate(intersects, 30), "Search must remain visible over the keyboard");
        assert.ok(await result.evaluate(intersects, 16), "First match must be readable over the keyboard");
        assert.equal(await input.inputValue(), term + " · 1");
        await shot("landscape-search-" + name + "-" + playing);
        if (playing && name === "Kikoeru") {
          // A visible result must also survive the input blur on touch.
          const box = await result.boundingBox();
          await page.touchscreen.tap(box.x + 24, box.y + 10);
          await page.setViewportSize(landscape);
          await page.locator(".work-detail-back").tap();
          await page.locator(".work-detail-back").waitFor({ state: "detached" });
        } else {
          await page.setViewportSize(landscape);
          await input.blur();
        }
        assert.ok(await nav.isVisible());
        assert.equal(await mini.isVisible(), playing);
        await page.setViewportSize({ width, height });
      }
      await mini.evaluate(el => { el.hidden = true; el.dataset.hasMedia = "false"; });
    }
  }
  await input.fill("未播放");
  await list.getByText(/未播放/).waitFor();
  assert.equal(await list.locator(".work-card").count(), 1);
  if (!mobile) {
    await input.blur();
    await page.mouse.wheel(0, -240);
    await page.waitForFunction(() => document.activeElement?.type === "search");
    assert.deepEqual(await input.evaluate(el => [el.selectionStart, el.selectionEnd]), [0, 3]);
  }
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Passed", platform, width, height, "reduced motion", reduced);
}
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  await exercise(browser, "ios", 390, 844);
  await exercise(browser, "darwin", 1280, 850);
  await exercise(browser, "android", 412, 915, true);
} finally {
  await browser.close();
}
