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
    localStorage.setItem("mobile.showLocalLibrary", "true");
    window.dlsitePlayer = { isMobile: mobile, isTauri: true, platform, supportsVoiceComics: true, on: () => () => {},
      async invoke(channel, payload) {
        if (channel === "settings:get") return payload === "voiceComic.enabled" ? true : null;
        if (channel === "library:listRoots") return roots;
        if (channel === "library:listWorks") return local;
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
    [mobile ? "漫画" : "音声漫画", "星河探险"], [mobile ? "本机" : "本地文件夹", "海边的日落"]]) {
    await nav.getByRole("button", { name, exact: true }).click();
    await list.getByText(term + " · 1", { exact: true }).first().waitFor();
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
