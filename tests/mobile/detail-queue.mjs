// Exercise the real detail scroller, folder disclosure and mobile action sheet.
// Run with node tests/mobile/detail-queue.mjs and a Playwright Chromium.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { WorkDetail } from "./src/renderer/components/WorkDetail";
    import { AppShell } from "./src/renderer/components/AppShell";
    import { MobilePages } from "./src/renderer/mobile/MobilePages";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/tauri/mobile.css";
    import "./src/renderer/mobile/pages.css";
    window.dlsitePlayer = { isTauri: true, isMobile: true, platform: "ios" };
    const root = createRoot(document.getElementById("root"));
    const pass = () => {};
    window.events = [];
    const render = detail => flushSync(() => root.render(
      <AppShell activeView="library" onNavigate={pass} player={null}
        onEnqueue={(path, where) => window.events.push([path,where])}>
        {window.dlsitePlayer.isMobile
          ? <MobilePages view="library" catalog={<span>目录</span>} asmr={null} playerOpen={false} preview={false} detail={detail} />
          : <div className="detail-stack">{detail}</div>}
      </AppShell>
    ));
    window.closeDetail = () => render(null);
    window.draw = (size, count = 5000, mobile = true, title = "海边的黄昏", locateIndex = null) => {
      window.dlsitePlayer.isMobile = mobile;
      window.dlsitePlayer.platform = mobile ? "ios" : "darwin";
      const mediaFiles = Array.from({ length: count }, (_, index) => {
        const album = "第 " + (Math.floor(index / size) + 1) + " 章 · 海岸散步";
        const label = (index + 1) + (index === 1 ? " 晚风与远处的灯火" : " 海浪与微风");
        const folder = index < size || index >= 2 * size ? album : album.repeat(5);
        return { type:"audio", path:"audio-" + index, relativePath: (size ? folder + "/" : "") + label + ".wav",
          url:"audio-" + index, durationMs:135000, sizeBytes:5242880 };
      });
      const work = { id:"local-" + size, sourceType:"local", title, creator:"录音室",
        language:"ja", audioCount:count, imageCount:0, videoCount:0, workKind:"folder", mediaFiles, subtitleFiles:[] };
      render(<WorkDetail key={size + ":" + locateIndex} work={work} onBack={window.closeDetail} onSelectSubtitle={pass}
        locate={locateIndex === null ? undefined : { fromFiles: false }}
        activeAudio={locateIndex === null ? mediaFiles[0] : { ...mediaFiles[locateIndex] }}
        onSelectMedia={track => window.events.push([track.path,"play"])} />);
      return {
        size, rows:document.querySelectorAll(".work-detail-track-row").length,
        folders:document.querySelectorAll(".work-detail-group-heading").length,
        workElements:document.querySelector(".work-detail").querySelectorAll("*").length,
        pageElements:document.querySelector("#root").querySelectorAll("*").length,
      };
    };
  ` },
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  const errors = [];
  page.setDefaultTimeout(4000);
  page.on("pageerror", err => errors.push(err.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  await page.route("https://player.invalid/**", route => route.fulfill({
    contentType: "text/html",
    body: '<!doctype html><html class="mobile-app"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>',
  }));
  await page.goto("https://player.invalid/");
  await page.addStyleTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(file => file.path.endsWith(".js")).text });
  const scroll = page.locator(".detail-stack");
  const row = n => page.locator(`.work-detail-track-list > li[value="${n}"]`);
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  const shot = async name => {
    if (!process.env.DETAIL_SHOT_DIR) return;
    await page.evaluate(() => Promise.all(document.getAnimations().filter(a => a.effect.getTiming().iterations !== Infinity)
      .map(a => a.finished.catch(() => {}))));
    await page.screenshot({ path: process.env.DETAIL_SHOT_DIR + "/" + name + ".png" });
  };
  const assertWindow = async () => {
    const count = await page.locator(".work-detail-track-list > li").count();
    assert.ok(count > 0 && count < 64, "Unbounded track list " + count);
    assert.ok(await scroll.evaluate(el => el.scrollWidth <= el.clientWidth + 1), "Page overflows horizontally");
  };
  // Start each drag on a newly opened detail. The first touch must move the
  // actual page, even if it starts on clamped text or an actionable control.
  await page.setViewportSize({ width: 393, height: 852 });
  const touch = await page.context().newCDPSession(page);
  await page.evaluate(() => {
    window.closeDetail();
    window.viewport = document.querySelector("[data-detail-viewport]");
    const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    window.writes = 0;
    Object.defineProperty(window.viewport, "scrollTop", {
      get: () => native.get.call(window.viewport),
      set: value => { window.writes++; native.set.call(window.viewport, value); },
    });
  });
  const starts = [".work-detail-stage-title h1", ".work-detail-primary-action"];
  for (const count of [14, 40]) for (const [index, selector] of starts.entries()) {
    await page.evaluate(([size, length]) =>
      window.draw(size, length, true, "列车穿过山谷，晚霞洒落海岸。".repeat(8)), [count + index, count]);
    assert.ok(await scroll.evaluate(el => el === window.viewport && !el.inert && !el.getAnimations().length));
    await scroll.evaluate(el => Promise.all(el.querySelector(".work-detail").getAnimations().map(a => a.finished)));
    const title = page.locator(".work-detail-stage-title h1");
    await page.getByRole("button", { name: "展开标题" }).waitFor();
    assert.equal(await title.evaluate(el => getComputedStyle(el).overflowY), "clip");
    assert.equal(await scroll.evaluate(el => el.scrollTop), 0);
    const box = await page.locator(selector).boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    assert.ok(y > 140 && y < 780);
    await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let step = 1; step <= 8; step++) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x - step * 4, y: y - step * 15 }] });
    }
    // The first upward drag must move the page while the finger is still down.
    await page.waitForFunction(() => document.querySelector(".detail-stack").scrollTop > 50);
    // Reverse to the top, then scroll into the tracks again without lifting.
    for (let step = 7; step >= -3; step--) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - step * 15 }] });
    }
    await page.waitForFunction(() => window.viewport.scrollTop === 0);
    for (let step = -2; step <= 12; step++) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - step * 15 }] });
    }
    await page.waitForFunction(() => window.viewport.scrollTop > 100);
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await settle();
    assert.deepEqual(await page.evaluate(() => [window.scrollY, window.writes, ...window.events]), [0, 0]);
    await page.evaluate(() => window.closeDetail());
    await settle();
    assert.ok(await page.evaluate(() => window.viewport.inert && !window.viewport.childElementCount));
  }
  const trackButton = page.locator('.work-detail-track-row[data-queue-item="audio-1"]');
  // The live queue can point well beyond mounted rows, including after
  // the detail surface has already been scrolled on a preceding visit.
  for (const [width, height, size, index] of [[393, 852, 5, 4278], [834, 1194, 0, 4999], [320, 568, 1, 2]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(([size, i]) => window.draw(size, 5000, true, "定位测试", i), [size, index]);
    await scroll.evaluate(el => Promise.all(el.querySelector(".work-detail").getAnimations().map(a => a.finished)));
    await settle();
    await page.waitForFunction(i => {
      const target = document.querySelector('.work-detail-track-row[aria-current=true]');
      if (target?.dataset.queueItem !== "audio-" + i) return false;
      const rect = target.getBoundingClientRect();
      return rect.top >= document.querySelector(".work-detail-tabs").getBoundingClientRect().bottom - 1
        && rect.bottom <= document.querySelector(".detail-stack").getBoundingClientRect().bottom + 1;
    }, index);
    await assertWindow();
    assert.deepEqual(await page.evaluate(() => window.events), []);
  }
  await page.evaluate(() => window.closeDetail());
  await page.setViewportSize({ width: 393, height: 852 });
  await settle();
  const actions = page.locator(".mobile-track-actions");
  const send = (type, ...touchPoints) => touch.send("Input.dispatchTouchEvent", { type, touchPoints });
  const pressTrack = async () => {
    await trackButton.evaluate(el => el.scrollIntoView({ block: "center" }));
    await settle();
    const { x, y, width, height } = await trackButton.boundingBox();
    const finger = { x: x + width / 2, y: y + height / 2, id: 1 };
    await send("touchStart", finger);
    return finger;
  };
  const verifyHold = async (label, placement) => {
    const before = await page.evaluate(() => window.events.length);
    const finger = await pressTrack();
    await send("touchMove", { ...finger, x: finger.x + 2, y: finger.y + 1 });
    await actions.waitFor();
    assert.equal(await actions.locator("h2").innerText(), "2 晚风与远处的灯火.wav");
    await page.waitForTimeout(150);
    await send("touchEnd");
    await settle();
    assert.ok(await actions.isVisible(), "Releasing a long press must leave the menu open");
    assert.equal(await page.evaluate(() => window.events.length), before);
    await actions.getByRole("button", { name: label }).tap();
    assert.deepEqual(await page.evaluate(n => window.events.slice(n), before), [["audio-1", placement]]);
    assert.ok(await trackButton.evaluate(el => document.activeElement === el));
  };
  await page.evaluate(() => window.draw(14, 14));
  await scroll.evaluate(el => Promise.all(el.querySelector(".work-detail").getAnimations().map(a => a.finished)));
  await verifyHold("下一首播放", "next");
  await trackButton.tap();
  assert.deepEqual(await page.evaluate(() => window.events.splice(0)), [["audio-1", "next"], ["audio-1", "play"]]);
  for (const interruption of ["scroll", "move", "multitouch", "cancel", "navigate"]) {
    const finger = await pressTrack();
    if (interruption === "scroll") {
      const start = await scroll.evaluate(el => el.scrollTop);
      await send("touchMove", { ...finger, y: finger.y - 80 });
      await page.waitForFunction(y => window.viewport.scrollTop > y + 25, start);
    }
    if (interruption === "move") await send("touchMove", { ...finger, x: finger.x + 12 });
    if (interruption === "multitouch") await send("touchStart", finger, { ...finger, x: finger.x + 60, id: 2 });
    if (interruption === "cancel") await send("touchCancel");
    if (interruption === "navigate") await page.evaluate(() => window.closeDetail());
    await page.waitForTimeout(550);
    assert.equal(await actions.count(), 0, interruption);
    if (interruption !== "cancel") await send("touchEnd");
    await settle();
    assert.deepEqual(await page.evaluate(() => window.events), [], interruption);
  }
  // A medium album should not pay for every row on entry. Its last track
  // must still be reachable by keyboard, with the real global track number.
  const medium = await page.evaluate(() => window.draw(0, 40));
  assert.ok(medium.rows > 0 && medium.rows < 20, "Off-screen album rows mounted on entry");
  await row(1).locator(".work-detail-track-row").press("End");
  await page.waitForFunction(() => document.activeElement.closest("li")?.value === 40);
  assert.equal(await row(40).locator(".work-detail-track-number").textContent(), "40");
  await page.evaluate(() => window.closeDetail());
  await settle();
  assert.ok(await page.evaluate(() => window.viewport.inert && !window.viewport.childElementCount));
  await page.setViewportSize({ width: 320, height: 568 });
  for (const size of [5000, 5, 1, 0]) {
    const stats = await page.evaluate(n => window.draw(n), size);
    await scroll.evaluate(el => Promise.all(el.querySelector(".work-detail").getAnimations().map(animation => animation.finished)));
    await settle();
    await assertWindow();
    await scroll.evaluate(el => el.scrollTop = el.querySelector(".mobile-track-window").getBoundingClientRect().y - 122);
    await settle();
    await assertWindow();
    console.log({ ...stats, listElements: await page.locator(".work-detail *").count() });
    if (size === 5000) {
      const more = row(2).locator(".mobile-track-more");
      await shot("tracks");
      const hit = await more.boundingBox();
      assert.ok(hit.width >= 44 && hit.height >= 44);
      await more.tap();
      await page.locator(".mobile-track-actions").waitFor();
      await shot("actions");
      await page.getByRole("button", { name: "下一首播放" }).tap();
      assert.ok(await more.evaluate(el => document.activeElement === el));
      await more.tap();
      await page.getByRole("button", { name: "加入队列末尾" }).tap();
      await more.tap();
      await page.keyboard.press("Escape");
      await page.locator(".mobile-track-actions").waitFor({ state: "detached" });
      await row(2).locator(".work-detail-track-row").tap();
      assert.deepEqual(await page.evaluate(() => window.events), [
        ["audio-1","next"], ["audio-1","end"], ["audio-1","play"],
      ]);
      const header = page.locator(".work-detail-group-heading").first();
      const before = (await header.boundingBox()).y;
      await page.touchscreen.tap(120, before + 22);
      await settle();
      assert.equal(await page.locator(".work-detail-track-row").count(), 0);
      const after = (await header.boundingBox()).y;
      assert.ok(Math.abs(after - before) < 2, `Folder jumped from ${before} to ${after}`);
      await header.tap();
      await row(2).waitFor();
    }
    await row(1).locator(".work-detail-track-row").focus();
    await scroll.evaluate(el => el.scrollTop = el.scrollHeight / 2);
    await page.waitForFunction(() => Array.from(document.querySelectorAll(".work-detail-track-list > li")).some(li => li.value > 2100 && li.value < 2900));
    await assertWindow();
    assert.ok(await row(1).locator(".work-detail-track-row").evaluate(el => document.activeElement === el));
    if (size === 5) {
      const heading = page.locator(".work-detail-group-heading").filter({ hasText: /第 50\d 章/ }).first();
      const label = await heading.evaluate(el => {
        el.scrollIntoView({ block: "center" });
        return el.querySelector("bdi").innerText;
      });
      await settle();
      const group = page.getByRole("button", { name: new RegExp("^" + label) });
      // Measure the same heading at actual touch-down, after any outstanding
      // row measurements from the preceding 2,500-track jump have settled.
      await group.evaluate(el => el.addEventListener("pointerdown", () => {
        window.folderStart = el.getBoundingClientRect().y;
      }, { once: true }));
      await group.tap();
      await settle();
      assert.equal(await group.getAttribute("aria-expanded"), "false");
      const start = await page.evaluate(() => window.folderStart);
      const end = (await group.boundingBox()).y;
      assert.ok(Math.abs(end - start) < 3, `Folder jumped from ${start} to ${end}`);
      await group.tap();
      await settle();
    }
    await scroll.evaluate(el => el.scrollTop = el.scrollHeight);
    await row(5000).waitFor();
    await assertWindow();
    assert.equal(await row(5000).locator(".work-detail-track-number").textContent(), "5000");
    await row(5000).locator(".mobile-track-more").tap();
    await page.getByRole("button", { name: "下一首播放" }).tap();
    assert.deepEqual(await page.evaluate(() => window.events.at(-1)), ["audio-4999","next"]);
    await row(5000).locator(".work-detail-track-row").press("Home");
    await page.waitForFunction(() => document.activeElement.closest("[data-index]")?.dataset.index === "0");
  }
  await page.setViewportSize({ width: 834, height: 1194 });
  await page.evaluate(() => window.draw(8));
  await scroll.evaluate(el => Promise.all(el.querySelector(".work-detail").getAnimations().map(a => a.finished)));
  await verifyHold("加入队列末尾", "end");
  await touch.detach();
  await row(3).locator(".mobile-track-more").tap();
  await page.getByRole("button", { name: "取消" }).tap();
  await page.evaluate(() => window.draw(5, 30, false));
  assert.equal(await page.locator(".mobile-track-more").count(), 0);
  assert.equal(await page.locator(".work-detail-track-row").count(), 30);
  assert.deepEqual(errors, []);
  console.log("Passed detail windowing, global track numbers, disclosure, focus, long press, enqueue and desktop isolation.");
} finally {
  await browser.close();
}
