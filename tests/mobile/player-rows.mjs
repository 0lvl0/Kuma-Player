// node tests/mobile/player-rows.mjs with Playwright Chromium installed.
// Native scrolling, resize measurements and pointer capture require a browser.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { MobileQueueSheet } from "./src/renderer/mobile/MobileTransport";
    import { MobileLyrics } from "./src/renderer/mobile/MobileLyrics";
    import { MobileNowPlaying } from "./src/renderer/mobile/MobilePlayer";
    import { MobileMini } from "./src/renderer/mobile/MobileMini";
    import { SleepTimerContext, useSleepTimer } from "./src/renderer/hooks/useSleepTimer";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/mobile/player.css";
    import "./src/renderer/tauri/mobile.css";
    window.dlsitePlayer = { isTauri: true, isMobile: true };
    const root = createRoot(document.getElementById("root"));
    const pass = () => {};
    window.miniEvents = [];
    window.mini = canNext => root.render(<main className="app-shell" data-tauri-shell="true">
      <MobileMini currentMediaType="audio" currentMediaUrl="native:test" workTitle={"长标题".repeat(24)}
        trackName="测试音轨" currentTime={10} durationSeconds={60} canNext={canNext}
        onNext={() => { window.miniEvents.push("next"); window.mini(false); }}
        togglePlay={() => window.miniEvents.push("play")} onStop={() => window.miniEvents.push("stop")} />
    </main>);
    const cues = Array.from({ length: 5000 }, (_, i) => ({
      startMs: 1000 * i, endMs: 1000 * (i + 1),
      sourceText: "潮声与晚风 " + i + (i % 4 ? "" : "\\n原文第二行"),
      translatedText: i % 4 ? undefined : "长句与双语对照，检查换行后是否保留完整内容。",
    }));
    window.draw = (kind, count = 5000, index = 2500) => {
      let queue = Array.from({ length: count }, (_, i) => ({
        relativePath: "很长的文件夹名称".repeat(3) + "/片段 " + i + (i % 2 ? "" : " · 标题".repeat(14)) + ".wav",
        path: String(i), durationMs: 140000,
      }));
      const playing = queue[index];
      const queueActions = {
        shuffle() { queue = queue.slice().reverse(); render(); },
        move(from, to) {
          window.moved = [from, to];
          queue = queue.slice();
          queue.splice(to, 0, queue.splice(from, 1)[0]);
          render();
        },
        remove(index) {
          window.removed = index;
          queue = queue.filter((_, i) => i !== index);
          render();
        },
      };
      function render(i = index, size = "medium") {
        const content = kind === "lyrics"
          ? <MobileLyrics cues={cues} count={count} index={i} anchor={i} size={size} onSeek={seconds => { window.seek = seconds; render(seconds); }} />
          : <MobileQueueSheet inline={kind === "queue"} close={pass}
              player={{ queue, queueIndex: queue.indexOf(playing), queueActions, playing: true, onPlayQueueItem: i => window.played = i }} />;
        root.render(<main className="app-shell" data-tauri-shell="true"><section className="workspace">
          <div className="mobile-player" data-reading="true">
            <div className="mobile-reading-content" style={{width:"100%", height:424, gridRow:2}}>
              <div className={"mobile-reading-" + kind} key={kind + count}>{content}</div>
            </div>
          </div>
        </section></main>);
      }
      window.jump = render;
      render();
    };
    function SleepProvider({children}) {
      const controller = useSleepTimer(pass, "active");
      return <SleepTimerContext.Provider value={controller}>{children}</SleepTimerContext.Provider>;
    }
    window.tablet = (count = 10000, queueIndex = 6543) => {
      window.reads = { queue: 0, lyrics: 0 };
      const queue = Array.from({ length: count }, (_, i) => ({
        get relativePath() { window.reads.queue++; return "音乐集/章节 " + i + (i % 3 ? "" : " · 标题".repeat(10)) + ".wav"; },
        path: String(i), durationMs: 140000,
      }));
      const lines = Array.from({ length: 20000 }, (_, i) => ({
        startMs: 1000 * i, endMs: 1000 * (i + 1),
        get sourceText() { window.reads.lyrics++; return "潮声与晚风 " + i + (i % 4 ? "" : "\\n原文第二行"); },
        translatedText: i % 4 ? undefined : "长句与双语对照，检查换行后是否保留完整内容。",
      }));
      const art = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"><rect width="800" height="600" fill="#633769"/></svg>');
      const work = { id: "tablet", title: "测试图集", mediaFiles: [{ type: "image", url: art }] };
      window.playAt = (seconds, hideFuture = false) => root.render(<main className="app-shell" data-tauri-shell="true"><section className="workspace">
        <SleepProvider><MobileNowPlaying work={work} mediaType="audio" mediaUrl="test" trackName="测试音轨"
          onLocate={() => window.located = true} onBack={() => window.collapsed = true}
          currentTimeSeconds={seconds} durationSeconds={20000} subtitleFontScale="large" cues={lines}
          subtitleTiming={{hideFuture, delayMs: 0, saved: true}}
          availableSubtitles={[]} queue={queue} queueIndex={queueIndex}
          queueActions={{ move: pass, shuffle: pass, restore: pass }} onStop={pass} onSeekTo={pass} /></SleepProvider>
      </section></main>);
      window.playAt(15552);
    };
    window.draw("queue");
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
  await page.setContent('<!doctype html><html class="mobile-app"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: x == null ? [] : [{ x, y, id: 1 }],
  });
  const pane = page.locator(".mobile-queue, .mobile-lyrics-scroll");
  const row = i => pane.locator(`[data-index="${i}"]`);
  const button = i => row(i).locator(".mobile-sheet-row");
  const handle = i => row(i).locator(".mobile-queue-handle");
  const handleCenter = async i => {
    const r = await handle(i).boundingBox();
    return [r.x + r.width / 2, r.y + r.height / 2];
  };
  const centered = i => page.waitForFunction(index => {
    const row = document.querySelector('[data-index="' + index + '"]');
    if (!row) return false;
    const item = row.getBoundingClientRect();
    const box = row.parentElement.getBoundingClientRect();
    return box.height > 0 && Math.abs(item.top + Math.min(item.height, box.height) / 2 - box.top - box.height / 2) < 2;
  }, i);
  const bounded = async () => {
    const count = await pane.locator("[data-index]").count();
    assert.ok(count > 1 && count < 55, "Unexpected number of mounted rows " + count);
    assert.ok(await pane.evaluate(box => box.scrollWidth <= box.clientWidth + 1), "Overflowing list");
  };

  await centered(2500);
  await page.locator(".mobile-player").evaluate(el => Promise.all(el.getAnimations().map(anim => anim.finished)));
  await bounded();
  const checkQueuePosition = async () => {
    assert.ok(await page.locator(".mobile-queue-position").evaluate(button => {
      const r = button.getBoundingClientRect();
      return r.height >= 44 && r.width >= 44
        && [3, r.height - 3].every(y => button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + y)));
    }), "Queue locate should have a full-height touch target");
  };
  await checkQueuePosition();
  assert.equal(await row(2499).getAttribute("aria-posinset"), "2500");
  assert.equal(await row(2499).getAttribute("aria-setsize"), "5000");
  assert.ok(await row(2499).locator("button > small").evaluate(el => el.clientHeight < 24));
  await button(2500).press("End");
  await row(4999).waitFor();
  assert.ok(await button(4999).evaluate(el => el === document.activeElement));
  await page.keyboard.press("Alt+Home");
  await page.waitForFunction(() => window.moved?.join() === "4999,0");
  await page.waitForFunction(() => document.activeElement.closest("li")?.dataset.index === "0");
  assert.equal(await button(0).getAttribute("data-queue-item"), "4999");
  await page.locator(".mobile-queue-position").click();
  await centered(2501);
  // Expanding a row must leave the next row below all four sorting controls.
  await handle(2501).tap();
  assert.equal(await page.getByRole("button", { name: "移出队列" }).count(), 0);
  await page.waitForFunction(() => {
    const item = document.querySelector('[data-index="2501"]');
    return item.offsetHeight > 100 && Math.abs(item.nextElementSibling.offsetTop - item.offsetTop - item.offsetHeight) <= 1;
  });
  await row(2501).getByRole("button", { name: "上移" }).click();
  await page.waitForFunction(() => window.moved?.join() === "2501,2500");
  await handle(2500).click();
  await page.locator(".mobile-queue-position").click();
  await centered(2500);

  // A swipe starting on the handle must scroll, even after crossing into the row.
  const [x, y] = await handleCenter(2500);
  const scrollStart = await pane.evaluate(el => el.scrollTop);
  await touch("touchStart", x, y);
  for (const distance of [24, 52, 90, 125]) await touch("touchMove", x - distance / 2, y - distance);
  await page.waitForFunction(top => document.querySelector(".mobile-queue").scrollTop > top + 60, scrollStart);
  // Stop the drag before lifting. A fling consumes the next tap to stop inertia.
  await page.waitForTimeout(175);
  await touch("touchEnd");
  assert.deepEqual(await page.evaluate(() => window.moved), [2501, 2500]);
  assert.equal(await page.evaluate(() => window.played), undefined);
  assert.equal(await pane.locator('[data-held], [data-drop], [aria-expanded="true"]').count(), 0);
  await page.locator(".mobile-queue-position").tap();
  await centered(2500);

  // Long-press, then drag past the overscan buffer. Unmounting the handle would
  // silently lose capture and the eventual drop.
  const box = await pane.boundingBox();
  const [dragX, dragY] = await handleCenter(2500);
  await touch("touchStart", dragX, dragY);
  await touch("touchMove", dragX - 2, dragY + 2);
  await row(2500).locator("[data-held]").waitFor();
  await touch("touchMove", dragX, box.y + box.height - 4);
  await page.waitForFunction(() => Number(document.querySelector("[data-drop]")?.dataset.index) > 2512);
  assert.ok(await row(2500).getAttribute("data-dragging"));
  await touch("touchEnd");
  await page.waitForFunction(() => window.moved?.[0] === 2500 && window.moved[1] > 2512);
  await bounded();

  await page.getByRole("button", { name: "随机播放" }).click();
  const target = 4999 - await page.evaluate(() => window.moved[1]);
  await centered(target);
  await button(target).click();
  assert.equal(await page.evaluate(() => window.played), target);
  await handle(target - 1).click();
  await page.getByRole("button", { name: "移出队列" }).tap();
  await page.waitForFunction(i => window.removed === i && document.activeElement.closest("li")?.dataset.index === String(i), target - 1);
  assert.equal(await button(target - 1).getAttribute("aria-pressed"), "true");
  assert.equal(await row(target - 1).getAttribute("aria-setsize"), "4999");
  await bounded();
  await page.evaluate(() => window.draw("dialog", 20000, 15000));
  await centered(15000);
  await checkQueuePosition();
  await bounded();
  assert.ok(await row(15001).locator("button > small").evaluate(el => el.clientHeight < 24));
  await page.evaluate(() => window.draw("queue", 30, 10));
  await centered(10);
  assert.equal(await pane.locator("li").count(), 30);

  // Holding without a drag should neither expand nor reorder the row.
  const previousMove = await page.evaluate(() => window.moved);
  await touch("touchStart", ...await handleCenter(10));
  await row(10).locator("[data-held]").waitFor();
  await touch("touchEnd");
  assert.equal(await handle(10).getAttribute("aria-expanded"), "false");

  // Neither a second finger nor an OS cancellation may commit a pending drop.
  for (const secondFinger of [false, true]) {
    await touch("touchStart", ...await handleCenter(10));
    await row(10).locator("[data-held]").waitFor();
    const [x, y] = await handleCenter(11);
    await touch("touchMove", x, y);
    await pane.locator("[data-drop]").waitFor();
    if (secondFinger) {
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, id: 1 }, { x: x - 80, y, id: 2 }] });
      await touch("touchEnd");
    } else await touch("touchCancel");
    assert.equal(await pane.locator("[data-held], [data-drop]").count(), 0);
    assert.deepEqual(await page.evaluate(() => window.moved), previousMove);
  }

  // Mouse dragging still begins immediately.
  await page.mouse.move(...await handleCenter(10));
  await page.mouse.down();
  await page.mouse.move(...await handleCenter(11));
  await page.mouse.up();
  await page.waitForFunction(() => window.moved?.join() === "10,11");
  assert.equal(await handle(11).getAttribute("aria-expanded"), "false");

  await page.evaluate(() => window.draw("lyrics"));
  await centered(2500);
  await bounded();
  const before = await pane.evaluate(el => el.scrollTop);
  const lyric = await pane.boundingBox();
  await touch("touchStart", 120, lyric.y + 300);
  for (const offset of [250, 190, 120, 80]) await touch("touchMove", 120, lyric.y + offset);
  await touch("touchEnd");
  const resume = page.getByRole("button", { name: "回到当前句" });
  await resume.waitFor();
  assert.ok(await pane.evaluate(el => el.scrollTop) > before, "Touch did not scroll the transcript");
  await pane.evaluate(el => el.scrollTop = el.scrollHeight);
  await row(4999).waitFor();
  await page.evaluate(() => window.jump(22));
  await row(22).waitFor();
  assert.ok(await pane.evaluate(el => el.scrollTop > el.scrollHeight * .95), "Playback interrupted browsing");
  await resume.click();
  await centered(22);
  await page.evaluate(() => window.jump(2500, "large"));
  await centered(2500);
  await page.setViewportSize({ width: 834, height: 1194 });
  await page.locator(".mobile-player").evaluate(el => el.dataset.tablet = "true");
  await centered(2500);
  await bounded();
  await row(2500).press("End");
  await centered(4999);
  await page.keyboard.press("Home");
  await centered(0);
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.seek === 1);
  await centered(1);
  await page.evaluate(() => window.jump(4999, "small"));
  await centered(4999);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const inspect = async (kind, current) => {
    await bounded();
    const result = await pane.evaluate((box, index) => {
      const viewport = box.getBoundingClientRect();
      const item = box.querySelector('[data-index="' + index + '"]').getBoundingClientRect();
      const art = document.querySelector('.mobile-artwork .mobile-slide img')?.getBoundingClientRect();
      return {
        viewport: [innerWidth, innerHeight], pane: [box.clientWidth, box.clientHeight],
        cover: art && [Math.round(art.width), Math.round(art.height)],
        centerError: Math.round(item.top + Math.min(item.height, viewport.height) / 2 - viewport.top - viewport.height / 2),
        mounted: box.querySelectorAll("[data-index]").length,
        modeButtons: document.querySelector(".mobile-inline-queue > .mobile-queue-actions")?.offsetHeight,
      };
    }, current);
    console.log("tablet", kind, JSON.stringify(result));
    if (kind === "queue") {
      const toolbar = page.locator(".mobile-inline-queue > :is(header, .mobile-queue-actions) button");
      const reachable = await toolbar.evaluateAll(buttons => buttons.length === 5 && buttons.every(button => {
        const r = button.getBoundingClientRect();
        return r.width >= 44 && r.height >= 44
          && button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
      }));
      assert.ok(reachable, "The queue toolbar should have unobstructed tablet tap targets");
    }
    return result;
  };
  const scan = async kind => {
    const reads = await pane.evaluate(async (box, name) => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const start = box.scrollTop;
      window.reads[name] = 0;
      for (let i = 0; i < 30; i++) {
        box.scrollTop += 75;
        await frame();
      }
      await frame();
      return { reads: window.reads[name], distance: Math.round(box.scrollTop - start) };
    }, kind);
    console.log("tablet scroll", kind, JSON.stringify(reads));
    assert.ok(reads.distance > 1500);
    await bounded();
    return reads;
  };
  const portrait = { width: 1024, height: 1366 };
  const landscape = { width: 1366, height: 1024 };
  // Locating an already centered row can finish without a scroll event.
  // That old request must not override later browsing in a short queue.
  await page.setViewportSize(landscape);
  await page.evaluate(() => window.tablet(35, 10));
  await page.getByRole("button", { name: "播放队列", exact: true }).tap();
  await centered(10);
  await page.locator(".mobile-queue-position").tap();
  await centered(10);
  await row(25).evaluate(el => {
    // scrollIntoView changes geometry before the native scroll event arrives.
    el.parentElement.addEventListener("scroll", () => { el.browsed = true; }, { once: true });
    el.scrollIntoView({ block: "center" });
  });
  await page.waitForFunction(() => document.querySelector('.mobile-queue [data-index="25"]')?.browsed);
  await centered(25);
  await page.setViewportSize(portrait);
  await page.waitForFunction(() => document.querySelector(".mobile-queue")?.clientHeight < 500);
  await centered(25);
  await inspect("queue", 25);
  await page.setViewportSize(landscape);
  await page.waitForFunction(() => document.querySelector(".mobile-queue")?.clientHeight > 500);
  await centered(25);
  await inspect("queue", 25);
  await page.evaluate(() => window.mini(true));
  await page.locator(".mobile-mini").waitFor();
  await page.setViewportSize(portrait);
  await page.evaluate(() => window.tablet());
  const checkHead = async () => {
    const head = page.locator(".mobile-player-head");
    await head.waitFor();
    const bottom = page.locator(".mobile-thumb-collapse");
    const hit = await bottom.boundingBox();
    const viewport = page.viewportSize();
    assert.ok(hit && hit.width >= 44 && hit.height >= 44 && viewport.width - hit.x - hit.width < 80
      && viewport.height - hit.y - hit.height < 80, "Lower-right return control is within thumb reach");
    const targets = await head.locator("button").evaluateAll(buttons => buttons.length === 4 && buttons.every(button => {
      const r = button.getBoundingClientRect();
      return r.width >= 44 && r.height >= 44 &&
        button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
    assert.ok(targets, "Tap targets for locate, sleep timer and adjacent controls");
    const {x, y, width, height} = await head.locator("h1").boundingBox();
    assert.ok(width > 40 && height > 10, "Title should still be visible");
    await page.evaluate(() => window.located = false);
    await page.touchscreen.tap(x + width / 2, y + height / 2);
    await page.waitForFunction(() => window.located);
    const sleep = head.getByRole("button", {name: "定时关闭"});
    await sleep.tap();
    const panel = page.getByRole("dialog", {name: "定时关闭"});
    await panel.waitFor();
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Timer panel fits the screen");
    await panel.getByRole("button", {name: "30 分钟"}).tap();
    await panel.waitFor({state: "detached"});
    assert.equal(await sleep.getAttribute("aria-pressed"), "true");
    await sleep.tap();
    await panel.getByRole("button", {name: "取消定时"}).tap();
    await panel.waitFor({state: "detached"});
    assert.equal(await sleep.getAttribute("aria-pressed"), "false");
  };
  await checkHead();
  await centered(15552);
  const tallLyrics = await inspect("lyrics", 15552);
  assert.ok(tallLyrics.pane[1] > 400, "Portrait transcript should use the space below the 4:3 cover");
  // Rewind across the virtual list threshold while keeping the next cue concealed.
  for (const index of [15552, 80, 79]) {
    await page.evaluate(i => window.playAt(i, true), index);
    await page.waitForFunction(i => {
      const box = document.querySelector(".mobile-lyrics-scroll[data-hide-future]");
      const active = box?.querySelector('[data-index="' + i + '"][aria-current]')?.getBoundingClientRect();
      const preview = box?.querySelector(".subtitle-preview")?.getBoundingClientRect();
      if (!active || !preview) return false;
      const bounds = box.getBoundingClientRect();
      return active.top + active.height / 2 > bounds.top + bounds.height / 2 && preview.top >= active.bottom - 1
        && preview.bottom > bounds.top + bounds.height * .8 && preview.bottom <= bounds.bottom + 1;
    }, index);
    const preview = pane.locator('.subtitle-preview[aria-hidden="true"]');
    assert.ok(await preview.evaluate(el => el.querySelector("canvas")?.clientHeight > 0 && !el.textContent && !el.querySelector("button")));
    assert.equal(await row(index + 1).count(), 0);
    if (index === 15552) await bounded();
  }
  await page.evaluate(() => window.playAt(15552));
  await centered(15552);
  assert.equal(await pane.locator(".subtitle-preview").count(), 0);
  await page.setViewportSize(landscape);
  await centered(15552);
  await inspect("lyrics", 15552);
  assert.ok((await scan("lyrics")).reads < 120, "Repeatedly formatting visible cues");
  await page.getByRole("button", { name: "播放队列", exact: true }).tap();
  await centered(6543);
  await inspect("queue", 6543);
  await page.setViewportSize(portrait);
  await page.waitForFunction(() => document.querySelector(".mobile-queue")?.clientHeight < 500);
  await centered(6543);
  const tallQueue = await inspect("queue", 6543);
  assert.ok(tallQueue.pane[1] > 340 && tallQueue.modeButtons >= 44, "Queue controls missing on portrait tablet");
  assert.ok((await scan("queue")).reads < 160, "Repeatedly formatting visible tracks");
  // Preserve the browsed track when rotating back, even far from playback.
  const browsed = await pane.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return Number(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2).closest("li").dataset.index);
  });
  assert.ok(browsed > 6560);
  await page.setViewportSize(landscape);
  await centered(browsed);
  await inspect("browsing", browsed);
  await page.locator(".mobile-queue-position").tap();
  await centered(6543);
  // Wait for End to finish tracking the measured virtual height. Resizing
  // while that jump is still in progress can hide a lost bottom anchor.
  const atEnd = previous => page.waitForFunction(oldHeight => {
    const list = document.querySelector(".mobile-queue");
    const height = list?.clientHeight;
    if (!height || height === oldHeight) return false;
    const geometry = [height, list.scrollHeight, list.scrollTop].join();
    const stable = list.lastQueueGeometry === geometry;
    list.lastQueueGeometry = geometry;
    if (!stable) return false;
    const last = list.querySelector('[data-index="9999"]')?.getBoundingClientRect();
    if (!last || list.clientHeight !== height) return false;
    const box = list.getBoundingClientRect();
    if (last.top >= box.bottom || last.bottom > box.bottom + 2 || last.bottom <= box.top ||
      list.scrollHeight - height - list.scrollTop > 2) return false;
    // A later End keypress can reach the same offset in a different jump.
    delete list.lastQueueGeometry;
    return true;
  }, previous);
  const reachEnd = async () => {
    await button(6543).press("End");
    await page.waitForFunction(() => document.activeElement.closest("li")?.dataset.index === "9999");
    await bounded();
    await atEnd(0);
  };
  await reachEnd();
  // At the end the last track must stay visible, even as the viewport shrinks.
  const phone = { width: 411, height: 819 };
  for (const size of [portrait, phone, { width: 843, height: 387 }, phone, landscape]) {
    const height = await pane.evaluate(box => box.clientHeight);
    await page.setViewportSize(size);
    await atEnd(height);
    await bounded();
  }
  // A newer scroll or locate request during rotation wins over the old anchor.
  await pane.evaluate(list => window.addEventListener("resize", () => { list.scrollTop = 0; }, { once: true }));
  await page.setViewportSize(portrait);
  await page.waitForFunction(() => document.querySelector(".mobile-queue")?.scrollTop === 0);
  await row(0).waitFor();
  await page.locator(".mobile-queue-position").tap();
  await centered(6543);
  await reachEnd();
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.evaluate(() => window.addEventListener("resize", () => {
    document.querySelector(".mobile-queue-position").click();
  }, { once: true }));
  await page.setViewportSize(landscape);
  await centered(6543);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await reachEnd();
  const [tx, ty] = await handleCenter(9993);
  assert.ok(await handle(9993).evaluate((button, [x, y]) => button.contains(document.elementFromPoint(x, y)), [tx, ty]));
  const end = await pane.evaluate(el => el.scrollTop);
  await touch("touchStart", tx, ty);
  for (const offset of [35, 80, 130, 220]) await touch("touchMove", tx, ty + offset);
  await touch("touchEnd");
  await page.waitForFunction(last => document.querySelector(".mobile-queue").scrollTop < last - 80, end);
  assert.equal(await pane.locator('[data-held], [data-drop], [aria-expanded="true"]').count(), 0);
  await bounded();

  // At queue end a second tap in the same spot must never toggle playback.
  await page.setViewportSize({ width: 320, height: 568 });
  await checkHead();
  await page.getByRole("button", { name: "收起队列，返回播放页", exact: true }).tap();
  await page.getByRole("button", { name: "收起播放器", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => !!window.collapsed), false);
  await page.getByRole("button", { name: "收起播放器", exact: true }).tap();
  assert.equal(await page.evaluate(() => window.collapsed), true);
  await page.evaluate(() => window.mini(true));
  const mini = page.locator(".mobile-mini");
  const play = mini.getByRole("button", { name: "播放", exact: true });
  const next = mini.getByRole("button", { name: "下一项", exact: true });
  await mini.waitFor();
  const initialPlay = await play.boundingBox();
  const initialNext = await next.boundingBox();
  await next.tap();
  await page.waitForFunction(() => document.querySelector('.mobile-mini [aria-label="下一项"]')?.disabled);
  await page.touchscreen.tap(initialNext.x + initialNext.width / 2, initialNext.y + initialNext.height / 2);
  assert.deepEqual(await play.boundingBox(), initialPlay);
  assert.deepEqual(await next.boundingBox(), initialNext);
  assert.deepEqual(await page.evaluate(() => window.miniEvents), ["next"]);
  await play.tap();
  assert.deepEqual(await page.evaluate(() => window.miniEvents), ["next", "play"]);
  await page.clock.install();
  for (const [width, height, count] of [[390, 844, 30], [1024, 768, 5000]]) {
    const current = count / 2;
    await page.setViewportSize({ width, height });
    await page.evaluate(n => { window.seek = null; window.draw("lyrics", n, n / 2); }, count);
    await centered(current);
    await pane.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await centered(count - 1);
    await page.evaluate(i => window.jump(i), current + 1);
    await page.clock.fastForward(5000);
    await centered(count - 1);
    assert.ok(await row(count - 1).evaluate(el => el === document.activeElement));
    await page.keyboard.press("Tab");
    await page.clock.fastForward(5000);
    assert.ok(await resume.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Enter");
    await centered(current + 1);
    assert.ok(await pane.evaluate(el => el === document.activeElement));
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => window.seek), null, "Resume left a seek button focused");
    await row(current + 1).press("Home");
    await centered(0);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.seek === 0);
    assert.ok(await pane.evaluate(el => el === document.activeElement));
  }
  assert.deepEqual(errors, []);
  console.log("Passed mobile queue and lyric windowing, drag, keyboard, touch, resize and seek.");
} finally {
  await browser.close();
}
