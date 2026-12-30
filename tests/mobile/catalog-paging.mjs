// node tests/mobile/catalog-paging.mjs. Hold individual server pages so that
// paging order and the refill after an append do not depend on machine speed.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { KikoeruLibraryView } from "./src/renderer/components/KikoeruLibraryView";
    import { useKikoeruLibrary } from "./src/renderer/hooks/useKikoeruLibrary";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/tauri/mobile.css";
    const mobile = document.documentElement.classList.contains("mobile-app");
    const root = { id: 1, path: "https://catalog.invalid", status: "available" };
    const items = Array.from({length: 2141}, (_, i) => ({
      id: String(i + 1), title: "作品 " + (i + 1), creator: "测试", audioCount: 1, videoCount: 0,
    }));
    window.calls = [];
    window.pending = new Map();
    window.dlsitePlayer = { isMobile: mobile, isTauri: true, platform: mobile ? "ios" : "darwin",
      async invoke(channel, { page, pageSize } = {}) {
        if (channel !== "kikoeru:listWorks") return [];
        window.calls.push(page);
        if (page > 1) await new Promise(resolve => window.pending.set(page, resolve));
        window.pending.delete(page);
        return { currentPage: page, pageSize, totalCount: items.length, totalPages: Math.ceil(items.length / pageSize),
          items: items.slice((page - 1) * pageSize, page * pageSize) };
      }
    };
    function Fixture() {
      const lib = useKikoeruLibrary({ root, page: 1, batchSize: 40, searchQuery: "", activeTags: [],
        sortMode: "release", subtitleFilter: "all", selectedWork: null });
      const works = lib.pageData?.items ?? [];
      window.visible = works.map(w => w.id);
      return <main className="app-shell" data-tauri-shell>
        {!mobile && <aside/>}<section className="workspace"><KikoeruLibraryView root={root}
          works={works} totalCount={items.length} scrollFeed={lib.scrollFeed} sortMode="release"
          searchQuery="" onSearchQueryChange={() => {}} onOpenDetails={() => {}} />
        </section>{mobile && <nav className="mobile-tabs"/>}
      </main>;
    }
    createRoot(document.querySelector("#root")).render(
      <QueryClientProvider client={new QueryClient()}><Fixture/></QueryClientProvider>
    );
  ` },
});

const browser = await chromium.launch({executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH});
try {
  for (const mobile of [true, false]) {
    const page = await browser.newPage({viewport: mobile ? {width:1024, height:1366} : {width:1560, height:940}, isMobile: mobile});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.setContent(`<!doctype html><html class="${mobile ? "mobile-app" : ""}"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>`);
    await page.addStyleTag({content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text});
    await page.addScriptTag({content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text});
    const list = page.locator(".fs-library-results");
    const waitForPage = n => page.waitForFunction(n => window.pending.has(n), n);
    const release = n => page.evaluate(n => window.pending.get(n)(), n);
    await waitForPage(2);
    assert.equal(await page.evaluate(() => window.visible.length), 40);
    const initial = await list.evaluate(el => el.scrollHeight);
    await list.evaluate(el => { el.scrollTop = 30; });
    await waitForPage(3);
    await release(3);
    assert.equal(await page.evaluate(() => window.visible.length), 40);
    assert.equal(await list.evaluate(el => el.scrollHeight), initial);
    // Page 2 is still blocked. The second gesture stops one viewport before the end.
    await list.evaluate(el => { el.scrollTop = el.scrollHeight - 2 * el.clientHeight; });
    const top = await list.evaluate(el => el.scrollTop);
    await release(2);
    // No new gesture is sent. Page three must enter the actual list as
    // soon as the gap closes, not just sit in the speculative page map.
    await page.waitForFunction(() => window.visible.length >= 120);
    await waitForPage(4);
    assert.equal(await list.evaluate(el => el.scrollTop), top);
    for (let n = 4; n <= 10; n++) {
      await waitForPage(n);
      await release(n);
      await list.evaluate(el => { el.scrollTop = el.scrollHeight - 1.5 * el.clientHeight; });
      await waitForPage(n + 1);
    }
    const {calls, visible} = await page.evaluate(() => ({calls:window.calls, visible:window.visible}));
    assert.deepEqual(calls, Array.from({length:calls.length}, (_, i) => i + 1));
    assert.deepEqual(visible, Array.from({length:visible.length}, (_, i) => String(i + 1)));
    assert.ok(calls.length * 40 - visible.length <= 80);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally { await browser.close(); }
