// node tests/mobile/offline-selection.mjs — hold each size response until the picker has painted.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".png": "dataurl", ".jpg": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { OfflineDownloadPicker } from "./src/renderer/components/OfflineLibrary";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/tauri/mobile.css";

    const subtitle = { id: "text", relativePath: "01.lrc" };
    const tracks = Array.from({ length: 32 }, (_, i) => ({ id: "track" + i, type: "audio",
      relativePath: String(i + 1).padStart(2, "0") + ".wav", matchedSubtitle: i === 0 ? subtitle : null }));
    const source = { id: "kikoeru:test:42", sourceType: "kikoeru", subtitleFiles: [subtitle],
      mediaFiles: [...tracks, { id: "cover", type: "image", relativePath: "封面.png" }] };
    const downloads = {
      detail: { data: { availableBytes: 150 * 1024 ** 2 } },
      sizes: ({ selected }) => new Promise(resolve => {
        window.reply = sizeBytes => {
          delete window.reply;
          resolve(selected.map(file => ({ ...file, sizeBytes })));
        };
      }),
    };
    createRoot(document.getElementById("root")).render(<OfflineDownloadPicker source={source} downloads={downloads} />);
  ` },
});

async function exercise(browser, width, height, mobile = true) {
  const page = await browser.newPage({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent(`<!doctype html><html lang="zh-CN" class="${mobile ? "mobile-app" : ""}">
    <meta name="viewport" content="width=device-width, initial-scale=1"><body><div id="root"></div></body></html>`);
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  const tree = page.getByRole("group", { name: "离线文件" });
  const submit = page.getByRole("button", { name: "下载所选文件" });
  await tree.waitFor();
  await page.evaluate(() => Promise.all(document.querySelector(".offline-dialog").getAnimations().map(a => a.finished)));
  const layout = () => tree.evaluate(list => {
    const box = list.closest(".offline-dialog");
    const top = selector => box.querySelector(selector).getBoundingClientRect().top;
    return [top(".nas-selection-heading"), top(".nas-selection-toolbar"), top(".nas-selection-row"),
      list.scrollTop, list.clientHeight, top(".nas-selection-confirm")];
  });
  async function resolveSize(sizeBytes) {
    await page.waitForFunction(() => !!window.reply);
    const pending = page.getByText("正在查询文件大小…");
    await pending.waitFor();
    const before = await layout();
    await page.evaluate(bytes => window.reply(bytes), sizeBytes);
    await pending.waitFor({ state: "detached" });
    assert.deepEqual(await layout(), before, `Size lookup moved the file picker at ${width}×${height}`);
  }
  await page.getByRole("checkbox", { name: "选择 01.wav" }).check();
  await resolveSize(32 * 1024 ** 2);
  assert.ok(await submit.isEnabled());
  await tree.evaluate(list => list.scrollTop = 230);
  await page.getByRole("button", { name: /勾选匹配字幕/ }).click();
  await resolveSize(2048);
  assert.equal(await tree.evaluate(list => list.scrollTop), 230);
  await page.getByRole("checkbox", { name: "选择 07.wav" }).check();
  await resolveSize(24 * 1024 ** 2);
  assert.ok(await submit.isDisabled());
  assert.ok(await page.getByText(/空间不足/).isVisible());
  await page.getByRole("button", { name: "清空选择" }).click();
  await page.getByRole("checkbox", { name: "选择 封面.png" }).check();
  await resolveSize(52 * 1024 ** 2);
  assert.ok(await page.getByText(/空间不足/).isVisible());
  assert.ok(await page.getByText(/首次下载/).isVisible());
  assert.ok(await submit.isDisabled());
  assert.deepEqual(errors, []);
  await page.close();
  console.log("Passed offline selection", width, height, mobile ? "touch" : "desktop");
}

const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const viewport of [[1366, 1024], [1024, 1366], [393, 852], [481, 835], [1280, 800, false]]) {
    await exercise(browser, ...viewport);
  }
} finally {
  await browser.close();
}
