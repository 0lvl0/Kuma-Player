// Run with node tests/mobile/player-gestures.mjs and an installed Playwright Chromium.
// Drive real touch input rather than dispatching pointer events from JavaScript:
// implicit capture, compatibility clicks and the native scroll surface matter here.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  outdir: "memory", loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: root, loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { createRef } from "react";
    import { MobileNowPlaying } from "./src/renderer/mobile/MobilePlayer";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";
    window.dlsitePlayer = { isTauri: true, isMobile: true };
    const root = createRoot(document.querySelector("#root"));
    const videoRef = createRef();
    const album = length => ({ id: "album", title: "测试图集", mediaFiles: Array.from({ length }, (_, i) => ({
      type: "image", url: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1500"><text x="40" y="80">' + i + '</text></svg>'),
    })) });
    let work = album(6);
    window.largeAlbum = () => { work = album(10000); window.draw(); };
    const queue = ["起点", "林间", "海边"].map(relativePath => ({relativePath, path: relativePath}));
    const lines = ["第一句", "第二句", "第三句"].map((sourceText, i) => ({
      sourceText, startMs: i * 40000 + 1000, endMs: (i + 1) * 40000,
    }));
    const fail = () => { throw Error("Unexpected fallback close or tap"); };
    window.events = [];
    window.seeks = [];
    window.locates = 0;
    window.draw = (mode = 'audio', queueIndex = 0, lyricTime) => {
      const docked = mode === 'dock';
      root.render(<main className="app-shell" data-tauri-shell="true">
        <section className="workspace">
          <MobileNowPlaying key={mode === 'audio' ? 'audio' : 'video'} work={work}
            mediaType={mode === 'audio' ? 'audio' : 'video'} mediaUrl="local" videoDocked={docked}
            videoRef={videoRef} trackName="测试轨道" currentTimeSeconds={lyricTime ?? 10} durationSeconds={120}
            onSeekTo={seconds => window.seeks.push(seconds)} onLocate={() => window.locates++}
            playing={mode === "keys"} onBack={mode === "keys" ? () => window.events.push("back") : fail}
            onSeekBy={fail} onTogglePlay={fail} onPlayerPull={phase => window.events.push(phase)}
            cues={lyricTime == null ? [] : lines} subtitleTiming={{hideFuture: true}}
            queue={queue} queueIndex={queueIndex} availableSubtitles={[]} subtitleFontScale="medium" />
        </section>
        <span className="player-video-slot" style={{position:"fixed", left:14, bottom:50, width:44, height:44}} />
      </main>);
    };
    window.draw();
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent('<html class="mobile-app"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div></body></html>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  const cdp = await page.context().newCDPSession(page);
  const send = (type, x, y) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: x == null ? [] : [{ x, y, id: 1 }],
  });
  const down = (x, y) => send("touchStart", x, y);
  const move = (x, y) => send("touchMove", x, y);
  const up = () => send("touchEnd");
  // A fling can consume the next control tap. Stop these drags before lifting,
  // while preserving fast releases for flick and gesture interruption tests.
  const lift = async () => { await page.waitForTimeout(175); await up(); };
  const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  const phases = () => page.evaluate(() => window.events);
  const last = phase => page.waitForFunction(value => window.events.at(-1) === value, phase);
  const top = () => page.locator(".mobile-player, .mobile-video").evaluate(el => el.getBoundingClientRect().top);
  const left = () => page.locator(".mobile-reel").evaluate(el => el.scrollLeft);
  const player = page.locator(".mobile-player");
  await player.waitFor();
  await player.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const showCover = async () => {
    await page.getByRole("button", { name: "收起播放队列" }).tap();
    await page.locator(".mobile-reading-queue").waitFor({ state: "detached" });
    await page.getByText("暂未识别到字幕").waitFor();
  };
  await showCover();
  const hint = page.locator(".mobile-queue-preview span:last-child");
  const original = await hint.elementHandle();
  await page.evaluate(() => window.draw("audio", 1));
  await page.waitForFunction(() => document.querySelector(".mobile-queue-preview span:last-child")?.textContent.includes("海边"));
  assert.ok(await original.evaluate(node => node.isConnected && node.getAnimations().length === 1),
    "the queue hint should replay on the existing element");

  // The locate button's stretched hit area covers the title. Only its icon
  // is a dedicated control. A drag on the text belongs to the player.
  const locates = () => page.evaluate(() => window.locates);
  const titlePoint = async () => {
    const box = await page.locator(".playing-title-link > h1").boundingBox();
    return [box.x + box.width / 2, box.y + box.height / 2];
  };
  const checkTitle = async () => {
    const [tx, ty] = await titlePoint();
    const before = await locates();
    await page.touchscreen.tap(tx, ty);
    assert.equal(await locates(), before + 1);
    await down(tx, ty);
    await move(tx, ty + 105);
    await frame();
    assert.ok(Math.abs(await top() - 105) < 2, "dragging the title should pull the player");
    await send("touchCancel");
    await last("cancel");
    assert.equal(await top(), 0);
    assert.equal(await locates(), before + 1);
    await page.evaluate(() => { window.events = []; });
  };
  await checkTitle();
  const [tx, ty] = await titlePoint();
  await down(tx, ty);
  await move(tx + 50, ty);
  await move(tx, ty);
  await up();
  // An interruption between press and release can still produce a browser click.
  await down(tx, ty);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await up();
  assert.equal(await locates(), 1);
  const locate = page.locator(".playing-title-link > button");
  const icon = await locate.boundingBox();
  await down(icon.x + icon.width / 2, icon.y + icon.height / 2);
  await move(icon.x + icon.width / 2, icon.y + 130);
  await lift();
  assert.deepEqual(await phases(), []);
  assert.equal(await locates(), 1);
  await locate.tap();
  await locate.press("Enter");
  assert.equal(await locates(), 3);

  // A drag starts at the playback clock regardless of where the finger lands.
  const slider = page.getByRole("slider", { name: "播放进度" });
  const seeks = () => page.evaluate(() => window.seeks);
  const preview = async (seconds, speed) => {
    await frame();
    const value = Number(await slider.inputValue());
    assert.ok(Math.abs(value - seconds) < .5, "expected preview at " + seconds + ", got " + value);
    const label = await page.locator(".mobile-scrub-position").textContent();
    if (speed) assert.ok(label.includes(speed), "expected " + speed + " in " + label);
    else assert.equal(label, await slider.getAttribute("aria-valuetext"));
  };
  const bar = await slider.boundingBox();
  const x = fraction => bar.x + bar.width * fraction;
  const y = bar.y + bar.height / 2;
  await down(x(.4), y);
  await preview(10);
  await move(x(.4) + 3, y - 30);
  await preview(10);
  await move(x(.6), y - 45);
  await preview(34);
  await move(x(.5), y + 40);
  await preview(22);
  assert.deepEqual(await seeks(), []);
  await up();
  assert.deepEqual((await seeks()).map(Math.round), [22]);

  // Switching speeds alone must never turn into a tap, even back at the starting point.
  await down(x(.9), y);
  await move(x(.9), y - 80);
  await preview(10, "2×");
  await move(x(.9), y + 80);
  await preview(10, "0.25×");
  await move(x(.9), y);
  await up();
  assert.deepEqual((await seeks()).map(Math.round), [22]);
  assert.equal(await slider.inputValue(), "10");
  assert.equal(await page.locator(".mobile-scrub-position").count(), 0);
  // A quick tap still seeks to the absolute position on release.
  await down(x(.5), y);
  await up();
  assert.deepEqual((await seeks()).map(Math.round), [22, 60]);

  // Moving up speeds up scrubbing and moving down slows it, without time jumps.
  await down(x(.5), y);
  await move(x(.5), y - 80);
  await preview(10, "2×");
  await move(x(.6), y - 80);
  await preview(34, "2×");
  await move(x(.6), y + 80);
  await preview(34, "0.25×");
  await move(x(.7), y + 80);
  await preview(37, "0.25×");
  await move(x(.7), y);
  await preview(37);
  await move(x(.6), y);
  await preview(25);
  await send("touchCancel");
  assert.equal(await slider.inputValue(), "10");
  assert.equal(await page.locator(".mobile-scrub-position").count(), 0);
  assert.deepEqual((await seeks()).map(Math.round), [22, 60]);

  // Start mostly horizontal. A later downward drift must never start a pull.
  // Count the flicks before and after the wrap point separately. A whole
  // gallery's worth of dropped input must not yield a false positive.
  for (const [flicks, expected] of [[5, 6], [2, 2]]) {
    for (let i = 0; i < flicks; i++) {
      await down(300, 206);
      await move(265, i ? 254 : 231);
      await move(180, 335);
      await move(120, 474);
      await up();
    }
    await page.waitForSelector(".mobile-reel[data-panning]", { state: "detached" });
    assert.equal(await page.locator(".mobile-pages [aria-current]").getAttribute("aria-label"), "查看第 " + expected + " 张图片");
  }
  assert.equal(await page.locator(".mobile-art-viewer").count(), 0);
  assert.deepEqual(await phases(), []);
  const aligned = await left();

  // A vertical lock must follow the entire stroke even when it arcs sideways.
  await down(230, 155);
  await move(228, 199);
  await move(48, 268);
  await move(70, 655);
  await frame();
  assert.ok(Math.abs(await top() - 500) < 2, "finger and player diverged");
  assert.equal(await left(), aligned);
  await move(210, 183);
  await up();
  await last("cancel");
  assert.equal(await top(), 0);
  assert.deepEqual(await phases(), ["start", "cancel"]);

  // Interrupt a return animation, then cancel the second contact.
  await down(185, 170);
  await move(185, 210);
  await up();
  await down(185, 210);
  await move(185, 292);
  await frame();
  assert.ok(await top() >= 82 && await top() <= 122);
  await send("touchCancel");
  await last("cancel");
  assert.equal(await top(), 0);

  // Delay the actual shell commit. The player must stay below the viewport
  // even if React doesn't flush the new page in the same animation frame.
  await down(tx, ty);
  await move(tx, ty + 60);
  await move(tx, ty + 410);
  await lift();
  await last("commit");
  await frame();
  assert.ok(await top() >= 844);
  assert.deepEqual((await phases()).slice(-2), ["start", "commit"]);
  assert.equal(await locates(), 3);

  await page.evaluate(() => { window.events = []; window.draw("video"); });
  const video = await page.waitForSelector("video");
  await page.getByRole("button", { name: "旋转视频" }).tap();
  await page.locator('.now-playing-video-stage[data-video-turn="landscape"]').waitFor();
  const rotated = await slider.boundingBox();
  assert.ok(rotated.height > rotated.width);
  const center = rotated.x + rotated.width / 2;
  await down(center, rotated.y + rotated.height * .25);
  await preview(10);
  await move(center, rotated.y + rotated.height * .75);
  await preview(70);
  await lift();
  assert.deepEqual((await seeks()).map(Math.round), [22, 60, 70]);
  await page.getByRole("button", { name: "恢复屏幕方向" }).tap();
  await page.locator(".now-playing-video-stage:not([data-video-turn])").waitFor();
  await checkTitle();
  await down(171, 246);
  await move(170, 312);
  await move(185, 645);
  await frame();
  assert.ok(Math.abs(await top() - 399) < 2);
  await lift();
  await last("commit");
  assert.ok(await top() >= 844);
  await page.evaluate(() => window.draw("dock"));
  await page.waitForSelector(".player-video-dock");
  assert.equal(await video.evaluate(el => el === document.querySelector("video")), true);
  const dock = page.locator(".player-video-dock");
  assert.equal(await dock.evaluate(el => el.getAnimations().length), 0);
  assert.equal(await top(), 750);

  // The physical track stays the same size while distant slide nodes are
  // discarded. Exercise wrap, interrupted flicks, rotation and fullscreen.
  await page.evaluate(() => window.largeAlbum());
  await showCover();
  const checkSlide = async n => {
    await page.waitForFunction(pageNumber => {
      const reel = document.querySelector(".mobile-reel");
      const slide = reel?.querySelector(".mobile-slide[data-current=true]");
      const text = document.querySelector(".mobile-pages span, .mobile-art-viewer output")?.textContent;
      return slide?.querySelector("img[data-ready]") && !reel.hasAttribute("data-panning")
        && Math.abs(reel.scrollLeft - slide.offsetLeft) < 1.5 && text === pageNumber + " / 10000";
    }, n);
    assert.ok(await page.locator(".mobile-slide").count() <= 15);
  };
  await checkSlide(1);
  await player.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  const width = await page.locator(".mobile-reel").evaluate(reel => reel.scrollWidth);
  await down(70, 206);
  await move(225, 246);
  await up();
  await checkSlide(10000);
  for (let i = 0; i < 12; i++) {
    await down(300, 206);
    await move(230, 223);
    await move(80, 268);
    if (i === 11) await lift();
    else await up();
  }
  await checkSlide(12);
  assert.equal(await page.locator(".mobile-reel").evaluate(reel => reel.scrollWidth), width);
  await page.setViewportSize({width: 834, height: 1194});
  await page.locator(".mobile-player[data-tablet]").waitFor();
  await checkTitle();
  await checkSlide(12);
  const viewer = page.locator(".mobile-art-viewer");
  const openPhoto = async n => {
    await page.getByRole("button", { name: "全屏查看图片" }).tap();
    await viewer.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
    await checkSlide(n);
  };
  await openPhoto(12);
  const photo = page.locator(".mobile-art-viewer .mobile-slide[data-current=true] img");
  const fit = await photo.boundingBox();
  const doubleTap = async () => {
    await page.touchscreen.tap(417, 597);
    await page.touchscreen.tap(417, 597);
  };
  await doubleTap();
  assert.ok(Math.abs((await photo.boundingBox()).width - 1600) < 1);
  await down(580, 590);
  await move(170, 830);
  await lift();
  await checkSlide(12);
  const dragged = await photo.boundingBox();
  assert.ok(dragged.x < -700 && dragged.y < -50, "pan stays within the painted edges of a letterboxed image");
  await doubleTap();
  assert.deepEqual(await photo.boundingBox(), fit);

  // The player can capture finger one before finger two reaches the screen.
  await down(330, 590);
  await move(280, 590);
  await frame();
  const pinch = (type, a, b) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: [{ id: 1, x: a, y: 590 }, { id: 2, x: b, y: 590 }],
  });
  await pinch("touchStart", 280, 554);
  await pinch("touchMove", 143, 691);
  await up();
  await checkSlide(12);
  assert.ok(Math.abs((await photo.boundingBox()).width - fit.width * 2) < 2);
  const zoomed = await photo.boundingBox();
  await down(417, 590);
  await move(417, 320);
  await lift();
  assert.ok((await photo.boundingBox()).y < zoomed.y - 100, "vertical drag pans the zoomed photo");
  await doubleTap();
  assert.deepEqual(await photo.boundingBox(), fit);
  await down(670, 590);
  await move(450, 590);
  await move(160, 590);
  await lift();
  await checkSlide(13);
  await doubleTap();
  await page.getByRole("button", { name: "关闭图片查看" }).click();

  // Swipe only the fullscreen photo. The player must stay put on the selected page.
  const backAtCover = async () => {
    await viewer.waitFor({ state: "detached" });
    await checkSlide(13);
    assert.equal(await top(), 0);
    assert.deepEqual(await phases(), []);
  };
  for (const [width, height] of [[834, 1194], [1194, 834], [844, 390], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await checkSlide(13);
    const cx = width / 2, cy = height / 2;
    for (const direction of [-1, 1]) {
      await openPhoto(13);
      const origin = await photo.boundingBox();
      await down(cx, cy);
      await move(cx, cy + direction * 42);
      const dy = direction * Math.round(height * .31);
      await move(cx + 8, cy + dy);
      await frame();
      const box = await photo.boundingBox();
      assert.ok(Math.abs(box.y - origin.y + (box.height - origin.height) / 2 - dy) < 3, "photo follows vertical movement");
      assert.ok(box.width < origin.width && box.width > origin.width * .7, "photo shrinks slightly during drag");
      await lift();
      await backAtCover();
    }
  }
  await page.locator(".mobile-player:not([data-tablet])").waitFor();
  await openPhoto(13);
  const resting = await photo.boundingBox();
  await down(195, 420);
  await move(195, 448);
  await frame();
  assert.ok((await photo.boundingBox()).y > resting.y + 15);
  await up();
  await page.waitForFunction(() => {
    const box = document.querySelector(".mobile-art-viewer .mobile-reel")?.getBoundingClientRect();
    return box && Math.abs(box.top) < .1 && Math.abs(box.width - innerWidth) < .1;
  });
  await page.touchscreen.tap(195, 420);
  await backAtCover();
  assert.ok((await page.locator(".mobile-slide[data-current=true] img").boundingBox()).width <= 390);

  // The blurred first line occupies its reading position before playback reaches it.
  await page.evaluate(() => window.draw("audio", 0, 0));
  await page.getByLabel("展开同步字幕").tap();
  await page.waitForSelector(".mobile-player[data-cc-motion]", { state: "detached" });
  const intro = page.locator(".mobile-lyrics .subtitle-preview");
  const first = await intro.boundingBox();
  assert.ok(await intro.evaluate(el => !el.parentElement.textContent && getComputedStyle(el.firstChild).filter.includes("blur")));
  await page.evaluate(() => window.draw("audio", 0, 10));
  const revealed = await page.locator(".mobile-lyrics button[aria-current]").boundingBox();
  assert.ok(Math.abs(first.y - revealed.y) < 1);

  // Releasing a scrub within the current cue must not blur it a second time.
  const line = page.locator(".mobile-lyrics button[aria-current] .mobile-lyric-body");
  const revealing = () => line.evaluate(el => el.getAnimations().some(a => a.animationName === "subtitle-reveal"));
  await line.waitFor();
  await line.evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  await down(x(.4), y);
  await move(x(.6), y);
  await preview(34);
  assert.equal(await revealing(), false);
  await up();
  await frame();
  assert.equal(await revealing(), false, "the scrubbed cue should stay clear on release");
  await page.evaluate(() => window.draw("audio", 0, 41));
  await line.filter({ hasText: "第二句" }).waitFor();
  assert.equal(await revealing(), true, "the next cue should still fade in");

  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.evaluate(() => window.draw("audio", 0, 81));
  await line.filter({ hasText: "第三句" }).waitFor();
  assert.equal(await revealing(), false);
  await page.evaluate(() => { window.events = []; window.draw(); });
  assert.equal(await hint.evaluate(el => el.getAnimations().length), 0);
  await player.waitFor();
  await down(180, 150);
  await move(180, 350);
  await up();
  assert.deepEqual(await phases(), ["start", "commit"]);
  assert.equal(await player.evaluate(el => el.getAnimations().length), 0);

  // A hardware keyboard must be able to operate the player after the
  // touch-only controls have gone idle, including without a focused control.
  await page.clock.install();
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.evaluate(() => { window.events = []; window.draw("keys"); });
  const stage = page.locator(".mobile-video .now-playing-video-stage");
  const back = stage.getByRole("button", { name: "返回", exact: true });
  await back.waitFor();
  await page.keyboard.press("Tab");
  await page.clock.fastForward(3500);
  assert.ok(await back.evaluate(el => el === document.activeElement));
  await page.getByRole("button", { name: "旋转视频" }).tap();
  await page.clock.fastForward(3500);
  assert.equal(await stage.getAttribute("data-controls-visible"), "false", "Touch must still allow auto-hide");
  await page.waitForFunction(() => document.activeElement === document.body);
  await page.keyboard.press("Shift+Tab");
  await back.waitFor();
  assert.ok(await back.evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");
  assert.deepEqual(await phases(), ["back"]);
  await page.getByRole("button", { name: "恢复屏幕方向" }).tap();
  await page.clock.fastForward(3500);
  assert.equal(await stage.getAttribute("data-controls-visible"), "false");
  await page.waitForFunction(() => document.activeElement === document.body);
  await page.keyboard.press("Escape");
  assert.deepEqual(await phases(), ["back", "back"]);
  // Only plain keyboard entry into the idle player should claim Tab.
  await page.evaluate(() => {
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    document.body.append(modal);
  });
  const tabHandled = (ctrlKey = false) => page.evaluate(ctrlKey =>
    !document.body.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Tab", bubbles: true, cancelable: true, ctrlKey,
    })), ctrlKey);
  assert.equal(await tabHandled(), false, "let a modal keep Tab navigation");
  await page.locator('[aria-modal="true"]').evaluate(el => el.remove());
  assert.equal(await tabHandled(true), false, "let the host keep Ctrl+Tab");
  assert.equal(await stage.getAttribute("data-controls-visible"), "false");
  await page.keyboard.press("Tab");
  assert.ok(await back.evaluate(el => el === document.activeElement));
  for (const key of ["Tab", "Shift+Tab"]) {
    await page.touchscreen.tap(512, 384);
    await page.clock.fastForward(450);
    assert.equal(await stage.getAttribute("data-controls-visible"), "false");
    await page.keyboard.press(key);
    assert.ok(await back.evaluate(el => el === document.activeElement));
  }
  assert.deepEqual(errors, []);
  console.log("Passed: title taps and pulls, touch scrubbing, rotated video, diagonal and repeated paging, fullscreen photo gestures, long pull, reversal, cancellation, handoff, video dock, reduced motion.");
} finally {
  await browser.close();
}
