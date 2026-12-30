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
    import { useNowPlayingQueue } from "./src/renderer/hooks/useNowPlayingQueue";
    import { usePlayerTransition } from "./src/renderer/hooks/usePlayerTransition";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";
    const mobile = document.documentElement.classList.contains("mobile-app");
    window.dlsitePlayer = { isTauri: true, isMobile: mobile, platform: mobile ? "ios" : "darwin" };
    const queue = ["海边", "夜雨"].map(relativePath => ({ path: relativePath, relativePath }));
    function Fixture() {
      const [open, setOpen] = useState(false);
      const [preview, setPreview] = useState(false);
      const [id, change] = useState("album");
      window.changeAlbum = change;
      const toggle = usePlayerTransition(true, value => { setPreview(false); setOpen(value); }, mobile ? setPreview : undefined);
      const detailQueue = useNowPlayingQueue({ enabled: open, hasLyrics: false, queueLength: 2 });
      const props = { audioRef: useRef(null), videoRef: useRef(null), trackName: "海边", queue, queueIndex: 0, detailQueue };
      return <AppShell activeView="recent" playerExpanded={open} playerPreview={preview}
        player={<PlayerBar {...props} currentMediaType="audio" workTitle="测试图集" hideWorkInfo={open && !preview}
          onOpenNowPlaying={() => toggle(true)} onCloseNowPlaying={() => toggle(false)} />}>
        {mobile ? <MobilePages view="recent" catalog={<p>最近播放</p>} playerOpen={open} preview={preview} /> : !open && <p>最近播放</p>}
        {open && <NowPlayingView {...props} work={{id, title: "测试图集", mediaFiles: []}} mediaType="audio"
          onPlayerPull={phase => { setPreview(phase === "start"); if (phase === "commit") setOpen(false); }}
          mediaUrl="test" cues={[]} availableSubtitles={[]} durationSeconds={120} currentTimeSeconds={60} onBack={() => toggle(false)} />}
      </AppShell>;
    }
    createRoot(document.getElementById("root")).render(<Fixture />);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const mobile of [true, false]) {
    const viewport = mobile ? { width: 1366, height: 1024 } : { width: 1180, height: 800 };
    const page = await browser.newPage({ viewport, isMobile: mobile, hasTouch: mobile });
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
    const close = mobile ? ".mobile-thumb-collapse" : ".now-playing-toolbar > button";
    const player = page.locator(mobile ? ".mobile-player" : ".audio-now-playing");
    const audio = await page.waitForSelector("audio", { state: "attached" });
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
        document.querySelector(".mobile-thumb-collapse").click();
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
    await page.keyboard.press("Escape");
    await player.waitFor({ state: "detached" });
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log("Passed player overlay bounds, live transport, interruption, fallback and reduced motion.");
} finally {
  await browser.close();
}
