// The real dialog must keep its retry button in view even in phone landscape.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, jsx: "automatic", minify: true, outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import { createRef } from "react";
    import { createRoot } from "react-dom/client";
    import { VideoPlayer } from "./src/renderer/voiceComicWeb/VideoPlayer";
    import "./src/renderer/voiceComicWeb/styles.css";
    const root = createRoot(document.getElementById("root"));
    root.render(<VideoPlayer work={{id:"w", title:"测试作品"}} version={{id:"v", title:"原版"}}
      mediaUrl="/clip.mp4" resumeSeconds={0} videoRef={createRef()} onClose={() => root.unmount()} />);
  ` },
});
const home = "https://player.invalid/";
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 844, height: 390 } });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route(/^https?:/, route => route.fulfill(route.request().url() === home
    ? { contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><div id="root"></div>' }
    : { status: 503, body: "" }));
  await page.goto(home);
  const source = suffix => bundle.outputFiles.find(file => file.path.endsWith(suffix)).text;
  await page.addStyleTag({ content: source(".css") });
  await page.addScriptTag({ content: source(".js") });
  const retry = page.getByRole("button", { name: "重试" });
  await retry.waitFor();
  for (const [width, height] of [[844, 390], [568, 320], [540, 280], [320, 568], [1024, 768]]) {
    await page.setViewportSize({ width, height });
    // Check before clicking. Playwright would otherwise scroll the control into view.
    const layout = await retry.evaluate(button => {
      const dialog = button.closest("dialog");
      const rect = button.getBoundingClientRect();
      const video = dialog.querySelector("video").getBoundingClientRect();
      return {
        visible: rect.top >= video.bottom && rect.bottom <= dialog.getBoundingClientRect().bottom,
        overflow: dialog.scrollHeight - dialog.clientHeight,
      };
    });
    assert(layout.visible && layout.overflow <= 1, `${width}×${height} ${JSON.stringify(layout)}`);
  }
  await page.getByRole("button", { name: "关闭视频" }).click();
  await page.locator("dialog").waitFor({ state: "detached" });
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
