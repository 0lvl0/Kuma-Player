// node tests/desktop/catalog-scroll.mjs. Real layout is required for grid measurements.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { useRef, useState } from "react";
    import { AppShell } from "./src/renderer/components/AppShell";
    import { KikoeruLibraryView } from "./src/renderer/components/KikoeruLibraryView";
    import { VoiceComicLibraryView } from "./src/renderer/components/VoiceComicLibraryView";
    import { LibraryGrid } from "./src/renderer/components/LibraryGrid";
    import { CatalogSnapshot, revealRetainedCatalog } from "./src/renderer/hooks/useCatalogSnapshot";
    import { DesktopPages, MobilePages } from "./src/renderer/mobile/MobilePages";
    import { WorkDetail } from "./src/renderer/components/WorkDetail";
    import cover from "./src/renderer/assets/kuma-library.webp";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/scrollbars.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";
    window.dlsitePlayer = { isTauri: true, platform: "darwin" };
    const works = Array.from({length: 2401}, (_, i) => ({
      id: String(i + 1), title: "作品 " + (i + 1) + (i % 13 ? "" : " 需要换行的长标题".repeat(6)),
      circle: "社团", creator: "社团", tags: [], versions: [], coverPath: cover, coverUrl: cover, hasSubtitles: true,
      metadataJson: {genres: i % 2 ? ["长标签第一项", "长标签第二项", "长标签第三项"] : []},
    }));
    const root = createRoot(document.querySelector("#root"));
    const mediaFiles = ["海岸.mp4", "晚风.mp4"].map(path => ({ type: "video", path, relativePath: path }));
    const work = { ...works[1], sourceType: "kikoeru", language: "ja", mediaFiles, subtitleFiles: [], videoCount: 2 };
    function Detail() {
      const [active, select] = useState(null);
      return <main className="app-shell" data-tauri-shell><aside/><section className="workspace">
        <div className="detail-stack">
          <WorkDetail work={work} activeVideo={active} onSelectMedia={select} onRefreshFiles={()=>{}}
            lastPlayedRelativePath={mediaFiles[0].path} />
        </div>
      </section><footer className="player-bar" hidden={!active}>
        <button onClick={() => select(null)}>停止播放</button>
      </footer></main>;
    }
    window.showDetail = () => root.render(<Detail/>);
    function Fixture({mode, size, resetKey = "test", live}) {
      const feed = { resetKey, hasMore: false, loading: false, error: null };
      const position = useRef(null);
      const snapshot = useRef(null);
      const [detail, open] = useState(null);
      window.enterPlayer = () => { snapshot.current?.(); open("player"); };
      const [count, grow] = useState(2000);
      window.grow = () => grow(works.length);
      const items = size ? works.slice(1, size + 1).map(work => ({ ...work, metadataJson: {} })) : works.slice(0, count);
      const props = {returnPosition:position, searchQuery:"", onSearchQueryChange:()=>{}};
      const catalog = mode === "comic" ? <VoiceComicLibraryView works={items} onOpenDetail={open} returnPosition={position}
              paging={{filters:{query:"",edition:"all",tag:null,sort:"catalog"},official:new Map(),scrollFeed:feed}} />
          : mode === "local" ? <LibraryGrid {...props} works={size ? items : works} onSelectWork={open} mode="recent"/>
          : <KikoeruLibraryView {...props} works={items} totalCount={size ?? works.length} scrollFeed={feed}
              root={{id:1,path:"https://catalog.invalid",status:"available"}} onContinuePlay={()=>{}} onOpenDetails={open}/>;
      const pane = detail && <button id="back" onClick={() => {
        if (live) revealRetainedCatalog(position);
        open(null);
      }}>返回</button>;
      return <AppShell activeView="recent" onNavigate={()=>{}} showVoiceComics
        player={<footer className="player-bar" hidden={!!size}/>}>
        {!live ? <CatalogSnapshot.Provider value={snapshot}>{pane ?? catalog}</CatalogSnapshot.Provider>
          : window.dlsitePlayer.isMobile ? <MobilePages view="recent" catalog={catalog} detail={pane} />
          : <DesktopPages catalog={catalog} detail={pane} />}
      </AppShell>;
    }
    window.show = (mode, size, resetKey, live) => root.render(
      <Fixture key={resetKey ? mode : mode + size} mode={mode} size={size} resetKey={resetKey} live={live}/>);
  ` },
});

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ignoreDefaultArgs: ["--hide-scrollbars"],
});
async function loadCatalog(page) {
  await page.setContent('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
}
const visibleInList = card => card.evaluate(el => {
  const list = el.closest(".fs-library-results, .voice-comic-library, .local-library-body");
  const viewport = list.getBoundingClientRect(), rect = el.getBoundingClientRect();
  return rect.top < viewport.bottom && rect.bottom > viewport.top;
});
try {
  // A touch must not light up the cover or move controls under the user's finger.
  for (const mobile of [false, true]) {
    const touch = await browser.newPage({ hasTouch: true, isMobile: mobile, viewport: { width: mobile ? 390 : 1180, height: 840 } });
    await loadCatalog(touch);
    await touch.addStyleTag({ content: ".fs-work-card * { transition: none !important; }" });
    await touch.evaluate(mobile => {
      window.dlsitePlayer.isMobile = mobile;
      document.documentElement.classList.toggle("mobile-app", mobile);
      window.show("online", 6);
    }, mobile);
    const card = touch.locator(".fs-work-card").first();
    const paint = () => card.evaluate(el => {
      const play = el.querySelector(".fs-quick-play");
      const cc = el.querySelector(".fs-caption-badge");
      const p = play.getBoundingClientRect(), c = cc.getBoundingClientRect();
      return {
        title: getComputedStyle(el.querySelector("strong")).color,
        zoom: getComputedStyle(el.querySelector(".fs-work-cover")).transform,
        accessible: getComputedStyle(play).opacity === "1" && getComputedStyle(play).pointerEvents === "auto"
          && getComputedStyle(cc).opacity === "1" && (c.right <= p.left || c.top >= p.bottom),
      };
    });
    const idle = await paint();
    assert.ok(idle.accessible);
    await card.locator(".fs-work-cover").hover();
    const hover = await paint();
    assert.notEqual(hover.title, idle.title);
    assert.notEqual(hover.zoom, idle.zoom);
    const session = await touch.context().newCDPSession(touch);
    const { x, y, width, height } = await card.locator(".fs-work-cover").boundingBox();
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
    assert.deepEqual(await paint(), idle);
    await session.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    await card.locator(".fs-quick-play").tap();
    assert.deepEqual(await paint(), idle);
    await card.locator("strong").hover();
    assert.deepEqual(await paint(), hover);
    await touch.close();
  }
  // A covered page keeps scrolling geometry alive, but rotation can put the
  // third row outside its viewport. A visible selection must not move at all.
  for (const [mobile, width, height, nextWidth, nextHeight, index] of [
    [true, 390, 844, 844, 390, 5], [true, 768, 1024, 1024, 768, 8], [false, 1920, 960, 1919, 960, 20],
  ]) {
    const touch = await browser.newPage({ hasTouch: true, isMobile: mobile });
    await loadCatalog(touch);
    await touch.evaluate(mobile => {
      Object.assign(window.dlsitePlayer, { isMobile: mobile, platform: mobile ? "ios" : "win32" });
      document.documentElement.classList.toggle("mobile-app", mobile);
    }, mobile);
    for (const mode of ["online", "comic", "local"]) {
      await touch.setViewportSize({ width, height });
      await touch.evaluate(mode => window.show(mode, 40, "live", true), mode);
      const selected = mode === "local"
        ? mobile ? touch.locator(`[data-work-index="${index}"] .work-card-main`) : touch.locator(".work-card-main").nth(index)
        : touch.locator(`[data-work-id="${index + 2}"]`);
      await selected.tap();
      const back = touch.locator("#back");
      await back.waitFor();
      await touch.setViewportSize({ width: nextWidth, height: nextHeight });
      const surface = touch.locator(".fs-library-results, .voice-comic-library, .local-library-body");
      const top = await surface.evaluate(async list => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return list.scrollTop;
      });
      const visible = await visibleInList(selected);
      await back.tap();
      await back.waitFor({ state: "detached" });
      assert.ok(await visibleInList(selected), mode + " returned offscreen at " + nextWidth);
      if (visible) assert.equal(await surface.evaluate(list => list.scrollTop), top);
    }
    await touch.close();
  }
  const page = await browser.newPage({ viewport: {width: 1860, height: 1100} });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await loadCatalog(page);
  const list = page.locator(".fs-library-results, .voice-comic-library, .local-library-body");
  const scroll = ratio => list.evaluate((el, fraction) => { el.scrollTop = fraction * (el.scrollHeight - el.clientHeight); }, ratio);
  // Opening the full player from the playback bar has no selected card.
  const checkPlayerReturn = async () => {
    const top = await list.evaluate(el => el.scrollTop);
    assert.ok(top > 0);
    await page.evaluate(() => window.enterPlayer());
    await page.locator("#back").click();
    await list.waitFor();
    await page.waitForFunction(y => Math.abs(document.querySelector(
      ".fs-library-results, .voice-comic-library, .local-library-body"
    ).scrollTop - y) <= 1, top, {timeout: 3000});
  };
  const resize = async (width, height) => {
    await page.setViewportSize({width, height});
    await page.locator(".app-shell").evaluate(async shell => {
      await Promise.all(shell.getAnimations().map(a => a.finished));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
  };
  // A narrow window, split view or rotation can repartition even a short
  // search result. Only an actual end position should follow the last row.
  for (const mobile of [false, true]) {
    await page.evaluate(mobile => {
      window.dlsitePlayer.isMobile = mobile;
      document.documentElement.classList.toggle("mobile-app", mobile);
    }, mobile);
    for (const mode of ["online", "comic"]) {
      const show = (size, key = "same") => page.evaluate(args => window.show(...args), [mode, size, key]);
      const gap = () => list.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
      const top = () => list.evaluate(el => el.scrollTop);
      await show(6);
      await resize(1366, 1100);
      assert.equal(await gap(), 0);
      await resize(700, 800);
      assert.ok(await gap() > 0 && await top() === 0);
      for (const size of [24, 25]) {
        await show(size);
        await resize(1366, 800);
        await scroll(1);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.ok(await top() > 0);
        if (!mobile && size === 24) {
          // Five columns: adding or removing item 25 doesn't add a row.
          const extra = list.locator('[data-work-id="26"]');
          await show(25);
          await extra.waitFor();
          await show(24);
          await extra.waitFor({ state: "detached" });
        }
        for (const width of mobile ? [920, 700, 390] : [920, 700]) {
          await resize(width, 800);
          assert.ok(Math.abs(await gap()) <= 1, mode + " " + size + " at " + width);
        }
        // The latest scroll wins on either side of the grid measurement.
        await list.evaluate((el, late) => {
          if (!late) return window.addEventListener("resize", () => { el.scrollTop = 0; }, { once: true });
          const width = el.clientWidth;
          const observer = new ResizeObserver(() => {
            if (el.clientWidth === width) return;
            observer.disconnect();
            el.scrollTop = 0;
          });
          observer.observe(el);
        }, size === 25);
        await resize(920, 800);
        assert.equal(await top(), 0);
        if (size === 24) {
          await scroll(.5);
          const middle = await top();
          await resize(700, 800);
          assert.ok(await top() > middle);
          await resize(920, 800);
          assert.ok(Math.abs(await top() - middle) <= 1);
          await scroll(1);
          const before = await top();
          const last = await list.locator('[data-work-id="25"]').elementHandle();
          await show(25);
          await list.locator('[data-work-id="26"]').waitFor();
          assert.equal(await top(), before, "appending a new row should not pull the user down");
          assert.ok(await last.evaluate(node => node.isConnected));
          await last.dispose();
        }
      }
      await scroll(1);
      await show(24, "new-filter");
      await resize(700, 800);
      assert.equal(await top(), 0);
    }
  }
  for (const width of [1180, 390, 1024]) {
    const mobile = width !== 1180;
    await page.evaluate(mobile => {
      window.dlsitePlayer.isMobile = mobile;
      document.documentElement.classList.toggle("mobile-app", mobile);
    }, mobile);
    await page.setViewportSize({ width, height: 840 });
    for (const mode of ["online", "comic", "local"]) {
      await page.evaluate(mode => window.show(mode), mode);
      const title = page.locator(".fs-work-card-copy > strong, .voice-comic-card-title, .work-card-title-row > strong").first();
      await title.waitFor();
      const metrics = await title.evaluate(el => {
        const style = getComputedStyle(el);
        return [style.webkitLineClamp, style.whiteSpace, Math.round(el.clientHeight / parseFloat(style.lineHeight)), el.scrollHeight > el.clientHeight];
      });
      assert.deepEqual(metrics, ["2", "normal", 2, true], mode + " " + width + "px");
      // A filter row can scroll independently on phones. Both fades must
      // belong to the catalog and leave the first and last cards clear.
      const edges = await list.evaluate(el => {
        const frame = el.closest(".catalog-page");
        const style = getComputedStyle(el);
        return ["::before", "::after"].map((pseudo, index) => {
          const edge = getComputedStyle(frame, pseudo);
          const padding = parseFloat(index ? style.paddingBottom : style.paddingTop);
          return edge.pointerEvents === "none" && edge.content !== "none"
            && parseFloat(edge.height) > 0 && parseFloat(edge.height) <= padding;
        });
      });
      assert.deepEqual(edges, [true, true], mode + " " + width + "px");
    }
  }
  // A tablet can have less room for the input than a phone once the
  // filter buttons move into the search row.
  for (const mode of ["comic", "online", "local"]) {
    await page.evaluate(mode => window.show(mode, 12), mode);
    await page.locator(mode === "comic" ? ".voice-comic-library" :
      mode === "online" ? ".fs-library-results" : ".local-library-body").waitFor();
    const field = page.locator(".catalog-page .library-header-search input");
    await field.waitFor();
    const full = await field.getAttribute("placeholder");
    for (const width of [744, 320, 1024]) {
      await resize(width, 840);
      const hint = await field.evaluate(el => {
        const style = getComputedStyle(el);
        const ctx = document.createElement("canvas").getContext("2d");
        ctx.font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
        return { text: el.placeholder, width: ctx.measureText(el.placeholder).width, room: el.clientWidth };
      });
      assert.ok(hint.text && hint.width <= hint.room, mode + " search hint clipped at " + width);
      if (width === 1024) assert.equal(hint.text, full, "restore the full hint when space returns");
    }
  }
  await page.evaluate(() => {
    window.dlsitePlayer.isMobile = false;
    window.dlsitePlayer.platform = "win32";
    document.documentElement.classList.remove("mobile-app");
  });
  // At 150% a maximized 4K window has room for seven covers. Keep the
  // same track width even for a single search result.
  for (const mode of ["online", "comic", "local"]) {
    for (const size of [40, 1]) {
      await page.evaluate(([mode, size]) => window.show(mode, size), [mode, size]);
      const grid = list.locator(".fs-work-grid, .voice-comic-grid, .work-grid");
      await grid.waitFor();
      await resize(2560, 1356);
      const metrics = await grid.evaluate(el => {
        const style = getComputedStyle(el);
        const cover = el.querySelector(".fs-cover-frame, .voice-comic-cover, .cover").getBoundingClientRect();
        const title = el.querySelector(".fs-work-card-copy strong, .voice-comic-card-title, .work-card-title-row strong");
        return { columns: style.gridTemplateColumns.split(" ").length, gap: parseFloat(style.columnGap),
          width: cover.width, height: cover.height, title: parseFloat(getComputedStyle(title).fontSize),
          overflow: el.scrollWidth > el.clientWidth };
      });
      assert.equal(metrics.columns, 7, mode);
      assert.ok(metrics.width >= 290 && metrics.width < 310 && Math.abs(metrics.height - .75 * metrics.width) < 1, mode);
      assert.ok(metrics.gap >= 22 && metrics.title >= 17 && !metrics.overflow, mode);
    }
  }
  for (const count of [24, 25]) {
    await resize(1920, 700);
    await page.evaluate(count => window.show("comic", count), count);
    const selected = list.locator('.voice-comic-card[data-work-id="22"]');
    await selected.click();
    await resize(920, 700);
    await page.locator("#back").click();
    assert.ok(await visibleInList(selected), count + " comics returned offscreen");
    assert.ok(await selected.evaluate(node => node === document.activeElement));
  }
  await resize(1860, 1100);
  for (const [platform, mode] of [["darwin", "online"], ["darwin", "comic"], ["win32", "online"], ["win32", "comic"]]) {
    await page.evaluate(value => { window.dlsitePlayer.platform = value; }, platform);
    await page.evaluate(mode => window.show(mode), mode);
    const cards = list.locator("article");
    const card = index => list.locator('[data-work-id="' + index + '"]');
    await card(1).waitFor();
    assert.ok(await cards.count() < 200);
    if (mode === "online") assert.equal(await cards.first().getAttribute("aria-setsize"), "2401");
    // A jump beyond the rendered buffer should never paint an empty viewport.
    const populated = await list.evaluate(async el => {
      for (const fraction of [.5, 1, 0]) {
        el.scrollTop = fraction * (el.scrollHeight - el.clientHeight);
        await new Promise(requestAnimationFrame);
        const view = el.getBoundingClientRect();
        if (![...el.querySelectorAll("article")].some(card => {
          const rect = card.getBoundingClientRect();
          return rect.top < view.bottom && rect.bottom > view.top;
        })) return false;
      }
      return true;
    });
    assert.ok(populated, platform + " " + mode + " blank after jump");
    // Keep a stationary mouse over moving rows. Track identity as well as
    // screen coordinates: advancing exactly one pitch looks like a still frame.
    const point = await cards.first().boundingBox();
    await page.mouse.move(point.x + 50, point.y + 60);
    const motion = await list.evaluate(async (el, { x, y }) => {
      const extent = el.querySelector(".catalog-extent");
      const grid = extent.firstElementChild;
      const pitch = Number(extent.dataset.rowPitch);
      const columns = Number(extent.dataset.columns);
      const positions = new Map();
      const ids = [];
      let drift = 0;
      const gridTop = grid.getBoundingClientRect().top;
      for (let i = 1; i <= 20; i++) {
        el.scrollTop = Math.round(i * pitch);
        await new Promise(requestAnimationFrame);
        const hit = document.elementFromPoint(x + 50, y + 60)?.closest("[data-work-id]");
        ids.push(Number(hit?.dataset.workId));
        drift = Math.max(drift, Math.abs(grid.getBoundingClientRect().top + el.scrollTop - gridTop));
        for (const item of grid.querySelectorAll("[data-work-id]")) {
          const rect = item.getBoundingClientRect();
          const top = rect.top + el.scrollTop;
          if (positions.has(item)) drift = Math.max(drift, Math.abs(positions.get(item) - top));
          positions.set(item, top);
        }
      }
      return { drift, ids, columns, hovering: el.hasAttribute("data-catalog-scrolling"),
        transforms: [...grid.querySelectorAll(".fs-work-cover:hover, .voice-comic-card:hover, .fs-work-card:hover img")]
          .map(node => getComputedStyle(node).transform) };
    }, point);
    assert.ok(motion.drift < .1, "the visible rows shifted when the grid recycled its neighbours");
    assert.deepEqual(motion.ids, Array.from({ length: 20 }, (_, i) => 1 + (i + 1) * motion.columns));
    assert.ok(motion.hovering && motion.transforms.every(value => value === "none"));
    await page.waitForFunction(() => !document.querySelector("[data-catalog-scrolling]"));
    if (mode === "online") {
      await page.waitForFunction(() => {
        const play = document.querySelector(".fs-work-card:hover .fs-quick-play");
        return play && getComputedStyle(play).opacity === "1";
      });
    }
    await page.mouse.move(10, 10);
    if (mode === "online") {
      const expandedHeight = await list.evaluate(el => el.scrollHeight);
      const changes = await list.evaluate(async el => {
        const widths = new Set();
        const observer = new ResizeObserver(() => widths.add(el.clientWidth));
        observer.observe(el);
        await new Promise(requestAnimationFrame);
        document.querySelector(".sidebar-toggle").click();
        await new Promise(resolve => setTimeout(resolve, 360));
        observer.disconnect();
        return widths.size;
      });
      assert.equal(changes, 2, "sidebar must not resize the catalog on each animation frame");
      // Hold the crossfade open so the wheel cannot arrive after the animation.
      const hold = platform === "win32"
        ? await page.addStyleTag({ content: "::view-transition-group(root) { animation-play-state: paused; }" })
        : null;
      await page.locator(".sidebar-toggle").click();
      await page.waitForSelector(".app-shell:not(.sidebar-collapsed)");
      // The sidebar class changes before the virtual grid commits its new
      // row height. Compute the halfway offset from the expanded grid.
      await page.waitForFunction(h => document.querySelector(".fs-library-results")?.scrollHeight === h,
        expandedHeight, { timeout: 3000 });
      if (hold) {
        const beforeWheel = await list.evaluate(el => el.scrollTop);
        await page.mouse.click(point.x + 50, point.y + 60);
        assert.equal(await page.locator("#back").count(), 0, "the snapshot must not open a covered work");
        const ignored = await list.evaluate((el, { x, y }) => {
          const send = (target, extra) => target.dispatchEvent(new WheelEvent("wheel", {
            bubbles: true, clientX: x + 50, clientY: y + 60, deltaY: 60, ...extra,
          }));
          // Input over the sidebar, zoom, horizontal gestures and native list
          // events must never be replayed onto the grid.
          for (const options of [{ clientX: 10 }, { ctrlKey: true }, { deltaX: 100 }]) {
            send(document.documentElement, options);
          }
          send(el, {});
          return el.scrollTop;
        }, point);
        assert.equal(ignored, beforeWheel);
        await page.mouse.wheel(0, 240);
        await page.waitForFunction(y => document.querySelector(".fs-library-results")?.scrollTop > y,
          beforeWheel, { timeout: 3000 });
        assert.equal(await list.evaluate(el => el.scrollTop), beforeWheel + 240, "apply the wheel delta only once");
        assert.ok(await page.evaluate(() => document.documentElement.matches(":active-view-transition")));
        await hold.evaluate(node => node.remove());
        await page.waitForFunction(() => !document.documentElement.matches(":active-view-transition"));
        assert.ok(await list.evaluate((el, { x, y }) => {
          const top = el.scrollTop;
          document.documentElement.dispatchEvent(new WheelEvent("wheel", {
            bubbles: true, clientX: x + 50, clientY: y + 60, deltaY: 120,
          }));
          return el.scrollTop === top;
        }, point), "the wheel fallback must end with the sidebar transition");
      }
    }
    await scroll(.5);
    await card(1000).waitFor();
    const top = await list.evaluate(el => el.scrollTop);
    const height = await list.evaluate(el => el.scrollHeight);
    await page.evaluate(() => window.grow());
    await page.waitForFunction(h => document.querySelector(".catalog-extent").offsetHeight > h, height);
    assert.equal(await list.evaluate(el => el.scrollTop), top);
    await checkPlayerReturn();
    const selected = await list.evaluate(el => {
      const r = el.getBoundingClientRect();
      const button = [...el.querySelectorAll("[data-work-id]")].find(b => b.getBoundingClientRect().top > r.top + 30);
      button.click();
      return button.dataset.workId;
    });
    await page.locator("#back").click();
    await card(selected).waitFor();
    assert.equal(await page.evaluate(() => document.activeElement.dataset.workId), selected);
    assert.ok(Math.abs(await list.evaluate(el => el.scrollTop) - top) <= 1);
    for (const [width, columns] of [[1919, 6], [1920, 7], [2560, 7]]) {
      await resize(width, 1356);
      assert.equal(await list.locator(".catalog-extent").getAttribute("data-columns"), String(columns));
    }
    await card(selected).waitFor();
    await resize(1130, 790);
    await card(selected).waitFor();
    await scroll(1);
    await card(2401).waitFor();
    assert.ok(await cards.count() < 200);
    await scroll(0);
    await card(1).waitFor();
    await resize(1860, 1100);
  }
  await resize(1180, 760);
  await page.evaluate(() => { window.dlsitePlayer.platform = "darwin"; window.show("local", 14); });
  const first = list.locator(".work-card").first();
  const cover = first.locator("img[data-artwork=ready]");
  await cover.waitFor();
  const initial = await cover.elementHandle();
  await scroll(1);
  await page.waitForTimeout(550);
  assert.ok(await initial.evaluate(node => node.isConnected && node.dataset.artwork === "ready"));
  await scroll(0);
  assert.ok(await cover.evaluate((node, before) => node === before, initial));
  await initial.dispose();
  await resize(1860, 1100);
  await page.evaluate(() => window.show("local"));
  await first.locator("img[data-artwork=ready]").waitFor();
  for (let n = 80; n <= 200; n += 40) {
    await scroll(1);
    await list.locator(".work-card").nth(n - 1).waitFor();
  }
  await first.locator("img").waitFor({state:"detached"});
  // Each departing row has its own 300 ms grace period for a quick reversal.
  // The first row can disappear while later rows are still in that period.
  await page.waitForFunction(() => {
    const grid = document.querySelector(".local-library-body .work-grid");
    return grid?.querySelector("img[data-artwork=ready]") && grid.querySelectorAll("img").length < 150;
  }, undefined, {timeout: 2500});
  await checkPlayerReturn();
  await list.locator(".work-card").nth(199).waitFor();
  await resize(1920, 960);
  const focused = list.locator(".work-card-main").nth(145);
  await focused.evaluate(button => {
    button.scrollIntoView({ block: "center" });
    button.focus({ preventScroll: true });
    // scrollIntoView's scroll event can arrive after the breakpoint changes
    // but before ResizeObserver runs. Exercise that order on fast machines too.
    const box = button.closest(".local-library-body");
    window.addEventListener("resize", () => box.dispatchEvent(new Event("scroll")), { once: true });
  });
  const offset = () => focused.evaluate(button => button.getBoundingClientRect().top -
    button.closest(".local-library-body").getBoundingClientRect().top);
  const before = await offset();
  await resize(1919, 960);
  assert.ok(Math.abs(await offset() - before) <= 1, "a focused work moved on seven → six columns");
  await focused.click();
  await resize(1920, 960);
  await page.locator("#back").click();
  assert.ok(Math.abs(await offset() - before) <= 1, "a selected work moved behind details");
  assert.ok(await focused.evaluate(button => button === document.activeElement));
  await list.evaluate(box => window.addEventListener("resize", () => { box.scrollTop = 0; }, { once: true }));
  await resize(1919, 960);
  assert.equal(await list.evaluate(box => box.scrollTop), 0, "reflow overrode a newer user scroll");
  await scroll(0);
  await first.locator("img[data-artwork=ready]").waitFor();

  // At these widths a 10px reduction can move a whole column to the next row.
  // Mount a short list so only the visible player needs a vertical scrollbar.
  for (const [mode, size, width, height] of [
    ["local", 10, 1216, 680], ["online", 8, 1180, 768], ["comic", 10, 1295, 711],
  ]) {
    await page.evaluate(([mode, size]) => window.show(mode, size), [mode, size]);
    await resize(width, height);
    const layout = () => list.evaluate(el => {
      const grid = el.querySelector(".fs-work-grid, .voice-comic-grid, .work-grid");
      const sidebar = document.querySelector(".sidebar-scroll");
      const boxes = [grid, grid.firstElementChild, sidebar.querySelector(".nav-item")].map(item => {
        const { x, y, width, height } = item.getBoundingClientRect();
        return { x, y, width, height };
      });
      return { boxes, scroll: el.scrollHeight > el.clientHeight, side: sidebar.scrollHeight > sidebar.clientHeight,
        horizontal: el.scrollWidth > el.clientWidth || sidebar.scrollWidth > sidebar.clientWidth };
    });
    const idle = await layout();
    assert.equal(idle.scroll || idle.horizontal, false, mode);
    await page.locator(".player-bar").evaluate(bar => { bar.hidden = false; });
    const playing = await layout();
    assert.deepEqual(playing.boxes, idle.boxes, mode);
    assert.ok(playing.scroll && !playing.horizontal, mode);
    await page.locator(".player-bar").evaluate(bar => { bar.hidden = true; });
    assert.deepEqual(await layout(), idle, mode);
    if (mode === "online") {
      // Playlists now live in their own directory. Exercise the four fixed
      // navigation rows at a height where the player makes them scroll.
      await resize(width, 320);
      const short = await layout();
      await page.locator(".player-bar").evaluate(bar => { bar.hidden = false; });
      const docked = await layout();
      assert.ok(!short.side && docked.side && !docked.horizontal);
      assert.deepEqual(docked.boxes, short.boxes);
      await page.locator(".player-bar").evaluate(bar => { bar.hidden = true; });
      assert.deepEqual(await layout(), short);
    }
  }

  // The short video list only needs a scrollbar once the playback bar opens.
  await resize(1180, 729);
  await page.evaluate(() => window.showDetail());
  const detail = page.locator(".detail-stack");
  const geometry = () => detail.evaluate(el => {
    const boxes = [".work-detail-toolbar-actions", ".work-detail-cover-frame", ".work-detail-hero-copy",
      ".work-detail-actions", ".work-detail-tabs", ".work-detail-video-sidebar"].map(selector => {
      const { x, y, width, height } = el.querySelector(selector).getBoundingClientRect();
      return { x, y, width, height };
    });
    return { boxes, overflow: el.scrollHeight > el.clientHeight, horizontal: el.scrollWidth > el.clientWidth };
  });
  const idle = await geometry();
  assert.equal(idle.overflow, false);
  assert.equal(idle.horizontal, false);
  const content = idle.boxes.at(-1);
  const edge = await detail.boundingBox();
  const left = content.x - edge.x;
  const right = edge.x + edge.width - (content.x + content.width);
  assert.ok(Math.abs(left - right) < 1, "The scrollbar should fit inside the original page inset");
  await detail.locator(".work-detail-video-row").first().click();
  const stop = page.getByRole("button", { name: "停止播放" });
  await stop.waitFor();
  assert.deepEqual(await geometry(), { ...idle, overflow: true });
  // A second tap in the first frame must not flash the full-size cover.
  await detail.locator(".gallery-reel img[data-ready]").first().waitFor();
  assert.ok(await detail.evaluate(el => {
    const reel = el.querySelector(".gallery-reel");
    reel.click();
    reel.click();
    return !el.querySelector("[data-zooming], [aria-modal=true]");
  }));
  // Zoom locks scrolling and removes the gutter until the cover closes.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await detail.getByRole("button", { name: "全屏查看图片" }).click();
  const viewer = detail.getByRole("dialog", { name: "全屏查看图片" });
  await viewer.waitFor();
  assert.equal(await page.locator(".player-bar").evaluate(el => getComputedStyle(el).visibility), "hidden");
  assert.deepEqual((await geometry()).boxes, idle.boxes);
  await viewer.click();
  await viewer.waitFor({ state: "detached" });
  assert.equal(await page.locator(".player-bar").evaluate(el => getComputedStyle(el).visibility), "visible");
  assert.deepEqual(await geometry(), { ...idle, overflow: true });
  await stop.click();
  assert.deepEqual(await geometry(), idle);
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
