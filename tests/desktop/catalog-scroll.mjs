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
    import { CatalogSnapshot } from "./src/renderer/hooks/useCatalogSnapshot";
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
    const feed = { resetKey: "test", hasMore: false, loading: false, error: null };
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
    const collections = Array.from({length: 5}, (_, id) => ({ id, name: "列表 " + id, workIds: ["1"] }));
    function Fixture({mode, size}) {
      const position = useRef(null);
      const snapshot = useRef(null);
      const [detail, open] = useState(null);
      window.enterPlayer = () => { snapshot.current?.(); open("player"); };
      const [count, grow] = useState(2000);
      window.grow = () => grow(works.length);
      const items = size ? works.slice(1, size + 1).map(work => ({ ...work, metadataJson: {} })) : works.slice(0, count);
      const props = {returnPosition:position, searchQuery:"", onSearchQueryChange:()=>{}};
      return <AppShell activeView="recent" onNavigate={()=>{}} showLocalLibrary showVoiceComics collections={mode === "online" && size ? [...collections, { id: 9, name: "测试列表", workIds: [] }] : collections}
        player={<footer className="player-bar" hidden={!!size}/>}>
        <CatalogSnapshot.Provider value={snapshot}>
        {detail ? <button id="back" onClick={() => open(null)}>返回</button>
          : mode === "comic" ? <VoiceComicLibraryView works={items} onOpenDetail={open} returnPosition={position}
              paging={{filters:{query:"",edition:"all",tag:null,sort:"catalog"},official:new Map(),scrollFeed:feed}} />
          : mode === "local" ? <LibraryGrid {...props} works={size ? items : works} onSelectWork={open} mode="recent"/>
          : <KikoeruLibraryView {...props} works={items} totalCount={size ?? works.length} scrollFeed={feed}
              root={{id:1,path:"https://catalog.invalid",status:"available"}} onContinuePlay={()=>{}} onOpenDetails={open}/>}
        </CatalogSnapshot.Provider>
      </AppShell>;
    }
    window.show = (mode, size) => root.render(<Fixture key={mode + size} mode={mode} size={size}/>);
  ` },
});

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  ignoreDefaultArgs: ["--hide-scrollbars"],
});
try {
  const page = await browser.newPage({ viewport: {width: 1860, height: 1100} });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent('<!doctype html><div id="root"></div>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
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
  await resize(1860, 1100);
  for (const [platform, mode] of [["darwin", "online"], ["darwin", "comic"], ["win32", "online"], ["win32", "comic"]]) {
    await page.evaluate(value => { window.dlsitePlayer.platform = value; }, platform);
    await page.evaluate(mode => window.show(mode), mode);
    const cards = list.locator("article");
    const card = index => list.locator('[data-work-id="' + index + '"]');
    await card(1).waitFor();
    assert.ok(await cards.count() < 200);
    if (mode === "online") assert.equal(await cards.first().getAttribute("aria-setsize"), "2401");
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
      await page.locator(".sidebar-toggle").click();
      await page.waitForSelector(".app-shell:not(.sidebar-collapsed)");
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
    if (mode === "online") assert.ok(!idle.side && playing.side);
    await page.locator(".player-bar").evaluate(bar => { bar.hidden = true; });
    assert.deepEqual(await layout(), idle, mode);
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
