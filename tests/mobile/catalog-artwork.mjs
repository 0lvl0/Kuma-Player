// node tests/mobile/catalog-artwork.mjs with Playwright Chromium.
// Real layout is essential: jsdom cannot measure grid pitch or scroll clipping.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const root = fileURLToPath(new URL("../../", import.meta.url));
const picture = await readFile(root + "src/renderer/assets/kuma-dusk.jpg");
const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  outdir: "memory", loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: root, loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { useCallback, useRef, useState } from "react";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { AsmrPlaylistsView } from "./src/renderer/components/AsmrPlaylistsView";
    import { AsmrPlaylistEditor } from "./src/renderer/components/AsmrPlaylistEditor";
    import { KikoeruLibraryView } from "./src/renderer/components/KikoeruLibraryView";
    import { VoiceComicLibraryView } from "./src/renderer/components/VoiceComicLibraryView";
    import { MobilePage } from "./src/renderer/mobile/MobilePages";
    import { ArtworkReel } from "./src/renderer/components/ArtworkReel";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/theme.css";
    import "./src/renderer/scrollbars.css";
    import "./src/renderer/tauri/mobile.css";
    window.dlsitePlayer = { isTauri: true, isMobile: true };
    const feed = { resetKey: "directory", hasMore: false, loading: false, error: null };
    const works = Array.from({ length: 10001 }, (_, index) => {
      const image = "http://127.0.0.1:45128/kuma/" + "a".repeat(32) + "/image" + index.toString(16).padStart(96, "0") + "/file.bin";
      const title = "作品 " + (index + 1) + (index % 5 === 3 ? " · 测试多行换行标题" : "");
      return { id: "kikoeru:root-1:" + (index + 1), title, creator: "声音档案", circle: "测试社团", audioCount: 2, videoCount: 0, tags: [],
        sourceType: "kikoeru", coverPath: image, coverUrl: image, mediaFiles: [], versions: [], durationMs: 10000 };
    });
    const asmr = { id: 1, path: "https://api.asmr-200.com", status: "available" };
    const examples = works.slice(0, 40).map((work, i) => ({...work, hasSubtitles:true, rjCode: "RJ01000000",
      title: i % 2 ? work.title : "【简体中文版】星空列车与海边的黄昏，夏夜里陪你听远方的晚风与海浪",
      metadataJson: { voiceActors: ["风铃", "晚霞"], durationMs: 8300000 } }));
    window.summaries = 0;
    function Fixture() {
      const [count, setCount] = useState(80);
      const [comic, setComic] = useState(false);
      const [detail, setDetail] = useState(null);
      const [key, setKey] = useState(0);
      const [revision, setRevision] = useState(0);
      const summarizeWork = useCallback(work => {
        window.summaries++;
        return { ...work, progress: revision / 100 };
      }, [revision]);
      window.refreshHistory = () => { window.summaries = 0; setRevision(v => v + 1); };
      const position = useRef(null);
      Object.assign(window, { setCount, setComic, setDetail,
        closeDetail: () => { position.current = null; setDetail(null); },
        remount: () => { setKey(key + 1); setDetail(null); } });
      return <main className="app-shell" data-tauri-shell><section className="workspace">
        <div className="mobile-pages-stack">
          <MobilePage name="catalog" covered={!!detail}>
            {comic ? <VoiceComicLibraryView works={works} /> : <KikoeruLibraryView key={key}
              root={{ id: 1, path: "https://catalog.invalid", status: "available" }} connectionStatus="online"
              searchQuery="" onSearchQueryChange={() => {}} onOpenDetails={setDetail} returnPosition={position}
              works={works.slice(0, count)} scrollFeed={feed} summarizeWork={summarizeWork} />}
          </MobilePage>
          {detail && <MobilePage name="detail" covered={false}>
            <div className="work-detail-cover-frame"><ArtworkReel images={[{url:detail.coverPath, cover:true}]}
              index={0} detailTitle={detail.title} offset={0} move={() => {}} /></div>
          </MobilePage>}
        </div>
      </section></main>;
    }
    const view = createRoot(document.querySelector("#root"));
    view.render(<Fixture />);
    window.tabletCatalog = status => view.render(
      <main className="app-shell" data-tauri-shell><section className="workspace">
        <AsmrPlaylistEditor root={asmr} username={null} onLogin={() => {}}>
          <KikoeruLibraryView root={asmr} connectionStatus="online" status={status}
            searchQuery="" onSearchQueryChange={() => {}} onOpenDetails={() => {}} onContinuePlay={() => {}}
            works={status === "loading" ? [] : examples} scrollFeed={feed} />
        </AsmrPlaylistEditor>
      </section></main>
    );
    window.openPlaylists = () => {
      const username = "listener".repeat(12);
      const playlists = Array.from({ length: 12 }, (_, i) => ({
        id: String(i), name: i ? "晚风" : "很长的播放列表名称".repeat(12), workCount: i + 1, owned: true
      }));
      window.dlsitePlayer.invoke = async () => ({username, playlists, syncedAt: new Date().toISOString()});
      view.render(<QueryClientProvider client={new QueryClient()}>
        <main className="app-shell" data-tauri-shell><section className="workspace">
          <div className="mobile-pages-stack">
            <AsmrPlaylistsView username={username} root={{id: 1, path: "https://api.asmr-200.com", status:"available"}}
              libraryProps={{}} />
          </div>
        </section></main>
      </QueryClientProvider>);
    };
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let release;
  const original = new Promise(resolve => { release = resolve; });
  await page.route("http://127.0.0.1:45128/**", async route => {
    if (route.request().url().endsWith("file.bin")) await original;
    await route.fulfill({ status: 200, contentType: "image/jpeg", body: picture });
  });
  await page.setContent('<html class="mobile-app"><head><title>目录压力测试</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
  const metrics = () => {
    const scroller = document.querySelector(".fs-library-results, .voice-comic-library");
    const viewport = scroller.getBoundingClientRect();
    const cards = Array.from(scroller.querySelectorAll("article"));
    const visible = cards.filter(card => {
      const bounds = card.getBoundingClientRect();
      return bounds.bottom > viewport.top + 2 && bounds.top < viewport.bottom - 2;
    });
    return {
      mounted: cards.length,
      top: scroller.scrollTop,
      height: scroller.scrollHeight,
      first: Number(visible[0]?.ariaPosInSet),
      last: Number(visible.at(-1)?.ariaPosInSet),
      pending: scroller.querySelectorAll('img[data-artwork="loading"], img[data-ready="false"]').length,
    };
  };
  const scroll = async fraction => page.evaluate(value => {
    const list = document.querySelector(".fs-library-results, .voice-comic-library");
    list.scrollTop = (list.scrollHeight - list.clientHeight) * value;
  }, fraction);
  const settle = async () => {
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())))));
    const result = await page.evaluate(metrics);
    assert.ok(result.first >= 1 && result.last >= result.first, "blank rows or missing accessible positions");
    assert.ok(result.pending <= 4 && result.mounted <= 120, JSON.stringify(result));
    return result;
  };
  await page.locator(".fs-work-card-button").first().waitFor();
  const checkDarkHeader = async () => {
    const [title, wash, safeArea, tabs] = await page.evaluate(() => {
      const heading = getComputedStyle(document.querySelector(".library-header-heading"));
      const nav = document.createElement("nav");
      nav.className = "mobile-tabs";
      document.body.append(nav);
      const background = getComputedStyle(nav).backgroundColor;
      nav.remove();
      return [heading.backgroundColor, heading.backgroundImage, getComputedStyle(document.querySelector("#root")).backgroundColor, background];
    });
    assert.equal(wash, "none", "header gradient breaks the top safe area");
    assert.equal(title, safeArea);
    assert.equal(title, tabs);
  };
  await checkDarkHeader();
  // A desktop ::-webkit-scrollbar can take up space only while the page is
  // inert in WKWebView. Chromium keeps overlay scrollbars, so check the rule
  // as well as the actual row geometry before any scroll can correct it.
  const catalogLayout = () => page.locator(".fs-library-results").evaluate(list => {
    const grid = list.querySelector(".fs-work-grid");
    return {
      scrollbar: getComputedStyle(list, "::-webkit-scrollbar").width,
      columns: getComputedStyle(grid).gridTemplateColumns,
      row: getComputedStyle(grid).gridAutoRows,
      height: list.scrollHeight,
    };
  });
  await settle();
  const originalLayout = await catalogLayout();
  assert.equal(originalLayout.scrollbar, "auto", "mobile catalog inherited the desktop scrollbar");
  await page.locator(".fs-work-card-button").first().tap();
  await page.locator(".gallery-reel").waitFor();
  assert.deepEqual(await catalogLayout(), originalLayout, "covered catalog changed size");
  await page.evaluate(() => window.setDetail(null));
  await page.locator(".gallery-reel").waitFor({ state: "detached" });
  await settle();
  assert.deepEqual(await catalogLayout(), originalLayout, "returning from detail resized the catalog");
  // Repeated deep jumps and 40-work appends reproduce the iOS feed. Check
  // layout *during* replacement too: WebKit may clamp the native scroll offset
  // between unmounting one grid section and inserting the next.
  for (const count of [120, 160, 200, 1160, 1200]) {
    await scroll(1);
    const initial = await page.evaluate(metrics);
    await page.evaluate(value => window.setCount(value), count);
    await page.locator(`[aria-setsize="${count}"]`).first().waitFor();
    assert.equal((await settle()).top, initial.top, "appending moved the current row");
    await scroll(1);
    const end = await settle();
    assert.equal(end.last, count, "jumping to the bottom missed the last row");
    const dimensions = await page.evaluate(() => {
      const grid = document.querySelector(".fs-work-grid");
      const list = document.querySelector(".fs-library-results");
      grid.style.display = "none";
      const height = list.scrollHeight, top = list.scrollTop;
      grid.style.removeProperty("display");
      return { top, height };
    });
    assert.deepEqual(dimensions, { top: end.top, height: end.height }, "temporary grid removal collapsed the feed");
  }
  await scroll(0);
  await settle();
  await scroll(1);
  const initial = await settle();
  assert.equal(initial.last, 1200);
  await page.evaluate(() => window.setCount(10001));
  await page.locator('[aria-setsize="10001"]').first().waitFor();
  assert.equal((await settle()).top, initial.top, "appending moved the current row");
  await scroll(.65);
  const middle = await settle();
  assert.ok(middle.first > 6400 && middle.first < 6600);
  await page.evaluate(() => window.refreshHistory());
  await page.waitForFunction(() => window.summaries > 0);
  assert.equal((await settle()).first, middle.first);
  const summaries = await page.evaluate(() => window.summaries);
  assert.ok(summaries <= 120, "A progress update visited the entire catalog: " + summaries);
  assert.equal(await page.locator(".work-cover-facts").count(), 0, "mounted hidden phone badges");
  await page.setViewportSize({ width: 844, height: 390 });
  const rotated = await settle();
  assert.ok(Math.abs(middle.first - rotated.first) <= 5, "lost position on rotation");
  for (const [width, height, columns] of [[1366,1024,4], [1024,1366,3], [683,1024,2]]) {
    const prior = await settle();
    await page.setViewportSize({width, height});
    const current = await settle();
    assert.ok(Math.abs(current.first - prior.first) <= 4, "lost work resizing tablet");
    assert.equal(await page.locator(".fs-work-grid").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length), columns);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await settle();
  // Row 1399 starts on a different column when 2 columns become 3. A
  // covered grid must not round the original anchor down on each rotation.
  await page.locator(".fs-library-results").evaluate(list => {
    const style = getComputedStyle(list.querySelector(".fs-work-grid"));
    list.scrollTop = 1399 * (parseFloat(style.gridAutoRows) + parseFloat(style.rowGap)) + 170;
  });
  const deep = await settle();
  const target = page.locator('[aria-posinset="2805"] .fs-work-card-button');
  const prior = await target.boundingBox();
  await target.tap();
  await page.locator(".gallery-reel").waitFor();
  for (const [width, height] of [[844,390], [390,844]]) {
    await page.setViewportSize({width, height});
    await settle();
  }
  await page.evaluate(() => window.closeDetail());
  await page.locator(".gallery-reel").waitFor({ state: "detached" });
  assert.ok(Math.abs((await settle()).top - deep.top) < 1, "round trip rotation shifted a row");
  assert.ok(Math.abs((await target.boundingBox()).y - prior.y) < 1, "selected work moved after rotation");
  await scroll(1);
  const end = await settle();
  assert.equal(end.last, 10001);
  const cover = page.locator('[aria-posinset="10001"] img[data-artwork=ready]');
  await cover.waitFor();
  await cover.locator("xpath=ancestor::button").click();
  await page.locator(".gallery-reel .artwork-preview:not([hidden])").waitFor();
  release();
  await page.locator(".gallery-reel img[data-ready]").waitFor();
  await page.locator(".gallery-reel .artwork-preview").waitFor({ state: "detached", timeout: 1000 });
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("kuma:audio-session", { detail: "memory-warning" })));
  await page.waitForFunction(() => !document.querySelector(".fs-work-card img[src]"));
  assert.ok(await page.locator(".gallery-reel img[data-ready]").isVisible(), "pressure removed the visible artwork");
  await page.evaluate(() => window.setDetail(null));
  await cover.waitFor();
  assert.equal((await settle()).top, end.top, "detail return moved the feed");
  await page.locator('[aria-posinset="10001"] .fs-work-card-button').click();
  await page.locator(".gallery-reel img[data-ready]").waitFor();
  await page.evaluate(() => window.remount());
  assert.equal((await settle()).top, end.top, "recreating the feed lost a deep return position");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.workId), "kikoeru:root-1:10001");
  await scroll(.5);
  await settle();
  await page.evaluate(() => window.setCount(40));
  await page.locator('[aria-setsize="40"]').first().waitFor();
  await scroll(0);
  const firstPage = await settle();
  assert.equal(firstPage.first, 1);
  assert.ok(firstPage.mounted < 40, "mounted a full server page on a phone");
  await scroll(1);
  assert.equal((await settle()).last, 40);
  await page.evaluate(() => window.setComic(true));
  await page.locator(".voice-comic-work").first().waitFor();
  await page.setViewportSize({ width: 820, height: 1180 });
  const tablet = await settle();
  await checkDarkHeader();
  assert.equal(await page.locator(".voice-comic-grid").evaluate(el => getComputedStyle(el).gridTemplateColumns.split(" ").length), 3);
  await scroll(1);
  const comic = await settle();
  assert.equal(comic.last, 10001);
  assert.equal(comic.height, tablet.height);
  // Exercise the ASMR.one playlist action, long edition prefixes and placeholders.
  for (const [width, height, columns] of [[1366,1024,4], [1194,834,4], [1024,1366,3], [768,1024,3],
    [683,1024,2], [519,852,2], [393,852,2], [375,812,2], [320,640,2]]) {
    await page.setViewportSize({width, height});
    await page.evaluate(() => window.tabletCatalog("loading"));
    const placeholder = page.locator(".fs-work-skeleton").first();
    await placeholder.waitFor();
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const loading = await placeholder.boundingBox();
    const loadingCover = await placeholder.locator(".fs-skeleton-cover").boundingBox();
    assert.equal(await page.locator(".fs-work-skeleton").count() % columns, 0);
    await page.evaluate(() => window.tabletCatalog("ready"));
    const card = page.locator(".fs-work-card").first();
    await card.waitFor();
    const box = await card.boundingBox();
    const coverBox = await card.locator(".fs-cover-frame").boundingBox();
    assert.ok(Math.abs(loading.height - box.height) < 1 && Math.abs(loading.width - box.width) < 1,
      "loading changed card dimensions at " + width);
    assert.ok(Math.abs(loadingCover.height - coverBox.height) < 1 && Math.abs(loadingCover.y - coverBox.y) < 1,
      "cover moved while loading at " + width);
    if (width < 520) continue;
    const title = await card.locator("strong").boundingBox();
    const action = await card.locator(".asmr-card-add").boundingBox();
    assert.ok(title.width >= box.width - 3 && title.height >= 44, "title needs two full lines");
    assert.ok(action.width >= 44 && action.y >= title.y + title.height - 4, "playlist covers title");
    assert.equal(await card.locator(".work-code-badge,.work-voice-badge").count(), 0);
    assert.ok(await card.locator(".work-duration-badge").isVisible());
    assert.ok(await card.locator(".fs-caption-badge").isVisible());
  }
  // The desktop metadata flex basis must never become a 30em tall account row.
  await page.evaluate(() => window.openPlaylists());
  await page.locator(".asmr-playlist-card").first().waitFor();
  for (const [width, height] of [[393, 852], [320, 640], [852, 393], [820, 1180]]) {
    await page.setViewportSize({width, height});
    const header = page.locator(".library-header-heading");
    const bounds = await header.boundingBox();
    assert.ok(bounds.height < 100, "oversized playlist header at " + width);
    assert.ok(await header.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    const item = await page.locator(".asmr-playlist-card").first().boundingBox();
    assert.ok(item.y + item.height < height, "first playlist not visible at " + width);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ middle, summaries, rotated, end, tablet, comic }));
} finally { await browser.close(); }
