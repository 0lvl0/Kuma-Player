// node tests/desktop/queue-refresh.mjs — real decoder, disposable catalog and silent PCM.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const home = "https://player.invalid/";
const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.url": JSON.stringify(home) },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), contents: 'import "./src/renderer/main";' },
});
const pcm = Buffer.alloc(44 + 8000 * 20, 128);
pcm.write("RIFF", 0); pcm.writeUInt32LE(pcm.length - 8, 4); pcm.write("WAVEfmt ", 8);
pcm.writeUInt32LE(16, 16); pcm.writeUInt16LE(1, 20); pcm.writeUInt16LE(1, 22);
pcm.writeUInt32LE(8000, 24); pcm.writeUInt32LE(8000, 28);
pcm.writeUInt16LE(1, 32); pcm.writeUInt16LE(8, 34); pcm.write("data", 36);
pcm.writeUInt32LE(pcm.length - 44, 40);

const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, args: ["--mute-audio"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 830 }, reducedMotion: "no-preference" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route(/^https?:/, route => {
    if (route.request().url() === home) return route.fulfill({
      contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><div id="root"></div>',
    });
    if (new URL(route.request().url()).pathname.endsWith(".wav")) {
      return route.fulfill({ contentType: "audio/wav", body: pcm, headers: { "Cache-Control": "no-store" } });
    }
    return route.abort();
  });
  await page.goto(home);
  await page.evaluate(() => {
    const root = { id: 1, path: location.origin, status: "available", type: "kikoeru", name: "测试",
      workCount: 1, workDirectoryDepth: 1 };
    const work = { id: "kikoeru:root-1:42", title: "海岸", sourceType: "kikoeru", workKind: "folder",
      audioCount: 3, creator: "测试", rootPaths: [root.path], imageCount: 0, videoCount: 0, hasSubtitles: false,
      externalId: null, rjCode: null, coverPath: null, language: "zh", progress: 0,
      mediaFiles: [], subtitleFiles: [], metadataJson: { provider: "kikoeru", kikoeruWorkId: "42" } };
    let revision = 0;
    window.versions = [];
    window.started = [];
    document.addEventListener("playing", event => {
      if (event.target instanceof HTMLAudioElement) window.started.push(event.target.src);
    }, true);
    window.dlsitePlayer = { isTauri: true, isMobile: false, platform: "darwin", on: () => () => {}, async invoke(channel, payload) {
      if (channel === "library:listRoots") return [root];
      if (channel === "library:listWorks") return [work];
      if (channel === "kikoeru:connect") return { root, probe: { online: true } };
      if (channel === "kikoeru:listWorks") return { items: [work], currentPage: 1, totalCount: 1, totalPages: 1, pageSize: 40 };
      if (channel === "kikoeru:getWork") return work;
      if (channel === "kikoeru:getTracks") {
        revision++;
        const mediaFiles = [1, 2, 3].map(n => {
          const url = location.origin + "/" + n + ".wav?v=" + revision;
          return { type: "audio", id: "track-" + n, relativePath: n + ".wav", path: url, url, durationMs: 20000 };
        });
        return { ...work, mediaFiles };
      }
      if (channel === "playback:rememberWork") {
        if (payload.queueOnly) window.versions.push(new WeakRef(payload.work.mediaFiles));
        return { ok: true, lastPlayedAt: new Date().toISOString() };
      }
      if (channel === "settings:get" || channel === "playback:getState") return null;
      if (channel === "playback:saveState") return { ok: true };
      return [];
    } };
  });
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  await page.locator(".sidebar").getByRole("button", { name: "在线库", exact: true }).click();
  const sources = page.getByRole("group", { name: "在线库来源" });
  await sources.getByRole("button", { name: "ASMR.ONE", pressed: true }).waitFor();
  await sources.getByRole("button", { name: "Kikoeru" }).click();
  for (const name of ["选择作品 海岸", "播放音轨 1.wav"]) {
    await page.getByRole("button", { name, exact: true }).click();
  }
  const rounds = 24;
  const refresh = page.locator(".work-detail-toolbar-actions").getByRole("button", { name: "刷新数据", exact: true });
  await page.locator('button[data-repeat="off"]:visible').first().click();
  await page.waitForFunction(() => window.started.length === 1);
  for (let i = 1; i <= rounds; i++) {
    await refresh.click();
    if (i === 1) assert.ok(await refresh.evaluate(button => button.getAnimations({ subtree: true }).some(animation =>
      animation.playState === "running" && animation.effect.getKeyframes().some(frame => frame.transform?.includes("rotate"))
    )), "The refresh icon should rotate even for an immediate response");
    await page.waitForFunction(n => window.versions.length === n, i);
    await page.locator('.player-bar [data-context-action="next"]:visible').first().click();
    await page.waitForFunction(n => window.started.length === n + 1, i);
  }
  const played = await page.evaluate(() => window.started);
  assert.deepEqual(played, Array.from({ length: rounds + 1 }, (_, i) => home + (1 + i % 3) + ".wav?v=" + (i + 1)));
  // Allow the initial selection, active decoder and React's alternate tree.
  // Measure reachability of retired catalogs, independent of the JS heap size.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.collectGarbage");
  const held = await page.evaluate(() => window.versions.filter(ref => ref.deref()).length);
  assert.ok(held < rounds / 2, `Still retaining ${held}/${rounds} renewed directories`);
  assert.deepEqual(errors, []);
  console.log("Passed", rounds, "signed directory changes and skips. Directories still reachable:", held);
} finally { await browser.close(); }
