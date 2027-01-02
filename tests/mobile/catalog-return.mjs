// node tests/mobile/catalog-return.mjs — real App, synthetic Kikoeru library.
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
  ` },
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const portrait = { width: 393, height: 851 };
  const landscape = { width: portrait.height, height: portrait.width };
  const page = await browser.newPage({ viewport: portrait, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => route.request().isNavigationRequest() ? route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="mobile-app"><meta name="viewport" content="width=device-width,initial-scale=1">
      <title>Kuma Player</title><body><div id="root"></div></body></html>`,
  }) : route.abort());
  await page.goto("https://player.invalid/");
  await page.evaluate(() => {
    const root = { path: "https://catalog.invalid", id: 1, type: "kikoeru", name: "测试",
      workDirectoryDepth: 1, workCount: 260, status: "available" };
    const works = Array.from({ length: root.workCount }, (_, i) => ({
      id: "kikoeru:root-1:" + (100260 - i), title: "作品 " + (260 - i), sourceType: "kikoeru",
      language: "zh", creator: "晴空社", workKind: "folder", rootPaths: [root.path],
      audioCount: 1, videoCount: 0, imageCount: 0, coverPath: null, subtitleFiles: [], mediaFiles: [], progress: 0,
    }));
    window.dlsitePlayer = { isMobile: true, isTauri: true, platform: "android", on: () => () => {},
      offline: { list: async () => ({ albums: [], availableBytes: 1e9 }), progress: async () => null },
      async invoke(channel, payload) {
        if (channel === "settings:get") return null;
        if (channel === "library:listRoots") return [root];
        if (channel === "kikoeru:getTracks" || channel === "kikoeru:getWork") return works[100260 - Number(payload.workId)];
        if (channel === "kikoeru:listWorks") return {
          items: works, totalCount: works.length, currentPage: 1, totalPages: 1, pageSize: works.length,
        };
        return [];
      },
    };
  });
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  // Keep Recent mounted behind Kikoeru. Both react to the cover-badge breakpoint.
  await page.locator('.mobile-page[data-page="recent"] .local-library-body').waitFor();
  await page.locator(".mobile-tabs").getByRole("button", { name: "在线库", exact: true }).tap();
  await page.getByRole("group", { name: "在线库来源" }).getByRole("button", { name: "Kikoeru" }).tap();
  const list = page.locator(".fs-library-results");
  const back = page.locator(".work-detail-back");
  const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (const [id, rotate] of [[199, false], [199, true], [202, true]]) {
    await page.setViewportSize(portrait);
    await list.locator('.catalog-extent[data-columns="2"]').waitFor();
    await settle();
    // First visible row is 204 / 203. After reflow the same row contains 206 / 205 / 204.
    await list.evaluate(el => el.scrollTop = 28 * Number(el.querySelector(".catalog-extent").dataset.rowPitch) + 92);
    const target = list.locator(`[data-work-id="kikoeru:root-1:${100000 + id}"]`);
    await target.waitFor();
    await settle();
    const before = await list.evaluate(el => el.scrollTop);
    await target.tap();
    await back.waitFor();
    if (rotate) {
      await page.setViewportSize(landscape);
      await list.locator('.catalog-extent[data-columns="3"]').waitFor({ state: "attached" });
      await settle();
    }
    await back.tap();
    await back.waitFor({ state: "detached" });
    await settle();
    // The virtual grid also mounts off-screen cards. Measure the actual intersection.
    const result = await target.evaluate(card => {
      const el = card.closest(".fs-library-results");
      const view = el.getBoundingClientRect(), rect = card.getBoundingClientRect();
      return { top: el.scrollTop, visible: Math.min(view.bottom, rect.bottom) - Math.max(view.top, rect.top),
        maximum: Math.min(view.height, rect.height) };
    });
    assert.ok(result.visible >= result.maximum - 1, "Returned offscreen: " + JSON.stringify({ id, ...result }));
    if (!rotate) assert.equal(result.top, before, "Unrotated return moved the catalog");
  }
  // An empty device library has no header actions. Its divider and switcher
  // must still stay in place when switching from the cache and back.
  const tabs = page.locator(".mobile-tabs");
  const heading = page.locator(".mobile-page:not([inert]) .library-header-heading");
  const divider = () => heading.evaluate(el => el.getBoundingClientRect().bottom);
  const local = page.getByRole("group", { name: "本地内容" });
  for (const viewport of [portrait, { width: 820, height: 1180 }, { width: 1180, height: 820 }]) {
    await page.setViewportSize(viewport);
    await tabs.getByRole("button", { name: "播放列表" }).tap();
    await page.getByRole("button", { name: "自建列表", exact: true }).tap();
    const reference = await divider();
    await tabs.getByRole("button", { name: "本地", exact: true }).tap();
    await page.getByText("暂无离线作品", { exact: true }).waitFor();
    const position = await local.boundingBox();
    for (const name of ["已缓存", "本机文件", "已缓存"]) {
      await local.getByRole("button", { name }).tap();
      await local.getByRole("button", { name, pressed: true }).waitFor();
      await settle();
      assert.equal(await divider(), reference, name + " divider moved at " + viewport.width);
      assert.deepEqual(await local.boundingBox(), position, name + " switcher moved at " + viewport.width);
      assert.equal(await heading.locator("[data-page-back]").count(), 0);
    }
  }
  assert.deepEqual(errors, []);
  console.log("Passed Android catalog return with and without rotation");
} finally {
  await browser.close();
}
