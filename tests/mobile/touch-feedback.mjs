// Real touch scrolling and mouse/keyboard feedback in the same Chromium session.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const independent = { serviceUrl: "https://downloads.example.test/self-hosted/kikoeru", hasToken: true };
const native = {
  mode: "native", serviceUrl: "http://127.0.0.1:8888", hasToken: false,
  kikoeruRootId: 42, rootFolderName: "Voice", watcherEnabled: true,
  independentServiceUrl: "", independentHasToken: false,
};
const bundle = await build({
  bundle: true, write: false, minify: true, format: "esm", jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl", ".svg": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
    import { usePointerInput } from "./src/renderer/hooks/usePointerInput";
    import { KikoeruTagPicker } from "./src/renderer/components/KikoeruTagPicker";
    import { AsmrPlaylistEditor, AsmrPlaylistButton } from "./src/renderer/components/AsmrPlaylistEditor";
    import { channels } from "./src/main/ipc/channels";
    import { AppShell } from "./src/renderer/components/AppShell";
    import { DetailCollectionButton } from "./src/renderer/components/DetailCollectionButton";
    import { nasConnectionChanged } from "./src/renderer/components/NasSaveButton";
    import { WorkDetail } from "./src/renderer/components/WorkDetail";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";
    const rows = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, name: "列表 " + i, included: false }));
    const root = { id: 1, path: "https://player.invalid/" };
    const work = { id: "kikoeru:root-1:100001", sourceType: "kikoeru", rootPaths: ["https://api.asmr-200.com"],
      title: "示例音声", rjCode: "RJ100001", language: "ja", subtitleFiles: [],
      mediaFiles: [{ type: "audio", path: "1.wav", relativePath: "1.wav", url: "1.wav" },
        { type: "video", path: "2.mp4", relativePath: "2.mp4", url: "2.mp4" }] };
    const preview = { title: work.title, workId: work.rjCode, totalFiles: rows.length,
      entries: rows.map(row => ({ path: row.name + ".wav", type: "file", size: 100 })) };
    window.dlsitePlayer = { isTauri: true, isMobile: document.documentElement.classList.contains("mobile-app"),
      supportsNasDownload: true,
      invoke: async (channel, payload) => {
        if (channel === channels.nasDownloadConfig) return window.downloadConfig;
        if (channel === channels.nasDownloadJobs) return [];
        if (channel === channels.nasDownloadPreview) return preview;
        if (channel === channels.nasDownloadEnqueue) return {
          id: "job-1", workId: work.rjCode, state: "downloading", serverAccepted: true,
          completedFiles: 15, totalFiles: rows.length, currentFilePercent: 50, downloadedBytes: 1550, totalBytes: 8000,
        };
        return rows.map(row => String(row.id) === payload.playlistId ? { ...row, included: payload.included } : row);
      } };
    function Fixture({ mode }) {
      if (mode === "tags" || mode === "asmr") return <Picker mode={mode} />;
      const inventory = mode === "nas" ? { state: "missing" }
        : { state: "exists", mediaStatus: "present", indexed: false,
            job: mode === "files" ? null : { state: mode, workId: work.rjCode, id: "job-1" } };
      return <AppShell activeView="asmr" player={null} onNavigate={() => {}}>
        <AsmrPlaylistEditor root={root} username="tester"><div className="detail-stack">
          <WorkDetail work={work} onDownload={() => {}} onRefreshFiles={() => {}} onBack={() => {}} onSelectMedia={() => {}}
            nativeDownloadRoot={{ id: 42, path: "http://127.0.0.1:8888" }}
            selfHostedSource={{ key: mode, inventory, check: async () => inventory }}
            collectionAction={<DetailCollectionButton work={work} collections={[]} onAdd={() => {}} />} />
        </div></AsmrPlaylistEditor>
      </AppShell>;
    }
    function Picker({ mode }) {
      usePointerInput();
      if (mode === "tags") return <KikoeruTagPicker root={root} activeTags={[]} />;
      return <AsmrPlaylistEditor root={root} username="tester">
        <AsmrPlaylistButton work={{ sourceType: "kikoeru", id: "kikoeru:root-1:1" }} placement="detail" />
      </AsmrPlaylistEditor>;
    }
    const app = createRoot(document.getElementById("root"));
    const client = new QueryClient();
    window.setDownloadConfig = config => { window.downloadConfig = config; nasConnectionChanged(config); };
    window.show = mode => app.render(<QueryClientProvider client={client}><Fixture mode={mode} /></QueryClientProvider>);
  ` },
});

const paint = row => row.evaluate(el => {
  for (const animation of el.getAnimations()) animation.finish();
  const { color, backgroundColor, boxShadow } = getComputedStyle(el);
  return { color, backgroundColor, boxShadow };
});

async function checkSaveActions(page, mobile, config) {
  await page.evaluate(config => window.setDownloadConfig(config), config);
  const sizes = mobile ? [[320, 568], [375, 852], [820, 1180], [1180, 820], [393, 852]] : [[1280, 852]];
  const playback = page.locator(".work-detail-actions");
  const trigger = playback.getByRole("button", { name: "下载", exact: true });
  const menu = page.getByRole("menu", { name: "下载", exact: true });
  const refresh = page.locator(".work-detail-toolbar-actions").getByRole("button", { name: "刷新数据", exact: true });
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    for (const [mode, label] of [["files", "已有文件"], ["scan_pending", "重试入库"], ["nas", "保存到资源库"]]) {
      await page.evaluate(mode => window.show(mode), mode);
      await trigger.waitFor();
      assert.ok(await playback.getByRole("button").evaluateAll(buttons => {
        const boxes = buttons.map(button => button.getBoundingClientRect());
        return boxes.length === 3 && boxes.every((box, i) => box.top === boxes[0].top && box.height === boxes[0].height
          && box.left >= (boxes[i - 1]?.right ?? 0) && box.right <= innerWidth && buttons[i].scrollWidth <= buttons[i].clientWidth);
      }), "The three actions must fit in one row at " + width + "px");
      if (mode === "files") {
        const play = await playback.locator('[data-context-action="play"]').boundingBox();
        assert.ok(await refresh.evaluate((el, y) => {
          const box = el.getBoundingClientRect();
          return box.bottom <= y && box.right > innerWidth / 2 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
        }, play.y), "Refresh must fit in the top right at " + width + "px");
        await playback.getByRole("button", { name: "添加到播放列表", exact: true }).tap();
        const lists = page.getByRole("menu", { name: "添加到播放列表" });
        await lists.getByRole("menuitem", { name: "Kuma 播放列表" }).waitFor();
        await lists.getByRole("menuitem", { name: "ASMR.ONE 在线列表" }).waitFor();
        await page.keyboard.press("Escape");
        await lists.waitFor({ state: "hidden" });
      }
      await trigger.tap();
      await menu.getByRole("menuitem", { name: "缓存到本地" }).waitFor();
      const actions = menu.locator(".nas-save-actions");
      await actions.getByText(label, { exact: true }).waitFor();
      assert.equal(await actions.locator(".nas-recheck").count(), mode === "nas" ? 0 : 1);
      const fits = await actions.evaluate(group => {
        const box = group.getBoundingClientRect();
        let left = box.left;
        return box.left >= 0 && box.right <= innerWidth && [...group.querySelectorAll("button")].every(button => {
          const bounds = button.getBoundingClientRect();
          const visible = bounds.left >= left && bounds.right <= box.right && button.scrollWidth <= button.clientWidth;
          left = bounds.right;
          return visible;
        });
      });
      assert.ok(fits, label + " and recheck must fit at " + width + "px");
      if (mode !== "nas") {
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
      }
    }
    await menu.getByRole("menuitem", { name: "保存到资源库" }).tap();
    await menu.waitFor({ state: "hidden" });
    const dialog = page.getByRole("dialog", { name: "选择下载内容" });
    const description = dialog.locator("#nas-selection-description");
    await description.getByText(config.serviceUrl).waitFor();
    if (config.mode === "native") {
      await description.getByText(config.rootFolderName).waitFor();
      const text = await description.innerText();
      assert.match(text, /Kikoeru 原生下载/);
      assert.match(text, /提交后请等待服务端确认/);
      assert.doesNotMatch(text, /可关闭此页|可退出/);
      assert.match(text, config.watcherEnabled ? /目录监控已开启/ : /目录监控未开启/);
      assert.ok(!text.includes(independent.serviceUrl));
    } else {
      assert.doesNotMatch(await description.innerText(), /Kikoeru 原生下载|目录监控|关闭播放器/);
    }
    await dialog.getByRole("button", { name: "保存所选内容" }).waitFor();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), config.serviceUrl + " at " + width + "px");
    assert.ok(await dialog.evaluate(el => el.querySelector(".nas-selection-tree").getBoundingClientRect().bottom
      <= el.querySelector(".nas-selection-footer").getBoundingClientRect().top), "download picker must not cover its footer");
    if (width !== sizes.at(-1)[0] || config.mode === "native") {
      await dialog.getByRole("button", { name: "保存所选内容" }).tap();
      await dialog.waitFor({ state: "hidden" });
      const meter = playback.getByRole("progressbar");
      await meter.waitFor();
      assert.equal(await meter.getAttribute("aria-valuenow"), config.mode === "native" ? "15.5" : "1550");
      const status = playback.locator(".nas-job-progress");
      assert.match(await status.innerText(), /可关闭此页或退出播放器/);
      assert.ok(await status.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
      }), "download progress must fit at " + width + "px");
      await page.evaluate(config => window.setDownloadConfig(config), config);
      await meter.waitFor({ state: "hidden" });
    }
  }
}

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const mobile of [true, false]) {
    const page = await browser.newPage({ isMobile: mobile, hasTouch: true, viewport: { width: mobile ? 393 : 1280, height: 852 } });
    page.setDefaultTimeout(4000);
    await page.route("**/*", route => route.fulfill({ contentType: "text/html", body:
      `<!doctype html><html class="${mobile ? "mobile-app" : ""}"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>` }));
    await page.goto("https://player.invalid/");
    await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
    await page.addScriptTag({ type: "module", content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
    await page.waitForFunction(() => typeof window.show === "function");
    const session = await page.context().newCDPSession(page);
    const touch = (type, ...touchPoints) => session.send("Input.dispatchTouchEvent", { type, touchPoints });

    for (const [mode, list, item] of [
      ["tags", ".fs-tag-grid", ".fs-tag-heart"],
      ["asmr", ".asmr-editor-choices", "label"],
      ["nas", ".nas-selection-tree", ".nas-selection-row"],
    ]) {
      if (mode === "nas") {
        await checkSaveActions(page, mobile, native);
        await checkSaveActions(page, mobile, { ...native, watcherEnabled: false });
        await checkSaveActions(page, mobile, independent);
        await page.getByText("全不选", { exact: true }).tap();
      } else {
        await page.evaluate(mode => window.show(mode), mode);
        await page.locator(mode === "tags" ? ".fs-tag-trigger" : '[data-context-action="asmr"]').tap();
      }
      const row = page.locator(list).locator(item).nth(5);
      const neutral = await paint(row);
      for (const checked of [true, false]) {
        await row.tap();
        const state = mode === "tags" ? `[aria-pressed="${checked}"]`
          : `:has(input${checked ? ":checked" : ":not(:checked)"}:not([aria-disabled="true"]))`;
        await row.and(page.locator(state)).waitFor();
        if (checked && mode !== "nas") assert.notDeepEqual(await paint(row), neutral, mode + " selected");
      }
      assert.deepEqual(await paint(row), neutral, mode + " after deselect");
      await row.hover();
      assert.notDeepEqual(await paint(row), neutral, mode + " mouse hover");
      const box = await row.boundingBox();
      const x = box.x + box.width / 2, y = box.y + box.height / 2;
      await touch("touchStart", { x, y });
      assert.deepEqual(await paint(row), neutral, mode + " touch down");
      await touch("touchMove", { x, y: y - 70 });
      await touch("touchEnd");
      await page.waitForFunction(list => document.querySelector(list).scrollTop > 20, list);
      assert.deepEqual(await paint(row), neutral, mode + " scroll");
      assert.equal(await page.locator(list).locator('input:checked, [aria-pressed="true"]').count(), 0, mode + " accidental tap");
      if (mode === "asmr") {
        await page.keyboard.press("Shift+Tab");
        await page.keyboard.press("Tab");
        assert.notEqual((await paint(row)).boxShadow, "none", "keyboard focus ring");
        await page.keyboard.press("Tab");
      }
    }
    await page.close();
  }
  console.log("Touch feedback passed on mobile and touchscreen desktop.");
} finally {
  await browser.close();
}
