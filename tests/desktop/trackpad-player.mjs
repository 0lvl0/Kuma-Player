// Run with node tests/desktop/trackpad-player.mjs. No audio device or service is used.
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
    import { useState } from "react";
    import { NowPlayingView } from "./src/renderer/components/NowPlayingView";
    import { useNowPlayingQueue } from "./src/renderer/hooks/useNowPlayingQueue";
    import { gallerySwipeRouter } from "./src/renderer/hooks/reelGesture";
    import { DesktopPages } from "./src/renderer/mobile/MobilePages";
    import { useMobileBack } from "./src/renderer/mobile/useMobileBack";
    import cover from "./build/icon-source.png";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    window.dlsitePlayer = { isTauri: true, platform: "darwin", nativeGallerySwipes: true };
    window.pan = gallerySwipeRouter();
    const queue = Array.from({length: 48}, (_, i) => ({type:"audio", path:String(i), relativePath:"路途 " + i + ".wav"}));
    const work = { id:"test", title:"山间来信", coverPath:cover, mediaFiles:[{type:"image", url:"/delayed.png"}] };
    const cues = [{startMs:0,endMs:60000,sourceText:"雨后的松林"}];
    function Player() {
      const [open, show] = useState(true);
      const [lyrics, setLyrics] = useState(true);
      window.noLyrics = () => setLyrics(false);
      const detailQueue = useNowPlayingQueue({enabled:open, hasLyrics:lyrics, queueLength:queue.length});
      useMobileBack(false, () => {show(false);return true});
      return <>
        <DesktopPages catalog={<div id="catalog">最近播放</div>} playerOpen={open}/>
        {open && <NowPlayingView work={work} mediaType="audio" mediaUrl="fixture" playing
          currentTimeSeconds={12} durationSeconds={60} subtitleFontScale="medium" cues={lyrics?cues:[]}
          availableSubtitles={[]} queue={queue} queueIndex={35} queueLength={queue.length} detailQueue={detailQueue}
          onSeekTo={() => window.action="seek"} onPlayQueueItem={() => window.action="play"}/>}
      </>;
    }
    createRoot(document.querySelector(".workspace")).render(<Player />);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const reduced of [false, true]) {
    const page = await browser.newPage({viewport:{width:1180,height:760}, reducedMotion: reduced ? "reduce" : "no-preference"});
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(4000);
    const gate = Promise.withResolvers();
    await page.route("**/*", async r => {
      if (r.request().url().endsWith("/delayed.png")) {
        await gate.promise;
        return r.fulfill({path:fileURLToPath(new URL("../../build/icon-dark.png", import.meta.url))});
      }
      return r.fulfill({contentType:"text/html",body:'<!doctype html><html data-theme="light"><title>Kuma Player</title><main class="app-shell" data-cream-player><aside></aside><section class="workspace"></section></main>'});
    });
    await page.goto("https://player.invalid/audio");
    await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".css")).text});
    await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".js")).text});
    await page.locator(".gallery-reel img[data-ready]").first().waitFor();
    const gesture = async (selector, distance, phase = "end") => page.evaluate(({selector,distance,phase}) => {
      const target = document.querySelector(selector);
      const r = target.getBoundingClientRect();
      const x = r.left + r.width / 2, y = innerHeight - r.top - r.height / 2;
      window.pan([x,y,Math.sign(distance)*8,"start"]);
      window.pan([5,5,distance,"move"]);
      const strip = document.querySelector(".now-playing-content");
      const blocked = (deltaX, deltaY, ctrlKey = false) => !target.dispatchEvent(
        new WheelEvent("wheel", { deltaX, deltaY, ctrlKey, bubbles: true, cancelable: true }));
      const snapshot = { offset: parseFloat(strip.style.translate)||0, departing: !!document.querySelector("[data-departing]") };
      const claimed = strip.hasAttribute("data-turning") || snapshot.departing || selector === ".gallery-reel";
      if (claimed && (!blocked(10, 0) || blocked(0, 10) || blocked(10, 0, true))) {
        throw Error("Incorrect wheel handling during " + selector);
      }
      window.pan([5,5,distance,phase]);
      if (blocked(10, 0)) throw Error("Wheel listener still active after " + phase);
      return snapshot;
    },{selector,distance,phase});
    const idle = () => page.waitForFunction(()=>!document.querySelector("[data-departing],[data-turning],[data-moving]"));
    const queue = page.locator(".now-playing-inline-queue");
    const lyrics = page.locator(".now-playing-lyrics");
    const test = await gesture(".now-playing-lyrics", 180, "cancel");
    assert.equal(test.offset, reduced ? 0 : -180);
    await idle();
    assert.equal(await lyrics.getAttribute("inert"),null);
    await gesture(".now-playing-lyrics",180);
    await idle();
    assert.equal(await queue.getAttribute("inert"),null);
    assert.ok(await queue.locator(".player-queue-list").evaluate(el=>el.scrollTop>0));
    await gesture(".now-playing-inline-queue",-180);
    await idle();
    assert.equal(await lyrics.getAttribute("inert"),null);
    assert.equal((await gesture(".now-playing-lyrics",-180,"cancel")).departing,!reduced);
    await idle();
    await gesture(".now-playing-gallery-thumbnails",-180);
    await gesture(".gallery-reel",220);
    await idle();
    const shimmer = await page.locator(".gallery-wait:not([aria-hidden])").evaluate(el=>{
      const style=getComputedStyle(el,"::after");
      return [style.animationName,style.animationDuration,style.backgroundImage,style.borderWidth];
    });
    assert.deepEqual(shimmer.slice(0,2), reduced ? ["none","0s"] : ["gallery-shimmer","2.6s"]);
    assert.match(shimmer[2],/linear-gradient/);
    assert.equal(shimmer[3],"0px");
    gate.resolve();
    await page.locator(".gallery-reel img[data-ready]:not([aria-hidden])").waitFor();
    assert.equal(await page.locator(".gallery-wait:visible").count(),0);
    await page.evaluate(()=>window.noLyrics());
    await page.waitForSelector(".now-playing-inline-queue:not([inert])");
    assert.equal((await gesture(".now-playing-work-title",-200,"cancel")).departing,!reduced);
    await idle();
    assert.equal((await gesture(".now-playing-inline-queue",-220)).departing,false);
    await idle();
    await lyrics.getByText("暂未识别到字幕").waitFor();
    assert.equal((await gesture(".now-playing-lyrics",-220)).departing,!reduced);
    await page.locator("#catalog").waitFor();
    assert.equal(await page.evaluate(()=>window.action),undefined);
    assert.deepEqual(errors,[]);
    console.log("Passed trackpad queue, subtitle, no-lyrics, shimmer and return checks, reduced =",reduced);
    await page.close();
  }
} finally {
  await browser.close();
}
