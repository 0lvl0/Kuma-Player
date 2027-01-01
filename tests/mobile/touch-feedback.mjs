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
    import "./src/renderer/tauri/mobile.css";
    const rows = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, name: "列表 " + i, included: false }));
    const root = { id: 1, path: "https://player.invalid/" };
    const work = { id: "kikoeru:root-1:100001", sourceType: "kikoeru", rootPaths: ["https://api.asmr-200.com"],
      title: "示例音声", rjCode: "RJ100001", language: "ja", subtitleFiles: [],
      mediaFiles: [{ type: "audio", path: "1.wav", relativePath: "1.wav", url: "1.wav" }] };
    const preview = { title: work.title, workId: work.rjCode, totalFiles: rows.length,
      entries: rows.map(row => ({ path: row.name + ".wav", type: "file", size: 100 })) };
    window.dlsitePlayer = { isTauri: true, isMobile: document.documentElement.classList.contains("mobile-app"),
      supportsNasDownload: true,
      invoke: async (channel, payload) => {
        if (channel === channels.nasDownloadConfig) return window.downloadConfig;
        if (channel === channels.nasDownloadJobs) return [];
        if (channel === channels.nasDownloadPreview) return preview;
        return rows.map(row => String(row.id) === payload.playlistId ? { ...row, included: payload.included } : row);
      } };
    function Fixture({ mode }) {
      if (mode === "tags" || mode === "asmr") return <Picker mode={mode} />;
      const inventory = mode === "nas" ? { state: "missing" }
        : { state: "exists", mediaStatus: "present", indexed: false,
            job: mode === "files" ? null : { state: mode, workId: work.rjCode, id: "job-1" } };
      return <AppShell activeView="asmr" player={null} onNavigate={() => {}}>
        <div className="detail-stack">
          <WorkDetail work={work} onDownload={() => {}} onRefreshFiles={() => {}} onBack={() => {}} onSelectMedia={() => {}}
            nativeDownloadRoot={{ id: 42, path: "http://127.0.0.1:8888" }}
            selfHostedSource={{ key: mode, inventory, check: async () => inventory }}
            collectionAction={<DetailCollectionButton work={work} collections={[]} onAdd={() => {}} />} />
        </div>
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
  const widths = mobile ? [320, 375, 393] : [1280];
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 852 });
    for (const [mode, label] of [["files", "已有文件"], ["scan_pending", "重试入库"], ["nas", "保存到自建库"]]) {
      await page.evaluate(mode => window.show(mode), mode);
      const actions = page.locator(".nas-save-actions");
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
    }
    const playback = page.locator(".work-detail-actions");
    const [cache, refresh] = await Promise.all(["缓存到本地", "刷新数据"].map(async name => {
      const button = playback.getByRole("button", { name, exact: true });
      await button.waitFor();
      assert.ok(await button.evaluate(el => {
        const box = el.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && el.scrollWidth <= el.clientWidth;
      }), name + " must fit at " + width + "px");
      return button.boundingBox();
    }));
    const play = await playback.locator('[data-context-action="play"]').boundingBox();
    assert.equal(cache.y, refresh.y);
    assert.equal(cache.height, play.height);
    assert.equal(refresh.height, play.height);
    if (mobile) {
      assert.equal(cache.x, play.x);
      assert.equal(cache.width, play.width);
      assert.ok(cache.y >= play.y + play.height);
    } else assert.equal(cache.y, play.y);
    await page.getByRole("button", { name: "保存到自建库" }).tap();
    const dialog = page.getByRole("dialog", { name: "选择下载内容" });
    const description = dialog.locator("#nas-selection-description");
    await description.getByText(config.serviceUrl).waitFor();
    if (config.mode === "native") {
      await description.getByText(config.rootFolderName).waitFor();
      const text = await description.innerText();
      assert.match(text, /Kikoeru 原生下载/);
      assert.match(text, /关闭播放器后，Kikoeru 会继续下载/);
      assert.match(text, config.watcherEnabled ? /目录监控已开启/ : /目录监控未开启/);
      assert.ok(!text.includes(independent.serviceUrl));
    } else {
      assert.doesNotMatch(await description.innerText(), /Kikoeru 原生下载|目录监控|关闭播放器/);
    }
    await dialog.getByRole("button", { name: "保存所选内容" }).waitFor();
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), config.serviceUrl + " at " + width + "px");
    if (width !== widths.at(-1) || config.mode === "native") {
      await dialog.getByRole("button", { name: "关闭下载内容选择" }).tap();
      await dialog.waitFor({ state: "hidden" });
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
