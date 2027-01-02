// node tests/mobile/player-overlay.mjs. The workspace is shorter than the
// mobile player. A screenshot of the resting player cannot detect clipping.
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
    import { PlayerBar } from "./src/renderer/components/PlayerBar";
    import { NowPlayingView } from "./src/renderer/components/NowPlayingView";
    import { MobilePages } from "./src/renderer/mobile/MobilePages";
    import { useMobileBack } from "./src/renderer/mobile/useMobileBack";
    import { useNowPlayingQueue } from "./src/renderer/hooks/useNowPlayingQueue";
    import { usePlayerTransition } from "./src/renderer/hooks/usePlayerTransition";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";
    const mobile = document.documentElement.classList.contains("mobile-app");
    window.dlsitePlayer = { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "win32" };
    const queue = ["海边", "夜雨"].map(relativePath => ({ path: relativePath, relativePath }));
    const subtitles = Array.from({length: 80}, (_, i) => ({path: String(i), relativePath: "第 " + (i + 1) + " 话.srt"}));
    function Fixture() {
      const [open, setOpen] = useState(false);
      const [preview, setPreview] = useState(false);
      const [id, change] = useState("album");
      window.changeAlbum = change;
      const toggle = usePlayerTransition(true, value => { setPreview(false); setOpen(value); }, mobile ? setPreview : undefined);
      const pull = phase => { setPreview(phase === "start"); if (phase === "commit") setOpen(false); };
      useMobileBack(mobile, () => { setOpen(false); return true; }, pull);
      const [cues, setCues] = useState([]);
      window.showLyrics = () => setCues([{ startMs: 0, endMs: 120000, sourceText: "雨声" }]);
      const detailQueue = useNowPlayingQueue({ enabled: open, hasLyrics: !!cues.length, queueLength: 2 });
      const props = { audioRef: useRef(null), videoRef: useRef(null), trackName: "海边", queue, queueIndex: 0, detailQueue };
      return <AppShell activeView="recent" playerExpanded={open} playerPreview={preview}
        player={<PlayerBar {...props} currentMediaType="audio" workTitle="测试图集" hideWorkInfo={open && !preview}
          onOpenNowPlaying={() => toggle(true)} onCloseNowPlaying={() => toggle(false)} />}>
        {mobile ? <MobilePages view="recent" catalog={<p>最近播放</p>} playerOpen={open} preview={preview} /> : !open && <p>最近播放</p>}
        {open && <NowPlayingView {...props} work={{id, title: "测试图集", mediaFiles: []}} mediaType="audio"
          onPlayerPull={pull}
          mediaUrl="test" cues={cues} availableSubtitles={subtitles} currentSubtitlePath="67" onSelectSubtitle={() => {}}
          subtitleFontScale="medium" subtitleTiming={{delayMs: 0, saved: true, hideFuture: false}}
          durationSeconds={120} currentTimeSeconds={60} onBack={() => toggle(false)} />}
      </AppShell>;
    }
    createRoot(document.getElementById("root")).render(<Fixture />);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const mobile of [true, false]) {
    const viewport = mobile ? { width: 1366, height: 1024 } : { width: 1180, height: 800 };
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: true });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setContent(`<!doctype html><html class="${mobile ? "mobile-app" : ""}">
      <meta name="viewport" content="width=device-width, initial-scale=1"><body><div id="root"></div></body></html>`);
    const css = bundle.outputFiles.find(f => f.path.endsWith(".css")).text;
    await page.addStyleTag({ content: css.replace(/env\(safe-area-inset-(top|bottom)(,\s*0px)?\)/g,
      (_, side) => side === "top" ? "32px" : "25px") });
    await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
    const open = mobile ? ".mobile-mini-track" : ".player-info";
    const close = mobile ? ".mobile-player-head > button" : ".now-playing-toolbar > button";
    const player = page.locator(mobile ? ".mobile-player" : ".audio-now-playing");
    const audio = await page.waitForSelector("audio", { state: "attached" });
    // A pending initial viewport resize legitimately finishes a sheet transition.
    // Let it run before sampling the opening and closing animation frames.
    await page.locator(open).waitFor();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const idle = () => page.waitForFunction(() => !document.querySelector("[data-player-motion], [data-preview], [data-pulling]"));
    for (const fallback of [false, true]) {
      if (fallback) await page.evaluate(() => { document.startViewTransition = undefined; });
      for (const selector of [open, close]) {
        const proof = await page.evaluate(async selector => {
          const workspace = document.querySelector(".workspace");
          const bar = document.querySelector(".player-bar");
          const boundary = workspace.getBoundingClientRect().bottom;
          const start = document.startViewTransition;
          let transition;
          if (start) document.startViewTransition = update => transition = start.call(document, update);
          document.querySelector(selector).click();
          document.startViewTransition = start;
          if (transition) await transition.ready;
          await new Promise(requestAnimationFrame);
          const sheet = document.querySelector(".mobile-player");
          const stable = () => workspace.getBoundingClientRect().bottom === boundary &&
            bar.getBoundingClientRect().top === boundary && getComputedStyle(workspace).transform === "none";
          if (!sheet) {
            const pages = document.getAnimations().filter(a => a.effect.pseudoElement?.includes("player-page"));
            return stable() && !document.documentElement.classList.contains("mobile-app") &&
              pages.every(a => a.effect.getKeyframes().every(frame => !frame.transform));
          }
          if (getComputedStyle(workspace).viewTransitionName !== "none" || sheet.getAnimations().length !== 1) return false;
          const [motion] = sheet.getAnimations();
          motion.pause();
          const valid = [.1, .5, .9].every(t => {
            motion.currentTime = motion.effect.getTiming().duration * t;
            const rect = sheet.getBoundingClientRect();
            return stable() && Math.abs(rect.height - innerHeight) < .1 && rect.top > 0 && rect.top < innerHeight &&
              sheet.contains(document.elementFromPoint(innerWidth / 2, innerHeight - 1)) &&
              getComputedStyle(document.querySelector(".mobile-page")).visibility === "visible";
          });
          motion.play();
          return valid;
        }, selector);
        assert.ok(proof, selector + " lost the bottom edge or moved the transport");
        await idle();
        assert.equal(await player.count(), Number(selector === open));
        assert.ok(await audio.evaluate(node => node === document.querySelector("audio")));
      }
    }
    if (mobile) {
      await page.evaluate(() => {
        document.querySelector(".mobile-mini-track").click();
        document.querySelector(".mobile-player-head > button").click();
      });
      assert.equal(await player.count(), 0, "an immediate dismissal must not flash the full sheet");
      const cdp = await page.context().newCDPSession(page);
      for (const commit of [true, false]) {
        const start = await page.evaluate(async () => {
          document.querySelector(".mobile-mini-track").click();
          await new Promise(requestAnimationFrame);
          const sheet = document.querySelector(".mobile-player");
          const [motion] = sheet.getAnimations();
          motion.pause();
          motion.currentTime = motion.effect.getTiming().duration * .5;
          const reel = sheet.querySelector(".mobile-reel").getBoundingClientRect();
          return { top: sheet.getBoundingClientRect().top, x: reel.x + reel.width / 2, y: reel.y + 90 };
        });
        const touch = (type, dy) => cdp.send("Input.dispatchTouchEvent", {
          type, touchPoints: dy == null ? [] : [{ x: start.x, y: start.y + dy, id: 1 }],
        });
        await touch("touchStart", 0);
        await touch("touchMove", 96);
        await page.evaluate(() => new Promise(requestAnimationFrame));
        const top = await player.evaluate(el => el.getBoundingClientRect().top);
        assert.ok(Math.abs(top - start.top - 96) < 2, "the pull must pick up the sheet at its current frame");
        if (commit) await touch("touchMove", 320);
        await touch(commit ? "touchEnd" : "touchCancel");
        await idle();
        assert.equal(await player.count(), Number(!commit));
      }
      assert.equal(await player.evaluate(el => el.getBoundingClientRect().top), 0);
      await page.evaluate(() => {
        document.querySelector(".mobile-player-head > button").click();
        window.changeAlbum("next");
      });
      await idle();
      assert.equal(await player.count(), 0, "a track change must not swallow the dismissal");
    }
    await page.evaluate(() => { delete document.startViewTransition; });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.locator(open).click();
    await player.waitFor();
    assert.equal(await player.evaluate(el => el.getAnimations().length), 0);
    await player.getByRole("button", {name:"播放队列", exact:true, expanded:true}).waitFor();
    await page.keyboard.press("Escape");
    await player.getByText("暂未识别到字幕").waitFor();
    await page.keyboard.press("Escape");
    await player.waitFor({ state: "detached" });
    if (mobile) {
      for (const [width, height] of [[834, 1112], [393, 852], [844, 390], [320, 568], [700, 320]]) {
        await page.setViewportSize({width, height});
        await page.locator(open).tap();
        const settings = page.getByRole("button", { name: "播放设置" });
        await settings.tap();
        const list = page.locator(".mobile-subtitle-files");
        const current = list.getByRole("button", { name: "第 68 话.srt" });
        await current.waitFor();
        assert.ok(await current.evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), width + " selected subtitle not visible");
        assert.ok(await page.getByRole("button", {name:"重置字幕校准"}).evaluate(el => {
          const r = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        }), width + " timing controls not visible");
        await list.evaluate(el => el.scrollTop = 740);
        await page.getByRole("button", {name:"关闭", exact:true}).tap();
        await settings.tap();
        assert.equal(await list.evaluate(el => el.scrollTop), 740);
        await page.keyboard.press("Escape");
        await page.locator(".mobile-thumb-collapse").tap();
        await player.getByText("暂未识别到字幕").waitFor();
        await page.keyboard.press("Escape");
        await player.waitFor({state:"detached"});
      }
    }
    // A swipe on the reading pane first turns to the neighbouring pane.
    // A second right swipe from the lyrics (or a single cover) goes back.
    await page.setViewportSize(viewport);
    const cdp = await page.context().newCDPSession(page);
    const swipe = async (selector, dx) => {
      const area = player.locator(selector);
      await area.waitFor();
      const box = await area.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      const send = (type, offset) => cdp.send("Input.dispatchTouchEvent", {
        type, touchPoints: offset === undefined ? [] : [{ x: x + offset, y, id: 1 }],
      });
      await send("touchStart", 0);
      await send("touchMove", dx / 2);
      await send("touchMove", dx);
      await send("touchEnd");
    };
    const lyrics = mobile ? ".mobile-reading-lyrics" : ".now-playing-lyrics:not([inert])";
    const queue = mobile ? ".mobile-reading-queue" : ".now-playing-inline-queue:not([inert])";
    await page.locator(open).tap();
    await swipe(queue, 170);
    await player.getByText("暂未识别到字幕").waitFor();
    await swipe(mobile ? ".mobile-preview" : lyrics, -170);
    await swipe(queue, 170);
    await page.evaluate(() => window.showLyrics());
    await swipe(lyrics, -170);
    await swipe(queue, 170);
    await swipe(lyrics, 170);
    await player.waitFor({ state: "detached" });
    if (mobile) {
      await page.setViewportSize({ width: 393, height: 852 });
      await page.locator(open).tap();
      await page.getByLabel("展开同步字幕").tap();
      await swipe(lyrics, -170);
      await swipe(queue, 170);
      await swipe(lyrics, 170);
      await page.getByLabel("展开同步字幕").waitFor();
      assert.ok(await player.isVisible(), "The first right swipe on phone lyrics should reveal the cover");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      await swipe(".mobile-reel", 170);
      await player.waitFor({ state: "detached" });
    }
    assert.ok(await audio.evaluate(node => node === document.querySelector("audio")));
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("Passed player overlay bounds, live transport, interruption, fallback and reduced motion.");
} finally {
  await browser.close();
}
