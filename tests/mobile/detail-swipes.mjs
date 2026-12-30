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
      platform: mac ? "darwin" : !mobile ? "win32" : location.pathname.endsWith("/android") ? "android" : "ios" };
    if (mac) window.routeSwipe = gallerySwipeRouter();
    const file = (path, type, url = path) => ({ type, path, relativePath: path, url });
    const tracks = ["清晨的站台", "穿过松林", "海边的小路", "渔船归港", "屋檐下的雨声", "灯塔亮起时",
      "傍晚的集市", "栈桥上的晚风", "星空下的海湾", "末班渡轮", "潮声渐远", "回家"]
      .map((name, i) => ({ ...file(name + ".wav", "audio"), durationMs: 185000 + i * 13000 }));
    if (window.dlsitePlayer.platform === "android") {
      for (let i = 0; i < 120; i++) tracks.push(file("沿途录音 " + i + ".wav", "audio"));
    }
    const work = { id: "coast", sourceType: "local", title: "沿海慢车 · 从清晨到日落", creator: "海岸录音室",
      language: "zh", workKind: "folder", audioCount: tracks.length, videoCount: 0, imageCount: 2, coverPath: cover,
      metadataJson: { genres: ["自然声", "旅行", "海浪"] },
      mediaFiles: [...tracks, file("封面.png", "image", cover), file("插图.png", "image", illustration)],
      subtitleFiles: [file("清晨的站台.lrc", "subtitle"), file("穿过松林.lrc", "subtitle")] };
    window.actions = [];
    const action = name => () => window.actions.push(name);
    function Fixture() {
      const [open, setOpen] = useState(true);
      const close = () => { setOpen(false); return true; };
      const dismiss = useMobileBack(mobile, close);
      const catalog = <button onClick={() => setOpen(true)}>查看作品</button>;
      const detail = open && <WorkDetail work={work} activeAudio={tracks[0]} onBack={() => dismiss(close)}
        onSelectMedia={action("play")} onSelectSubtitle={action("subtitle")} onRefreshFiles={action("refresh")}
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
  // AppKit reports cumulative displacement. Crossing the cover must not change the owner.
  await pan([content, 36, "start"]);
  assert.ok(Math.abs((await strip.boundingBox()).x - initial.x + 36) < 1);
  await pan([cover, 270, "move"]);
  assert.ok(Math.abs((await strip.boundingBox()).x - initial.x + 270) < 1);
  assert.ok(Math.abs((await marker.boundingBox()).x - left - step * 270 / initial.width) < 1);
  assert.ok((await page.locator(".work-detail-image-grid").boundingBox()).x < page.viewportSize().width);
  assert.equal(await page.locator(".gallery-reel[data-moving], [data-departing]").count(), 0);
  await pan([cover, 270, "cancel"]);
  await check("音轨");
  assert.equal((await strip.boundingBox()).x, initial.x);
  assert.equal((await marker.boundingBox()).x, left);

  await pan(...stroke(content, 180, cover));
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
}

async function exercise(browser, name, width, height) {
  const mobile = name !== "desktop" && name !== "mac";
  const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: name !== "mac", colorScheme: "dark" });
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
  const check = async label => {
    await settle();
    assert.deepEqual(errors, []);
    assert.deepEqual(await page.evaluate(() => window.actions), [], name + " accidental tap");
    assert.equal(await page.getByRole("dialog").count(), 0);
    const selected = await page.getByRole("tab", { selected: true }).allTextContents();
    assert.deepEqual(selected.map(text => text.replace(/[\d\s]+$/, "")), label ? [label] : [], name);
    if (!label) assert.ok(await page.getByText("查看作品").isVisible(), name + " failed to return");
  };
  const panel = '[role="tabpanel"]:visible';
  await page.locator(".work-detail-cover[data-ready]").waitFor();
  await check("音轨");
  if (name === "mac") {
    await trackpad(page, check, panel);
    await page.close();
    console.log("Passed detail swipes on mac");
    return;
  }
  const session = await page.context().newCDPSession(page);
  const send = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });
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
  const drag = async distance => {
    await send("touchStart", point);
    await send("touchMove", { ...point, x: point.x + distance / 2 });
    await send("touchMove", { ...point, x: point.x + distance });
  };
  // Transitions are interactive and reversible. The player stays put.
  await drag(-Math.round(width * .38));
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
  }
  for (const label of ["字幕", "图片", "音轨", null]) {
    await swipe(panel, 170);
    await check(label);
  }
  const reopen = async () => {
    await page.getByText("查看作品").tap();
    await check("音轨");
  };
  await reopen();
  await page.getByRole("tab", { name: /字幕/ }).tap();
  await check("字幕");
  await swipe(".work-detail-stage-title h1", 170);
  await check(null);
  await reopen();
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
} finally {
  await browser.close();
}
