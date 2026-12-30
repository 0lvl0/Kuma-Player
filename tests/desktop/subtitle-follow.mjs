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
    window.seek = (seconds, size) => flushSync(() => root.render(<NowPlayingView
      work={work} mediaType="audio" mediaUrl="fixture" playing currentTimeSeconds={seconds}
      durationSeconds={122} subtitleFontScale={size} cues={cues} availableSubtitles={[]}
      queue={[]} detailQueue={{visible:false}} />));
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
      assert.deepEqual(result.active, result.base, "a highlighted line moved the next subtitle");
      assert.deepEqual(result.translated, result.base, "bilingual text reflowed during playback");
      assert.ok(Math.abs(result.offset) < 1, "a long seek left the active subtitle outside the reading position");
    }
  }
  console.log("Passed desktop subtitle layout and long seeks in both themes and all three sizes.");
} finally {
  await browser.close();
}
