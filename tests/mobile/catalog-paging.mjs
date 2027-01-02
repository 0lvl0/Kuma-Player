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
    import { useState } from "react";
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
    window.searches = [];
    window.pending = new Map();
    window.offset = 0;
    const now = Date.now;
    Date.now = () => now() + window.offset;
    window.dlsitePlayer = { isMobile: mobile, isTauri: true, platform: mobile ? "ios" : "darwin",
      async invoke(channel, { page, pageSize, query } = {}) {
        if (channel !== "kikoeru:listWorks") return [];
        if (query) {
          window.searches.push(query);
          await new Promise(resolve => window.searchReady = resolve);
          return { currentPage: 1, pageSize, totalCount: 2, totalPages: 1, items: items.slice(4, 6) };
        }
        window.calls.push(page);
        if (page > 1 || window.holdFirst) await new Promise(resolve => window.pending.set(page, resolve));
        window.pending.delete(page);
        const rows = items.slice((page - 1) * pageSize, page * pageSize);
        if (window.changed && page === 1) rows[0] = { ...rows[0], id: "new", title: "新到的作品" };
        return { currentPage: page, pageSize, totalCount: items.length, totalPages: Math.ceil(items.length / pageSize),
          items: rows };
      }
    };
    function Fixture() {
      const [shown, setShown] = useState(true);
      const [search, setSearch] = useState("");
      window.show = setShown;
      const lib = useKikoeruLibrary({ root, page: 1, batchSize: 40, searchQuery: search, activeTags: [], catalogEnabled: shown,
        sortMode: "release", subtitleFilter: "all", selectedWork: null });
      const works = lib.pageData?.items ?? [];
      window.visible = works.map(w => w.id);
      window.checking = lib.listQuery.isFetching;
      if (!shown) return null;
      return <main className="app-shell" data-tauri-shell>
        {!mobile && <aside/>}<section className="workspace"><KikoeruLibraryView root={root}
          works={works} totalCount={items.length} scrollFeed={lib.scrollFeed} sortMode="release"
          searchQuery={search} onSearchQueryChange={setSearch} onOpenDetails={() => {}} />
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
  for (const [width, height, mobile] of [[1024, 1366, true], [1560, 940, false], [393, 852, true]]) {
    const page = await browser.newPage({viewport: {width, height}, isMobile: mobile, hasTouch: mobile});
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.setContent(`<!doctype html><html class="${mobile ? "mobile-app" : ""}"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>`);
    await page.addStyleTag({content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text});
    await page.addScriptTag({content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text});
    const list = page.locator(".fs-library-results");
    const backToTop = page.getByRole("button", { name: "回到顶部" });
    const waitForPage = n => page.waitForFunction(n => window.pending.has(n), n);
    const release = n => page.evaluate(n => window.pending.get(n)(), n);
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const traceReturn = () => list.evaluate(el => {
      window.returnFrames = [];
      window.addEventListener("click", () => {
        window.returnFrames = [el.scrollTop];
        function sample() {
          window.returnFrames.push(el.scrollTop);
          if (el.scrollTop > 0 && window.returnFrames.length < 300) requestAnimationFrame(sample);
        }
        requestAnimationFrame(sample);
      }, { capture: true, once: true });
    });
    const expectReturn = async () => {
      await page.waitForFunction(() => window.returnFrames?.at(-1) === 0);
      await settle();
      const frames = await page.evaluate(() => window.returnFrames);
      const middle = frames.filter(y => y > frames[0] * .05 && y < frames[0] * .95);
      assert.ok(new Set(middle).size >= 3, "Expected a visible return animation: " + frames);
      assert.equal(await list.evaluate(el => el.scrollTop), 0);
    };
    const revisit = async (check = false) => {
      await page.evaluate(() => window.show(false));
      await list.waitFor({ state: "detached" });
      await page.evaluate(check => {
        if (check) { window.offset += 31_000; window.holdFirst = true; }
        window.show(true);
      }, check);
      await list.waitFor();
      await settle();
    };
    const position = () => list.evaluate(el => {
      const { top, bottom } = el.getBoundingClientRect();
      const first = [...el.querySelectorAll(".fs-work-card-button")].find(card => {
        const box = card.getBoundingClientRect();
        return box.top >= top && box.top < bottom;
      });
      return { top: el.scrollTop, id: first?.dataset.workId, count: window.visible.length };
    });
    await waitForPage(2);
    assert.equal(await page.evaluate(() => window.visible.length), 40);
    const initial = await list.evaluate(el => el.scrollHeight);
    await list.evaluate(el => { el.scrollTop = 30; });
    await waitForPage(3);
    await settle();
    await revisit();
    assert.deepEqual(await page.evaluate(() => window.calls), [1, 2, 3]);
    assert.equal(await list.evaluate(el => el.scrollTop), 30);
    assert.equal(await backToTop.count(), 0);
    if (mobile) {
      await page.evaluate(() => window.dispatchEvent(new Event("kuma:scroll-to-top")));
      await page.waitForFunction(() => document.querySelector(".fs-library-results").scrollTop === 0);
      await list.evaluate(el => { el.scrollTop = 30; });
    }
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
    await page.waitForFunction(() => window.visible.length >= 400);
    await list.evaluate(el => { el.scrollTop = 10 * el.clientHeight; });
    await settle();
    const {calls, visible} = await page.evaluate(() => ({calls:window.calls, visible:window.visible}));
    assert.deepEqual(calls, Array.from({length:calls.length}, (_, i) => i + 1));
    assert.deepEqual(visible, Array.from({length:visible.length}, (_, i) => String(i + 1)));
    assert.ok(calls.length * 40 - visible.length <= 80);
    // The first row has been recycled. Return without restarting the feed,
    // even while the next page is still pending.
    assert.equal(await list.locator('[data-work-id="1"]').count(), 0);
    await traceReturn();
    if (mobile) await backToTop.tap();
    else await backToTop.click();
    await expectReturn();
    assert.deepEqual(await position(), { top: 0, id: "1", count: visible.length });
    assert.deepEqual(await page.evaluate(() => window.calls), calls);

    // A fling can commit a queued delta after the tap. Reproduce that
    // ordering even on machines that finish decelerating between test steps.
    await list.evaluate(el => { el.scrollTop = 3 * el.clientHeight; });
    await backToTop.waitFor();
    await traceReturn();
    await list.evaluate(el => {
      window.addEventListener("click", () => requestAnimationFrame(() => { el.scrollTop += 52; }), { once: true });
    });
    if (mobile) {
      // WKWebView sometimes dispatches only touch events while decelerating.
      await backToTop.evaluate(button => {
        const list = document.querySelector(".fs-library-results");
        const { x, y } = button.getBoundingClientRect();
        const send = (type, dy = 0) => {
          const point = new Touch({ target: button, identifier: 1, clientX: x + 22, clientY: y + 22 + dy });
          button.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true,
            touches: type === "touchstart" || type === "touchmove" ? [point] : [], changedTouches: [point] }));
        };
        const top = list.scrollTop;
        send("touchstart"); send("touchcancel");
        send("touchstart"); send("touchmove", -48); send("touchend", -48);
        if (list.scrollTop !== top) throw Error("A drag or cancelled touch activated the button");
        send("touchstart");
        list.scrollTop += 180;
        send("touchend");
      });
    } else {
      const box = await list.boundingBox();
      const button = await backToTop.boundingBox();
      await page.mouse.move(box.x + 100, box.y + 100);
      await page.mouse.wheel(0, 160);
      await page.mouse.click(button.x + button.width / 2, button.y + button.height / 2);
      await page.mouse.move(box.x + 100, box.y + 100);
      for (const dy of [80, 40, 18]) await page.mouse.wheel(0, dy);
    }
    await expectReturn();
    assert.deepEqual(await position(), { top: 0, id: "1", count: visible.length });
    assert.equal(await backToTop.isVisible(), false);
    assert.equal(await list.evaluate(el => el.style.overflowY), "");
    assert.deepEqual(await page.evaluate(() => window.calls), calls);
    // A new contact during the handoff owns the list. The pending animation
    // must never drag it back, even after the button disappears.
    await list.evaluate(el => { el.scrollTop = 2 * el.clientHeight; });
    await backToTop.waitFor();
    await list.evaluate(el => {
      el.scrollTop += 120;
      document.querySelector(".library-back-top").click();
      el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
      el.scrollTop = 180;
    });
    await settle();
    assert.deepEqual(await list.evaluate(el => [el.scrollTop, el.style.overflowY]), [180, ""]);
    // A touch during the animation must stop it at the visible position.
    await list.evaluate(el => { el.scrollTop = 3 * el.clientHeight; });
    await backToTop.click();
    await page.waitForFunction(() => {
      const el = document.querySelector(".fs-library-results");
      return el.scrollTop > el.clientHeight && el.scrollTop < 2.8 * el.clientHeight;
    });
    await list.evaluate(el => el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" })));
    await settle();
    const stopped = await list.evaluate(el => el.scrollTop);
    await settle();
    assert.ok(stopped > 0 && stopped === await list.evaluate(el => el.scrollTop));

    await page.emulateMedia({ reducedMotion: "reduce" });
    await list.evaluate(el => { el.scrollTop = 3 * el.clientHeight; });
    await backToTop.waitFor();
    assert.equal(await list.evaluate(el => {
      el.scrollTop += 100;
      document.querySelector(".library-back-top").click();
      return el.scrollTop;
    }), 0);
    await settle();
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (!mobile) {
      await page.mouse.wheel(0, 120);
      await page.waitForFunction(() => document.querySelector(".fs-library-results").scrollTop > 0);
    }
    await list.evaluate(el => { el.scrollTop = 3900; });
    await settle();
    const saved = await position();
    assert.equal(saved.top, 3900);
    assert.ok(saved.id);
    const input = page.getByRole("searchbox");
    await input.fill("海");
    await page.waitForTimeout(50);
    await input.press("Escape");
    await settle();
    assert.deepEqual(await position(), saved);
    assert.deepEqual(await page.evaluate(() => window.calls), calls);
    assert.deepEqual(await page.evaluate(() => window.searches), []);

    // Old cards remain visible while the server works, but cannot be selected.
    await input.fill("海风");
    await page.waitForFunction(() => !!window.searchReady);
    await page.getByText("正在搜索…").waitFor();
    assert.equal(await list.evaluate(el => el.inert), true);
    assert.equal(await backToTop.isVisible(), false);
    if (mobile) {
      await page.evaluate(() => window.dispatchEvent(new Event("kuma:scroll-to-top")));
      await settle();
    }
    assert.deepEqual(await position(), saved);
    await page.evaluate(() => window.searchReady());
    await page.waitForFunction(() => window.visible.length === 2);
    assert.equal(await list.evaluate(el => el.scrollTop), 0);
    await input.press("Escape");
    await settle();
    assert.deepEqual(await position(), saved);
    assert.deepEqual(await page.evaluate(() => window.calls), calls);
    assert.deepEqual(await page.evaluate(() => window.searches), ["海风"]);

    await revisit(true);
    await waitForPage(1);
    await backToTop.waitFor();
    assert.deepEqual(await position(), saved);
    await list.evaluate(el => { el.scrollTop += 310; });
    await settle();
    const moved = await position();
    await release(1);
    await page.waitForFunction(() => !window.checking);
    await settle();
    assert.deepEqual(await position(), moved);
    assert.deepEqual(await page.evaluate(() => window.calls), [...calls, 1]);

    await page.evaluate(() => { window.changed = true; });
    await revisit(true);
    await waitForPage(1);
    await release(1);
    const update = page.getByRole("button", { name: "查看更新", exact: true });
    await update.waitFor();
    assert.deepEqual(await position(), moved);
    await update.click();
    await page.waitForFunction(() => window.visible[0] === "new");
    assert.equal(await list.evaluate(el => el.scrollTop), 0);
    assert.equal(await page.evaluate(() => window.calls.filter(n => n === 1).length), 3);
    assert.deepEqual(errors, []);
    await page.close();
  }
} finally { await browser.close(); }
