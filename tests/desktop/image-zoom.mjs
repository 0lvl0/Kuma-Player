// node tests/desktop/image-zoom.mjs — fullscreen detail cover and file preview, no media service.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.url": '"about:blank"' },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { useState } from "react";
    import { ArtworkReel } from "./src/renderer/components/ArtworkReel";
    import { ImageLightbox } from "./src/renderer/components/ImageLightbox";
    import { useWorkGallery } from "./src/renderer/hooks/useWorkGallery";
    import { gallerySwipeRouter } from "./src/renderer/hooks/reelGesture";
    import "./src/renderer/styles.css";
    window.dlsitePlayer = { isTauri: true, platform: "win32" };
    window.routeGallery = gallerySwipeRouter();
    window.dlsitePlayer.onImagePan = listener => {
      window.routePad = listener;
      return () => { window.routePad = undefined; };
    };
    const images = ["red", "blue"].map(color => ({
      type: "image", relativePath: color,
      url: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="1800"><rect width="100%" height="100%" fill="' + color + '"/></svg>'),
    }));
    const work = { id: "gallery", coverPath: images[0].url, mediaFiles: images };
    function Fixture() {
      const [open, setOpen] = useState(false);
      const gallery = useWorkGallery(work);
      return <>
        <div className="work-detail-cover-frame" style={{width: 200, height: 150}} onWheel={gallery.handleWheel}>
          <ArtworkReel {...gallery} detailTitle="海岸" />
        </div>
        <button onClick={() => setOpen(true)}>查看文件</button>
        <ImageLightbox images={images} initialIndex={0} open={open} onClose={() => setOpen(false)} />
      </>;
    }
    createRoot(document.querySelector("#root")).render(<Fixture />);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({
    viewport: { width: 800, height: 600 }, deviceScaleFactor: 1, hasTouch: true, reducedMotion: "reduce",
  });
  page.setDefaultTimeout(3000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setContent('<!doctype html><div id="root"></div>');
  await page.addStyleTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text });
  await page.addScriptTag({ content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text });
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, ...xs) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: xs.map((x, id) => ({ x, y: 300, id: id + 1 })),
  });
  const drag = async () => {
    await touch("touchStart", 600);
    await touch("touchMove", 450);
    await touch("touchMove", 200);
    await touch("touchEnd");
  };
  const viewer = page.getByRole("dialog");
  const active = viewer.locator(".work-detail-cover[data-ready], .lightbox-slide:not([aria-hidden]) img[data-loaded=true]");
  const bounds = () => active.boundingBox();
  const fit = { x: 0, y: 0, width: 800, height: 600 };

  for (const name of ["全屏查看图片", "查看文件"]) {
    const open = page.getByRole("button", { name });
    await open.click();
    assert.deepEqual(await bounds(), fit);
    const first = await active.getAttribute("src");
    await page.mouse.dblclick(300, 250);
    assert.ok(await viewer.isVisible(), name + " closed on double click");
    await page.evaluate(() => {
      window.routeGallery([400, 300, -12, "pull"]);
      window.routeGallery([400, 300, -250, "end"]);
    });
    // The point at (300,250) stays under the cursor as the image grows to natural size.
    assert.deepEqual(await bounds(), { x: -600, y: -500, width: 2400, height: 1800 });
    await page.mouse.dblclick(300, 250);
    assert.deepEqual(await bounds(), fit);

    const doubleTap = async () => {
      await page.touchscreen.tap(400, 300);
      await page.touchscreen.tap(400, 300);
    };
    await doubleTap();
    assert.equal((await bounds()).width, 2400);
    await doubleTap();
    assert.deepEqual(await bounds(), fit);

    // AppKit reports incremental changes in points from the bottom left.
    await page.evaluate(() => {
      window.routeGallery([300, 350, .5, "magnify"]);
      window.routeGallery([300, 350, 1, "magnify"]);
      window.routeGallery([300, 350, 30, "start"]);
      window.routeGallery([300, 350, 380, "end"]);
    });
    assert.deepEqual(await bounds(), { x: -600, y: -500, width: 2400, height: 1800 });
    await doubleTap();
    assert.deepEqual(await bounds(), fit);

    await touch("touchStart", 300, 500);
    await touch("touchMove", 200, 600);
    assert.ok(Math.abs((await bounds()).width - 1600) < 2, "pinch follows finger distance");
    await touch("touchMove", 250, 550);
    await touch("touchEnd");
    const before = await bounds();
    assert.ok(Math.abs(before.width - 1200) < 2, "pinch in keeps the chosen scale");
    await drag();
    assert.ok((await bounds()).x < before.x, "zoomed drag pans the current image");
    assert.equal(await active.getAttribute("src"), first);
    const wheel = await active.evaluate(img => !img.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, ctrlKey: true, deltaY: -60, clientX: 400, clientY: 300,
    })));
    assert.ok(wheel, "the viewer owns trackpad zoom");
    assert.ok((await bounds()).width > before.width);
    await page.waitForTimeout(400);
    assert.equal(await active.getAttribute("src"), first, "no delayed close after gestures");

    await page.mouse.move(400, 300);
    await page.mouse.down();
    await page.keyboard.press("ArrowRight");
    await page.mouse.move(500, 320);
    await page.mouse.up();
    assert.notEqual(await active.getAttribute("src"), first);
    assert.deepEqual(await bounds(), fit);
    await page.keyboard.press("ArrowLeft");
    await drag();
    assert.notEqual(await active.getAttribute("src"), first, "paging resumes at fit");
    await page.mouse.click(400, 300);
    await viewer.waitFor({ state: "detached" });

    // A wheel, even a burst of small pixel deltas, has no finger contacts.
    await open.click();
    await active.waitFor();
    await page.mouse.move(400, 300);
    await page.mouse.wheel(0, 560);
    await page.evaluate(() => {
      window.routeGallery([400, 300, -350, "wheel-y"]);
      for (let i = 0; i < 25; i++) document.querySelector('[role="dialog"]').dispatchEvent(
        new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: -14 }));
    });
    await page.mouse.down();
    await page.mouse.move(400, 90, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(350);
    assert.deepEqual(await bounds(), fit, "ordinary wheel or mouse drag dismissed the viewer");
    await page.evaluate(() => {
      window.routePad("start", -15);
      window.routePad("move", -180);
      window.routePad("end", -180);
    });
    await viewer.waitFor({ state: "detached" });

    await open.click();
    await active.waitFor();
    const pair = (type, y) => cdp.send("Input.dispatchTouchEvent", {
      type, touchPoints: [300, 500].map((x, id) => ({ x, y, id: id + 1 })),
    });
    await pair("touchStart", 270);
    await pair("touchMove", 310);
    await pair("touchMove", 470);
    await touch("touchEnd");
    await viewer.waitFor({ state: "detached" });
  }

  // The animated reel is still moving when the user double-clicks.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.getByRole("button", { name: "全屏查看图片" }).click();
  await viewer.evaluate(el => el.querySelector(".gallery-reel").getAnimations().forEach(a => {
    a.pause();
    a.currentTime = 0;
  }));
  await page.mouse.dblclick(300, 250);
  await viewer.evaluate(el => el.querySelector(".gallery-reel").getAnimations().forEach(a => a.finish()));
  await page.locator(".artwork-viewer[aria-modal]:not([data-zooming])").waitFor();
  assert.deepEqual(await bounds(), { x: -600, y: -500, width: 2400, height: 1800 });
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });

  // Exercise each direction on both full-screen surfaces, with motion enabled.
  const vertical = (type, y) => cdp.send("Input.dispatchTouchEvent", {
    type, touchPoints: y == null ? [] : [{ x: 400, y, id: 1 }],
  });
  const idle = () => page.waitForFunction(() => !document.querySelector("[data-zooming], [data-dismissing]"));
  const pad = (mode, y) => page.evaluate(([mode, y]) => window.routeGallery([400, 300, y, mode]), [mode, y]);
  for (const name of ["全屏查看图片", "查看文件"]) {
    const open = page.getByRole("button", { name });
    for (const direction of [-1, 1]) {
      await open.click();
      await active.waitFor();
      await idle();
      const src = await active.getAttribute("src");
      await vertical("touchStart", 300);
      await vertical("touchMove", 300 + direction * 160);
      const during = await bounds();
      assert.ok(Math.abs(during.y + during.height / 2 - (300 + direction * 160)) < 1);
      assert.ok(during.width < fit.width && during.width > fit.width * .8);
      await vertical("touchCancel");
      await idle();
      assert.deepEqual(await bounds(), fit);
      await vertical("touchStart", 300);
      await vertical("touchMove", 300 + direction * 185);
      await vertical("touchEnd");
      await viewer.waitFor({ state: "detached" });

      await open.click();
      await active.waitFor();
      await idle();
      await pad("pull", 0);
      await pad("move", direction * 180);
      assert.equal(await active.getAttribute("src"), src);
      await page.waitForTimeout(180);
      assert.ok(await viewer.isVisible(), "holding two fingers still must not count as release");
      await pad("cancel", 0);
      await idle();
      assert.deepEqual(await bounds(), fit);
      await pad("pull", direction * 12);
      await pad("move", direction * 160);
      await pad("end", direction * 160);
      await viewer.waitFor({ state: "detached" });
    }
  }
  assert.deepEqual(errors, []);
  console.log("Passed fullscreen zoom, paging, touch and trackpad dismissals, cancellation and mouse wheel isolation");
} finally { await browser.close(); }
