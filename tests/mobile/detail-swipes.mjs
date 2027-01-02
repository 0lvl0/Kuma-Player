// node tests/mobile/detail-swipes.mjs — real touch events and AppKit pan samples, no media service.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { useRef, useState } from "react";
    import { AppShell } from "./src/renderer/components/AppShell";
    import { WorkDetail } from "./src/renderer/components/WorkDetail";
    import { DetailCollectionButton } from "./src/renderer/components/DetailCollectionButton";
    import { PlayerBar } from "./src/renderer/components/PlayerBar";
    import { MobileMini } from "./src/renderer/mobile/MobileMini";
    import { DesktopPages, MobilePages } from "./src/renderer/mobile/MobilePages";
    import { useMobileBack } from "./src/renderer/mobile/useMobileBack";
    import { gallerySwipeRouter } from "./src/renderer/hooks/reelGesture";
    import cover from "./build/icon-source.png";
    import illustration from "./build/icon-dark.png";
    import "./src/renderer/mobile/player.css";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";

    const mobile = document.documentElement.classList.contains("mobile-app");
    const mac = location.pathname.endsWith("/mac");
    window.dlsitePlayer = { isTauri: true, isMobile: mobile,
      platform: mac ? "darwin" : !mobile ? "win32" : location.pathname.includes("/android") ? "android" : "ios" };
    if (mac) window.routeSwipe = gallerySwipeRouter();
    const file = (path, type, url = path) => ({ type, path, relativePath: path, url });
    const tracks = ["清晨的站台", "穿过松林", "海边的小路", "渔船归港", "屋檐下的雨声", "灯塔亮起时",
      "傍晚的集市", "栈桥上的晚风", "星空下的海湾", "末班渡轮", "潮声渐远", "回家"]
      .map((name, i) => ({ ...file((i + 1) + " " + name + ".wav", "audio"), durationMs: 185000 + i * 13000 }));
    const images = [file("封面.png", "image", cover), file("插图.png", "image", illustration)];
    for (let i = images.length; i < 5; i++) images.push(file("海岸 " + i + ".png", "image", cover));
    if (location.pathname.endsWith("/phone")) {
      for (let i = tracks.length; i < 40; i++) tracks.push(file("沿途录音 " + i + ".wav", "audio"));
    } else if (window.dlsitePlayer.platform === "android") {
      for (let i = 0; i < 120; i++) tracks.push(file("沿途录音 " + i + ".wav", "audio"));
    }
    const work = { id: "coast", sourceType: "local", title: "沿海慢车 · 从清晨到日落", creator: "海岸录音室",
      language: "zh", workKind: "folder", audioCount: tracks.length, videoCount: 0, imageCount: images.length, coverPath: cover,
      metadataJson: { genres: location.pathname.endsWith("/ipad")
        ? Array.from({ length: 24 }, (_, i) => "海浪 " + (i + 1)) : ["自然声", "旅行", "海浪"] },
      mediaFiles: [...tracks, ...images],
      subtitleFiles: [file("清晨的站台.lrc", "subtitle"), file("穿过松林.lrc", "subtitle")] };
    const album = { ...work, id: "album", imageCount: 130,
      mediaFiles: [...tracks, ...Array.from({ length: 130 }, (_, i) => file("海岸 " + i + ".png", "image", cover))] };
    const folders = { ...work, id: "folders", audioCount: 97, imageCount: 0, subtitleFiles: [],
      mediaFiles: Array.from({ length: 97 }, (_, i) => file("海岸/沿途/原声/录音 " + i + ".wav", "audio")) };
    window.actions = [];
    const action = name => () => window.actions.push(name);
    function Fixture() {
      const [open, setOpen] = useState(true);
      const close = () => { setOpen(false); return true; };
      const dismiss = useMobileBack(mobile, close);
      const catalog = <button onClick={() => setOpen(true)}>查看作品</button>;
      const detail = open && <WorkDetail work={window.longGallery ? album : window.nested ? folders : work}
        activeAudio={window.nested ? null : tracks[window.locateTrack ?? 0]} onBack={() => dismiss(close)}
        locate={window.locateTrack != null ? { fromFiles: false } : undefined}
        onSelectMedia={file => window.actions.push(file.path)} onSelectSubtitle={action("subtitle")} onRefreshFiles={action("refresh")}
        collectionAction={<DetailCollectionButton work={work} collections={[]} onAdd={action("add")} />} />;
      const info = { currentMediaType: "audio", workTitle: work.title, coverPath: cover, trackName: tracks[0].path,
        audioRef: useRef(null), videoRef: useRef(null), onOpenNowPlaying: action("player") };
      const player = mobile ? <MobileMini {...info} currentMediaUrl={tracks[0].url} currentTime={82} durationSeconds={185}
        playing canNext togglePlay={action("toggle")} onNext={action("next")} onStop={action("stop")} /> : <PlayerBar {...info} />;
      return <AppShell activeView="recent" showVoiceComics player={player} onNavigate={action("navigate")} onEnqueue={action("queue")}>
        {mobile ? <MobilePages view="recent" catalog={catalog} detail={detail} preview={false} playerOpen={false} />
          : <DesktopPages catalog={catalog} detail={detail} playerOpen={false} />}
      </AppShell>;
    }
    createRoot(document.getElementById("root")).render(<Fixture />);
  ` },
});

async function partiallyScroll(page) {
  const stack = page.locator(".detail-stack");
  const position = () => stack.evaluate(el => [el.scrollTop, el.querySelector('[role="tablist"]').getBoundingClientRect().top]);
  await stack.evaluate(el => el.scrollTop = 240);
  const start = await position();
  assert.equal(start[0], 240);
  assert.ok(start[1] > 100, "The header must still be partially visible");
  return async () => assert.deepEqual(await position(), start, "Detail jumped while changing tabs");
}

async function clickTabs(page, check) {
  // Jump across two intermediate tabs. Only the requested pane slides in,
  // and the underline travels the entire gap on the same animation clock.
  for (const label of ["文件", "音轨"]) {
    const frames = await page.getByRole("tab", { name: new RegExp(label) }).evaluate(async button => {
      const strip = document.querySelector(".work-detail-strip");
      const marker = document.querySelector(".work-detail-tab-marker");
      const start = strip.getBoundingClientRect().left;
      const origin = marker.getBoundingClientRect().left;
      const gap = button.getBoundingClientRect().left - marker.parentElement.getBoundingClientRect().left;
      const frames = [];
      button.click();
      while (strip.hasAttribute("data-turning") && frames.length < 150) {
        const pane = strip.querySelector("[inert]:not([hidden]).work-detail-tab-panel");
        const offset = (start - strip.getBoundingClientRect().left) * Math.sign(gap);
        frames.push([offset / strip.offsetWidth, (marker.getBoundingClientRect().left - origin) / gap,
          (pane.getBoundingClientRect().left - start) * Math.sign(gap) / strip.offsetWidth]);
        await new Promise(requestAnimationFrame);
      }
      return frames;
    });
    assert.ok(frames.some(([x]) => x > .1 && x < .9), "Missing click transition");
    for (const [x, line, next] of frames) {
      assert.ok(Math.abs(line - x) < .01 && Math.abs(next + x - 1) < .01, "Click transition out of sync");
    }
    await check(label);
  }
}

async function trackpad(page, check, panel) {
  assert.equal(await page.evaluate(() => navigator.maxTouchPoints), 0);
  const point = async selector => {
    const { x, y, width, height } = await page.locator(selector).boundingBox();
    return [x + width / 2, y + (selector === panel ? 35 : height / 2)];
  };
  const content = await point(panel);
  const cover = await point(".gallery-reel");
  const bar = await point(".player-bar");
  const pan = (...events) => page.evaluate(events => {
    for (const [[x, y], distance, phase] of events) window.routeSwipe([x, innerHeight - y, distance, phase]);
  }, events);
  const stroke = (start, dx, at = start) => [[start, Math.sign(dx) * 12, "start"], [at, dx, "move"], [at, dx, "end"]];
  await pan(...stroke(bar, -180, content));
  await check("音轨");

  const strip = page.locator(".work-detail-strip");
  const marker = page.locator(".work-detail-tab-marker");
  const initial = await strip.boundingBox();
  const left = (await marker.boundingBox()).x;
  const step = await page.getByRole("tab").evaluateAll(tabs =>
    tabs[1].getBoundingClientRect().left - tabs[0].getBoundingClientRect().left);
  const wheel = (deltaX, deltaY, ctrlKey = false) => page.getByRole("tablist").evaluate((el, options) =>
    !el.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, ...options })),
  { deltaX, deltaY, ctrlKey });
  assert.equal(await wheel(20, 0), false);
  // AppKit reports cumulative displacement. Crossing the cover must not change the owner.
  await pan([content, 36, "start"]);
  assert.equal(await wheel(20, 0), true, "AppKit already owns this horizontal wheel stream");
  assert.equal(await wheel(1, 20), false);
  assert.equal(await wheel(20, 0, true), false);
  assert.ok(Math.abs((await strip.boundingBox()).x - initial.x + 36) < 1);
  // While fingers are still down, the underline must track the list even
  // through a pause and a reversal, without changing the active tab.
  for (const distance of [72, 120, 176, 222, 222, 190, 144, 200, 270]) {
    await pan([cover, distance, "move"]);
    await page.evaluate(() => new Promise(requestAnimationFrame));
    assert.ok(Math.abs((await strip.boundingBox()).x - initial.x + distance) < 1);
    assert.ok(Math.abs((await marker.boundingBox()).x - left - step * distance / initial.width) < 1);
    assert.equal(await page.getByRole("tab", { name: /音轨/, selected: true }).count(), 1);
  }
  if (process.env.DETAIL_SHOT_DIR) await page.screenshot({ path: process.env.DETAIL_SHOT_DIR + "/mac-swipe.png" });
  assert.ok((await page.locator(".work-detail-image-grid").boundingBox()).x < page.viewportSize().width);
  assert.equal(await page.locator(".gallery-reel[data-moving], [data-departing]").count(), 0);
  await pan([cover, 270, "cancel"]);
  assert.equal(await wheel(20, 0), false);
  await check("音轨");
  assert.equal((await strip.boundingBox()).x, initial.x);
  assert.equal((await marker.boundingBox()).x, left);

  // Sample the actual release over several frames. A 180px drag used to
  // jump another ~180px on the first moving frame of the WebKit animation.
  const release = await page.evaluate(async ([x, y]) => {
    const list = document.querySelector(".work-detail-strip");
    const line = document.querySelector(".work-detail-tab-marker");
    const start = list.getBoundingClientRect().left, origin = line.getBoundingClientRect().left;
    const send = (distance, phase) => window.routeSwipe([x, innerHeight - y, distance, phase]);
    for (let i = 1; i <= 18; i++) {
      await new Promise(requestAnimationFrame);
      send(10 * i, i === 1 ? "start" : "move");
    }
    const now = performance.now();
    send(180, "end");
    const frames = [];
    while (list.hasAttribute("data-turning") && performance.now() - now < 750) {
      await new Promise(requestAnimationFrame);
      if (!list.hasAttribute("data-turning")) break;
      frames.push([performance.now() - now, start - list.getBoundingClientRect().left,
        line.getBoundingClientRect().left - origin]);
    }
    return frames;
  }, await point(".work-detail-tabs"));
  assert.ok(release.length >= 3);
  assert.ok(release.some(([ms, x]) => ms > 340 && x < initial.width - 1), "Missing slow release tail");
  let previous = 180;
  for (const [elapsed, position, indicator] of release) {
    assert.ok(position >= previous - 0.5 && position <= initial.width + 1);
    assert.ok(Math.abs(indicator - step * position / initial.width) < 1);
    if (elapsed < 90) assert.ok(position - 180 < 2.6 * elapsed + 5, "Abrupt acceleration on release");
    previous = position;
  }
  assert.equal(await wheel(20, 0), false);
  await check("图片");
  assert.match(await page.locator(".work-detail-cover").getAttribute("alt"), /封面$/);
  await pan(...stroke(cover, 180, content));
  await page.getByAltText(/图片 2$/).waitFor();
  await check("图片");
  await pan(...stroke(content, 180), ...stroke(content, 180));
  await check("文件");
  await pan(...stroke(content, -180));
  await check("字幕");

  // A drag above the tabs always goes back. Below them it does so on the first tab only.
  for (const origin of [await point(".work-detail-stage-title h1"), content]) {
    await pan([origin, -12, "start"], [origin, -180, "move"]);
    assert.ok(await page.locator("[data-revealed]").getByText("查看作品").isVisible());
    await pan([origin, -180, "end"]);
    await check(null);
    await page.getByText("查看作品").click();
    await check("音轨");
  }
  const stable = await partiallyScroll(page);
  await clickTabs(page, check);
  await stable();
  const retargets = await page.evaluate(async () => {
    const tabs = document.querySelectorAll('[role="tab"]');
    const position = () => [".work-detail-tab-marker", ".work-detail-strip"].map(selector =>
      document.querySelector(selector).getBoundingClientRect().left);
    const [, start] = position();
    tabs[3].click();
    while (start - position()[1] < 100 && document.querySelector("[data-turning]")) {
      await new Promise(requestAnimationFrame);
    }
    // Repeat, reverse, resume, and finally choose a third tab.
    return [3, 0, 3, 1].map(index => {
      const before = position();
      tabs[index].click();
      return position().map((x, i) => Math.abs(x - before[i]));
    });
  });
  assert.ok(retargets.flat().every(dx => dx < 1), "Interrupted click jumped to the wrong tab");
  await check("图片");
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.getByRole("tab", { name: /音轨/ }).click();
  assert.equal(await page.locator("[data-turning]").count(), 0);
  await check("音轨");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const [distance, label] of [[180, "图片"], [-180, "音轨"]]) {
    await pan(...stroke(await point(panel), distance));
    await check(label);
    await stable();
  }
}

async function touchMotion(page, send, point, check) {
  const strip = page.locator(".work-detail-strip");
  await send("touchStart", point);
  // Slow changes and a reversal must not be damped after the axis locks.
  for (const dx of [40, 41, 43, 42, 39, 80, 130, 180]) {
    await send("touchMove", { ...point, x: point.x - dx });
    const offset = await strip.evaluate(el => -parseFloat(el.style.translate));
    assert.ok(Math.abs(offset - dx) < .1, "Tab lagged behind a small touch movement");
  }
  // Seek the WebView's actual animations on the same timeline. The display
  // may sample them at any rate, independent of how many curve segments exist.
  await page.evaluate(() => window.addEventListener("touchend", () => {
    window.turnAnimations = [".work-detail-strip", ".work-detail-tab-marker"].map(selector => {
      const animation = document.querySelector(selector).getAnimations()[0];
      animation.pause();
      return animation;
    });
  }, { once: true }));
  await send("touchEnd");
  const paths = await strip.evaluate(el => {
    const [list, marker] = window.turnAnimations;
    const duration = list.effect.getTiming().duration;
    const tabs = document.querySelectorAll('[role="tab"]');
    const step = tabs[1].getBoundingClientRect().left - tabs[0].getBoundingClientRect().left;
    const paths = [60, 120, 160].map(hz => {
      const positions = [];
      let syncError = 0;
      for (let i = 0; i <= Math.ceil(duration * hz / 1000); i++) {
        list.currentTime = marker.currentTime = Math.min(duration, i * 1000 / hz);
        const x = -parseFloat(getComputedStyle(el).translate);
        const line = new DOMMatrix(getComputedStyle(marker.effect.target).transform).m41;
        syncError = Math.max(syncError, Math.abs(line - step * x / el.offsetWidth));
        positions.push(x);
      }
      return { duration, syncError, positions, width: el.offsetWidth, at100: positions[hz / 10] };
    });
    list.finish();
    marker.finish();
    delete window.turnAnimations;
    return paths;
  });
  for (const { duration, syncError, positions, width, at100 } of paths) {
    assert.ok(duration > 300 && syncError < .1);
    assert.ok(Math.abs(positions[0] - 180) < .1 && Math.abs(positions.at(-1) - width) < .1);
    assert.ok(positions.every((x, i) => !i || x >= positions[i - 1] - .01));
    assert.ok(Math.abs(at100 - paths[0].at100) < .1);
    assert.ok(width - positions[Math.floor(positions.length * .75)] < (width - 180) * .03);
  }
  await check("图片");
}

async function trackFeedback(page, session, send, check) {
  await session.send("DOM.enable");
  await session.send("CSS.enable");
  const { root } = await session.send("DOM.getDocument");
  for (const current of [false, true]) {
    const selector = ".work-detail-track-row" + (current ? "[aria-current]" : ":not([aria-current])");
    const row = page.locator(selector).first();
    const { nodeId } = await session.send("DOM.querySelector", { nodeId: root.nodeId, selector });
    const colors = () => row.evaluate(el => {
      for (const animation of el.getAnimations({ subtree: true })) animation.finish();
      return [el, el.querySelector(".work-detail-track-play")].map(node => {
        const { backgroundColor, color } = getComputedStyle(node);
        return [backgroundColor, color];
      });
    });
    const base = await colors();
    const box = await row.boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    const hover = await colors();
    if (!current) assert.notDeepEqual(hover[0], base[0], "Mouse should highlight the track");
    assert.notDeepEqual(hover[1], base[1], "Mouse should highlight the play icon");
    await send("touchStart", { x, y });
    // WebKit can match both pseudo-classes before the gesture has a direction.
    await session.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover", "active"] });
    assert.deepEqual(await colors(), base, selector + " flashed on touch");
    await send("touchMove", current ? { x, y: y + 40 } : { x: x - 40, y });
    assert.deepEqual(await colors(), base, selector + " flashed during swipe");
    await send("touchCancel");
    await session.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
    await check("音轨");
    await page.mouse.move(x + 2, y);
    assert.deepEqual(await colors(), hover, selector + " lost mouse hover after touch");
    await page.mouse.move(0, 0);
  }
}

async function resizeImages(page, name, reopen, check, settle) {
  const sizes = { desktop: [920, 740], ipad: [700, 1000], phone: [844, 390] };
  if (!sizes[name]) return;
  const original = page.viewportSize();
  const [width, height] = sizes[name];
  await page.evaluate(() => window.longGallery = true);
  await reopen();
  await page.getByRole("tab", { name: /图片/ }).tap();
  await check("图片");
  const stack = page.locator(".detail-stack");
  const anchor = title => stack.evaluate((el, title) => {
    const edge = el.querySelector('[role="tablist"]').getBoundingClientRect().bottom;
    const cards = [...el.querySelectorAll(".work-detail-image-card")];
    const card = cards.find(c => title ? c.title === title : c.getBoundingClientRect().bottom > edge);
    const rect = card.getBoundingClientRect();
    return { title: card.title, fraction: (edge - rect.top) / rect.height };
  }, title);
  await stack.evaluate(el => el.scrollTop = 4300);
  await settle();
  const before = await anchor();
  await page.setViewportSize({ width, height });
  await settle();
  assert.ok(Math.abs((await anchor(before.title)).fraction - before.fraction) < 0.01, name + " lost the image");
  await page.setViewportSize(original);
  await settle();
  assert.ok(Math.abs(await stack.evaluate(el => el.scrollTop) - 4300) <= 1, name + " drifted on return");
  await page.locator(".work-detail-back").tap();
  await check(null);
  await page.evaluate(() => window.longGallery = false);
}

async function resizeTags(page, settle) {
  const original = page.viewportSize();
  const list = page.locator(".work-detail-chip-list");
  const more = list.locator(".work-detail-more-tags");
  const tags = list.locator(".metadata-chip:not(.work-detail-more-tags)");
  const fits = async () => {
    await settle();
    assert.equal(await more.count(), 0);
    assert.equal(await tags.count(), 24);
    const cover = await page.locator(".work-detail-cover-frame").boundingBox();
    const box = await list.boundingBox();
    assert.ok(box.y + box.height <= cover.y + cover.height + 1);
  };
  await fits();
  await page.setViewportSize({ width: 768, height: 1024 });
  await more.waitFor();
  await settle();
  const visible = await tags.count();
  assert.ok(visible >= 8 && visible < 24);
  assert.equal(await more.innerText(), "+" + (24 - visible));
  await more.tap();
  assert.equal(await tags.count(), 24);
  assert.equal(await more.innerText(), "收起");
  await more.tap();
  assert.equal(await tags.count(), visible);
  await page.setViewportSize(original);
  await more.waitFor({ state: "hidden" });
  await fits();
}

async function resizeWithDraft(page, settle) {
  const original = page.viewportSize();
  const trigger = page.locator(".work-detail-collection-button");
  await trigger.focus();
  await trigger.press("Enter");
  const input = page.getByRole("textbox", { name: "新列表名称" });
  await input.fill("夜间散步");
  // With the iPad keyboard up, rotating back to landscape can leave the
  // layout viewport full height even though the usable area has shrunk.
  for (const [width, height, usable, pan] of [[1366, 1024, 527, 300], [1024, 1366, 963, 0], [1366, 1024, 527, 0]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(([h, offset]) => {
      // WebKit can already have panned the fixed layer when the keyboard opens.
      document.querySelector(".dialog-overlay").style.translate = "0 " + -offset + "px";
      Object.defineProperty(visualViewport, "offsetTop", { configurable: true, value: offset });
      Object.defineProperty(visualViewport, "height", { configurable: true, value: h });
      visualViewport.dispatchEvent(new Event("resize"));
    }, [usable, pan]);
    await settle();
    const field = await input.boundingBox();
    assert.ok(field.y >= 0 && field.y + field.height <= usable, "Keyboard covers playlist name");
    assert.equal(await input.inputValue(), "夜间散步");
  }
  await page.evaluate(() => {
    document.querySelector(".dialog-overlay").style.removeProperty("translate");
    delete visualViewport.offsetTop;
    delete visualViewport.height;
    visualViewport.dispatchEvent(new Event("resize"));
  });
  for (const viewport of [{ width: 700, height: 768 }, { width: 844, height: 420 }, original]) {
    await page.setViewportSize(viewport);
    await settle();
    assert.equal(await input.inputValue(), "夜间散步");
    assert.ok(await input.evaluate(el => el === document.activeElement));
    assert.ok(await input.evaluate(el => parseFloat(getComputedStyle(el).fontSize) >= 16));
    const [byline, actions, tags] = await Promise.all([".work-detail-byline", ".work-detail-actions", ".work-detail-metadata"]
      .map(selector => page.locator(selector).boundingBox()));
    assert.ok(actions.y >= byline.y + byline.height - 1);
    assert.ok(viewport === original ? actions.y >= tags.y + tags.height - 1 : tags.y >= actions.y + actions.height - 1);
    assert.ok(actions.x >= 0 && actions.x + actions.width <= viewport.width);
  }
  await input.press("Escape");
  assert.ok(await trigger.evaluate(el => el === document.activeElement));
}

async function exercise(browser, name, width, height) {
  const mobile = name !== "desktop" && name !== "mac";
  const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: name !== "mac", colorScheme: "dark" });
  // Chromium can still report the Windows host's touch hardware with hasTouch disabled.
  // Only the Mac fixture represents a trackpad with no touch screen.
  if (name === "mac") await page.addInitScript(() => {
    Object.defineProperty(navigator, "maxTouchPoints", { get: () => 0 });
  });
  page.setDefaultTimeout(4000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
  const url = "https://player.invalid/detail/" + name;
  await page.route("**/*", route => route.request().url() !== url ? route.abort() : route.fulfill({
    contentType: "text/html; charset=utf-8", body: `<!doctype html><html lang="zh-CN" class="${mobile ? "mobile-app" : ""}">
      <meta name="viewport" content="width=device-width, initial-scale=1"><title>Kuma Player · 作品详情 · player.invalid</title>
      <body><div id="root"></div></body></html>`,
  }));
  await page.goto(url);
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  assert.equal(page.url(), url);
  assert.match(await page.title(), /作品详情/);
  assert.equal(await page.locator("vite-error-overlay").count(), 0);
  const settle = () => page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    await Promise.all(document.getAnimations().filter(a => a.timeline === document.timeline && a.effect.getTiming().iterations !== Infinity)
      .map(a => a.finished.catch(() => {})));
    await new Promise(requestAnimationFrame);
  });
  const check = async (label, expected = []) => {
    await page.waitForFunction(() => !document.querySelector("[data-departing],[data-turning]"));
    await settle();
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.actions.splice(0)), expected, name + " unexpected action");
    assert.equal(await page.getByRole("dialog").count(), 0);
    const selected = await page.getByRole("tab", { selected: true }).allTextContents();
    assert.deepEqual(selected.map(text => text.replace(/[\d\s]+$/, "")), label ? [label] : [], name);
    if (!label) assert.ok(await page.getByText("查看作品").isVisible(), name + " failed to return");
  };
  const panel = '[role="tabpanel"]:visible';
  await page.locator(".work-detail-cover[data-ready]").waitFor();
  await check("音轨");
  if (name === "phone") await clickTabs(page, check);
  if (name === "ipad") {
    await resizeTags(page, settle);
    await resizeWithDraft(page, settle);
  }
  if (name === "mac") {
    await trackpad(page, check, panel);
    await page.close();
    console.log("Passed detail swipes on mac");
    return;
  }
  const session = await page.context().newCDPSession(page);
  const send = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
  if (name === "ipad" || name === "desktop") await trackFeedback(page, session, send, check);
  const swipe = async (selector, dx, dy = 0, turn = false) => {
    const box = await page.locator(selector).first().boundingBox();
    assert.ok(box, name + " hidden " + selector);
    const x = box.x + box.width / 2;
    const y = box.y + (selector === panel ? 35 : box.height / 2);
    assert.ok(x + dx > 0 && x + dx < width && y > 0 && y < height, name + " " + selector);
    await send("touchStart", { x, y });
    if (turn) await send("touchMove", { x, y: y + dy });
    for (let i = 1; i <= 6; i++) {
      await send("touchMove", { x: x + dx * i / 6, y: y + dy * (turn ? 1 : i / 6) });
    }
    await send("touchEnd");
  };
  if (process.env.DETAIL_SHOT_DIR) await page.screenshot({ path: process.env.DETAIL_SHOT_DIR + "/" + name + "-tracks.png" });
  for (const selector of mobile ? [".mobile-mini", ".mobile-tabs"] : [".player-bar"]) {
    await swipe(selector, 170);
    await check("音轨");
  }
  await swipe(".gallery-reel", 170);
  await page.getByAltText(/图片 2$/).waitFor();
  await check("音轨");
  const point = await page.locator(panel).evaluate(el => {
    const { x, y, width } = el.getBoundingClientRect();
    return { x: x + width / 2, y: y + 35 };
  });
  if (mobile) {
    await touchMotion(page, send, point, check);
    await swipe(panel, 170);
    await check("音轨");
  }
  if (name === "desktop") {
    // WebView2 delivers one continuous burst including momentum. It should
    // switch one tab even when the total distance spans multiple thresholds.
    await page.mouse.move(point.x, point.y);
    for (const [direction, label] of [[1, "图片"], [-1, "音轨"]]) {
      for (const delta of [12, 85, 140, 75, 54, 23, 7, 2]) await page.mouse.wheel(direction * delta, 0);
      await page.getByRole("tab", { name: new RegExp(label), selected: true }).waitFor();
      await check(label);
    }
  }
  const drag = async distance => {
    await send("touchStart", point);
    await send("touchMove", { ...point, x: point.x + distance / 2 });
    await send("touchMove", { ...point, x: point.x + distance });
  };
  const reopen = async () => {
    await page.getByText("查看作品").tap();
    await check("音轨");
  };
  // Freeze on release, before the next frame. The next input must finish the transition itself.
  const release = async dx => {
    await drag(dx);
    await page.evaluate(() => window.addEventListener("touchend", () => {
      const layer = document.querySelector("[data-turning],[data-departing]");
      const motion = layer.getAnimations().find(a => a.effect.getKeyframes()[0].translate);
      motion.pause();
      motion.currentTime = 0;
    }, { once: true }));
    await send("touchEnd");
  };
  const distance = Math.round(width * .38);
  await release(-distance);
  // After the animation this same spot belongs to a different image.
  const cover = await page.locator(".work-detail-image-card").first().boundingBox();
  await page.touchscreen.tap(cover.x + cover.width / 2, cover.y + 40);
  await check("图片", ["封面.png"]);
  await release(distance);
  const row = page.locator('.work-detail-track-row[data-queue-item="2 穿过松林.wav"]');
  const track = await row.boundingBox();
  await send("touchStart", { x: track.x + track.width * .84, y: track.y + track.height / 2 });
  const sheet = mobile ? page.locator(".mobile-track-actions") : page.getByRole("menu", { name: "音轨操作" });
  await sheet.waitFor();
  await send("touchEnd");
  if (mobile) {
    assert.equal(await sheet.locator("h2").textContent(), "2 穿过松林.wav");
    await sheet.getByRole("button", { name: "取消" }).tap();
  } else {
    await sheet.getByRole("menuitem", { name: "下一首播放" }).waitFor();
    await page.keyboard.press("Escape");
  }
  await check("音轨");
  await release(35);
  const rebound = await row.boundingBox();
  await page.touchscreen.tap(rebound.x + rebound.width / 2, rebound.y + rebound.height / 2);
  await check("音轨", ["2 穿过松林.wav"]);
  if (name === "android") {
    for (const dx of [-distance, -35]) {
      await release(dx);
      assert.equal(await page.evaluate(() => window.dispatchEvent(new Event("kuma:android-back", { cancelable: true }))), false);
      await check(null);
      await reopen();
    }
  }
  // Transitions are interactive and reversible. The player stays put.
  await drag(-distance);
  assert.equal(await page.locator("[data-departing]").count(), 0);
  const neighbour = await page.locator(".work-detail-image-grid").boundingBox();
  assert.ok(neighbour && neighbour.x < width && neighbour.x > point.x);
  if (name === "ipad" && process.env.DETAIL_SHOT_DIR) {
    await page.locator(".work-detail-image-grid img[data-artwork=ready]").nth(1).waitFor();
    await settle();
    await page.screenshot({ path: process.env.DETAIL_SHOT_DIR + "/ipad-swipe.png" });
  }
  await send("touchCancel");
  await check("音轨");
  await drag(170);
  assert.equal(await page.locator("[data-revealed]").count(), 1);
  await send("touchCancel");
  await check("音轨");
  await drag(-170);
  await send("touchEnd");
  await drag(-170);
  await send("touchEnd");
  await check("字幕");
  await page.getByRole("tab", { name: /音轨/ }).tap();
  await check("音轨");
  for (const label of ["图片", "字幕", "文件", "文件"]) {
    await swipe(panel, -170);
    await check(label);
    if (label === "图片" && (name === "ipad" || name === "desktop")) {
      const images = page.locator(".work-detail-image-card");
      const overlay = images.first().locator(".work-detail-image-overlay");
      const opacity = () => overlay.evaluate(el => getComputedStyle(el).opacity);
      await images.first().hover();
      await settle();
      assert.equal(await opacity(), "1");
      // The cursor stays on the first photo while a finger moves the neighbour.
      const next = await images.nth(1).boundingBox();
      const at = { x: next.x + next.width / 2, y: next.y + 40 };
      await send("touchStart", at);
      await settle();
      assert.equal(await opacity(), "0");
      await send("touchMove", { ...at, x: at.x - 46 });
      await send("touchCancel");
      await check("图片");
      assert.equal(await opacity(), "0");
      await page.mouse.move(0, 0);
    }
  }
  for (const label of ["字幕", "图片", "音轨", null]) {
    await swipe(panel, 170);
    await check(label);
  }
  await reopen();
  await page.getByRole("tab", { name: /字幕/ }).tap();
  await check("字幕");
  await swipe(".work-detail-stage-title h1", 170);
  await check(null);
  if (name === "phone" || name === "desktop") {
    await page.evaluate(() => window.nested = true);
    await reopen();
    const stack = page.locator(".detail-stack");
    const firstVisible = () => stack.evaluate(el => {
      const bar = el.querySelector('[role="tablist"]').getBoundingClientRect().bottom;
      const row = [...el.querySelectorAll('[role="tabpanel"] [data-queue-item]')].find(item =>
        item.getBoundingClientRect().top >= bar && item.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom);
      return row && [row.dataset.queueItem, Math.round(row.getBoundingClientRect().top - bar)];
    });
    await stack.evaluate(el => el.scrollTop = 1400);
    await check("音轨");
    // The virtualizer can settle row heights between scrolling and tapping.
    // Compare to the row under the finger at contact, before the turn begins.
    const fileTab = await page.getByRole("tab", { name: /文件/ }).boundingBox();
    await send("touchStart", { x: fileTab.x + fileTab.width / 2, y: fileTab.y + fileTab.height / 2 });
    const track = await firstVisible();
    assert.ok(track);
    await send("touchEnd");
    for (const folder of ["沿途", "原声"]) {
      await page.getByRole("button", { name: "展开文件夹 " + folder }).tap();
    }
    await stack.evaluate(el => el.scrollTop = 2200);
    await check("文件");
    const file = await firstVisible();
    assert.ok(file);
    assert.notEqual(file[0], track[0]);
    await swipe(".detail-stack", 170);
    await check("音轨");
    assert.deepEqual(await firstVisible(), track, name + " lost the track position");
    await drag(-170);
    await settle();
    const preview = page.locator('.work-detail-file-tree [data-queue-item="' + file[0] + '"]');
    assert.ok(Math.abs((await preview.boundingBox()).y - (await page.getByRole("tablist").boundingBox()).y
      - (await page.getByRole("tablist").boundingBox()).height - file[1]) <= 1, name + " jumped in preview");
    await send("touchCancel");
    await check("音轨");
    assert.deepEqual(await firstVisible(), track, name + " moved on cancel");
    await swipe(".detail-stack", -170);
    await check("文件");
    assert.deepEqual(await firstVisible(), file, name + " lost the file position");
    await page.getByRole("tab", { name: /音轨/ }).tap();
    await check("音轨");
    assert.deepEqual(await firstVisible(), track, name + " jumped on tap");
    await page.locator(".work-detail-back").tap();
    await check(null);
    await page.evaluate(() => window.nested = false);
  }
  await resizeImages(page, name, reopen, check, settle);
  if (name === "phone") await page.evaluate(() => window.locateTrack = 28);
  await reopen();
  if (name === "phone" || name === "desktop") {
    const stack = page.locator(".detail-stack");
    if (name === "phone") assert.ok(await stack.evaluate(el => el.scrollTop > 1000), "Initial location was lost");
    const stable = await partiallyScroll(page);
    for (const [dx, label, cancel] of [[-170, "图片"], [170, "图片", true], [170, "音轨"],
      [-170, "图片"], [-170, "字幕"], [170, "图片"], [170, "音轨"]]) {
      await drag(dx);
      await stable();
      await send(cancel ? "touchCancel" : "touchEnd");
      await check(label);
      await stable();
    }
    await stack.evaluate(el => el.scrollTop = 0);
    await settle();
  }
  if (name === "android") {
    const tabs = page.getByRole("tablist");
    await page.locator(".detail-stack").evaluate(el => el.scrollTop = 2400);
    await settle();
    const pinned = (await tabs.boundingBox()).y;
    await swipe(".detail-stack", -170);
    await check("图片");
    assert.ok(Math.abs((await tabs.boundingBox()).y - pinned) < 2, "Pinned tabs jumped");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await swipe(".detail-stack", 170);
    await check("音轨");
    assert.ok(Math.abs((await tabs.boundingBox()).y - pinned) < 2, "Returning to tracks unpinned the tabs");
    assert.equal(await page.locator(".detail-stack").evaluate(el => el.scrollTop), 2400, "Returning to tracks lost the row");
    await page.locator(".detail-stack").evaluate(el => el.scrollTop = 0);
    await settle();
  }
  await swipe(panel, 20, -110);
  await page.waitForFunction(() => document.querySelector(".detail-stack").scrollTop > 30);
  await check("音轨");
  // A vertical start must keep its axis even if the final displacement is horizontal.
  for (const dx of [-170, 170]) {
    await swipe(".detail-stack", dx, 48, true);
    await check("音轨");
  }
  await page.close();
  console.log("Passed detail swipes on " + name);
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  await exercise(browser, "ipad", 1024, 768);
  await exercise(browser, "desktop", 1280, 860);
  await exercise(browser, "mac", 1280, 860);
  await exercise(browser, "phone", 393, 852);
  await exercise(browser, "android", 412, 915);
  await exercise(browser, "android-tablet", 1024, 768);
} finally {
  await browser.close();
}
