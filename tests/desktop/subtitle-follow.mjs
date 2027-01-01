// node tests/desktop/subtitle-follow.mjs. Check real wrapping, scroll offsets and both player themes.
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
    import { flushSync } from "react-dom";
    import { NowPlayingView } from "./src/renderer/components/NowPlayingView";
    import { PlaybackScrubContext, usePlaybackScrub } from "./src/renderer/hooks/usePlaybackScrub";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/scrollbars.css";
    import "./src/renderer/transport.css";
    window.dlsitePlayer = { isTauri: true, platform: "darwin" };
    const root = createRoot(document.querySelector(".workspace"));
    const cues = Array.from({length: 120}, (_, i) => ({
      startMs: (i + 1) * 1000, endMs: (i + 2) * 1000, sourceText: "雨".repeat(22),
      translatedText: i % 3 === 1 ? "A rainy night in the mountains. ".repeat(3) : null,
    }));
    const work = { id: "test", title: "山间", mediaFiles: [] };
    window.seeks = [];
    const media = { duration: 122, currentTime: 0 };
    const getMedia = () => media;
    const scope = { mediaUrl: "fixture", transport: { current: null } };
    const publish = seconds => window.seek(seconds, "medium", window.spoiler);
    function Clock() {
      usePlaybackScrub("fixture", "audio", getMedia, publish);
      return null;
    }
    window.scrub = () => scope.transport.current;
    window.seek = (seconds, size, hideFuture = false) => flushSync(() => root.render(
      <PlaybackScrubContext.Provider value={scope}><Clock /><NowPlayingView
      work={work} mediaType="audio" mediaUrl="fixture" playing currentTimeSeconds={seconds}
      onSeekTo={seconds => window.seeks.push(seconds)}
      durationSeconds={122} subtitleFontScale={size} cues={cues} availableSubtitles={[]}
      subtitleTiming={{hideFuture, delayMs: 0, saved: true}}
      queue={[]} detailQueue={{visible:false}} /></PlaybackScrubContext.Provider>));
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.setContent('<main class="app-shell"><aside></aside><section class="workspace"></section></main>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  for (const cream of [false, true]) {
    for (const size of ["medium", "large", "small"]) {
      const result = await page.evaluate(async ({ cream, size }) => {
        document.querySelector("main").toggleAttribute("data-cream-player", cream);
        window.seek(0, size);
        const pane = document.querySelector(".now-playing-lyrics");
        pane.style.width = "460px";
        const [first, second, third] = pane.children;
        const metrics = () => [first, second, third].map(row => [
          row.getBoundingClientRect().top + pane.scrollTop, row.getBoundingClientRect().height,
          getComputedStyle(row).fontSize, getComputedStyle(row).fontWeight,
        ]);
        const base = metrics();
        window.seek(1, size);
        const active = metrics();
        window.seek(2, size);
        const translated = metrics();
        window.seek(90, size);
        await new Promise(requestAnimationFrame);
        const center = rect => rect.top + rect.height / 2;
        const offset = center(pane.querySelector("p.active").getBoundingClientRect()) - center(pane.getBoundingClientRect());
        return { base, active, translated, offset };
      }, { cream, size });
      assert.equal(result.base[0][2], { small: "18px", medium: "21.6px", large: "25.2px" }[size]);
      assert.deepEqual(result.active, result.base, "a highlighted line moved the next subtitle");
      assert.deepEqual(result.translated, result.base, "bilingual text reflowed during playback");
      assert.ok(Math.abs(result.offset) < 1, "a long seek left the active subtitle outside the reading position");
    }
  }
  for (const spoiler of [false, true]) {
    const offsets = await page.evaluate(async hide => {
      window.spoiler = hide;
      window.seek(40, "medium", hide);
      const pane = document.querySelector(".now-playing-lyrics");
      const offset = () => {
        if (hide) return pane.scrollHeight - pane.clientHeight - pane.scrollTop;
        const center = rect => rect.top + rect.height / 2;
        return center(pane.querySelector("p.active").getBoundingClientRect()) - center(pane.getBoundingClientRect());
      };
      const samples = [];
      for (const time of [41, 42, 43, 42]) {
        await new Promise(requestAnimationFrame);
        window.scrub().preview(time);
        samples.push(offset());
      }
      // The pointer can cross another line after the last preview frame.
      window.scrub().seek(44);
      samples.push(offset());
      window.scrub().acceptsTime({ currentTime: 44 }, true);
      await new Promise(requestAnimationFrame);
      return [...samples, offset()];
    }, spoiler);
    assert.ok(offsets.every(delta => Math.abs(delta) < 1), "Scrub left subtitles trailing: " + offsets);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  const intro = await page.evaluate(() => {
    window.seek(0, "medium", true);
    const pane = document.querySelector(".now-playing-lyrics");
    const preview = pane.querySelector(".subtitle-preview");
    const blurred = !pane.textContent && getComputedStyle(preview.firstChild).filter.includes("blur");
    const bottom = preview.getBoundingClientRect().bottom;
    window.seek(1, "medium", true);
    return { blurred, shift: pane.querySelector("p.active").getBoundingClientRect().bottom - bottom };
  });
  assert.ok(intro.blurred && Math.abs(intro.shift) < 1, JSON.stringify(intro));
  for (const [seconds, hideFuture] of [[1, true], [89, true], [89, false], [120, true]]) {
    const result = await page.evaluate(async ([seconds, hideFuture]) => {
      window.seek(seconds, "medium", hideFuture);
      await new Promise(requestAnimationFrame);
      const pane = document.querySelector(".now-playing-lyrics");
      const box = pane.getBoundingClientRect();
      const active = pane.querySelector("p.active").getBoundingClientRect();
      const previews = pane.querySelectorAll(".subtitle-preview");
      const preview = previews[0];
      const canvas = preview?.querySelector("canvas");
      const last = preview?.getBoundingClientRect() ?? active;
      return {
        hidden: pane.hasAttribute("data-hide-future"), cues: pane.querySelectorAll(".now-playing-cue").length,
        previews: previews.length, safe: preview?.matches('[aria-hidden="true"]') && !preview.textContent
          && canvas?.clientHeight > 0 && getComputedStyle(canvas).filter.includes("blur(") && !preview.querySelector("button"),
        center: (active.top + active.height / 2 - box.top) / box.height,
        bottom: (last.bottom - box.top) / box.height, gap: last.top - active.bottom,
      };
    }, [seconds, hideFuture]);
    assert.equal(result.hidden, hideFuture);
    assert.equal(result.cues, hideFuture ? seconds : 120);
    assert.equal(result.previews, hideFuture && seconds < 120 ? 1 : 0);
    if (result.previews) assert.ok(result.safe && result.gap >= -1, "Preview should be unreadable and below the current cue");
    if (hideFuture) assert.ok(result.center > .5 && result.bottom > .8 && result.bottom <= 1.01, "Hidden transcript should follow the bottom edge");
    else assert.ok(Math.abs(result.center - .5) < .01, "Disabling spoiler protection should recenter the same cue");
    // A click on the preview must not suspend following for the next cue.
    if (seconds === 1) await page.locator(".subtitle-preview").click();
  }
  await page.clock.install();
  const pane = page.getByRole("region", { name: "同步字幕" });
  for (const hide of [false, true]) {
    await page.evaluate(value => { window.seeks = []; window.seek(89, "medium", value); }, hide);
    await pane.focus();
    await page.keyboard.press("Tab");
    const first = pane.locator("button").first();
    const selected = () => first.evaluate(row => {
      const box = row.closest(".now-playing-lyrics").getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      return document.activeElement === row && rect.bottom > box.top && rect.top < box.bottom;
    });
    assert.ok(await selected());
    await page.evaluate(value => window.seek(90, "medium", value), hide);
    await page.clock.fastForward(4200);
    assert.ok(await selected(), "Playback took the focused line out of view");
    await page.keyboard.press("Enter");
    assert.ok(await pane.evaluate(el => document.activeElement === el));
    await page.evaluate(value => window.seek(91, "medium", value), hide);
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => window.seeks), [1], "Enter activated an offscreen cue");
    await page.keyboard.press("Tab");
    await page.evaluate(() => { window.spoiler = false; window.scrub().preview(71); });
    assert.ok(await pane.evaluate(el => el === document.activeElement && el.scrollTop > el.clientHeight));
    await page.evaluate(() => { window.scrub().seek(71); window.scrub().acceptsTime({ currentTime: 71 }, true); });
  }
  console.log("Passed desktop subtitle layout, long seeks, keyboard browsing and spoiler protection.");
} finally {
  await browser.close();
}
