// node tests/desktop/work-images.mjs — one work, one delayed original, no external service.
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
    import { WorkDetail } from "./src/renderer/components/WorkDetail";
    import { MediaViewer } from "./src/renderer/components/MediaViewer";
    import { PlayerBar } from "./src/renderer/components/PlayerBar";
    import { NowPlayingView } from "./src/renderer/components/NowPlayingView";
    import { useImageLightbox } from "./src/renderer/hooks/useImageLightbox";
    import { gallerySwipeRouter } from "./src/renderer/hooks/reelGesture";
    import { DesktopPages } from "./src/renderer/mobile/MobilePages";
    import { useMobileBack } from "./src/renderer/mobile/useMobileBack";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";

    window.pan = gallerySwipeRouter();
    window.actions = [];
    const unexpected = () => window.actions.push("unexpected");
    window.dlsitePlayer = { isTauri:true, platform:"darwin", nativeGallerySwipes:true,
      readWorkImage: async url => (await fetch(url)).arrayBuffer() };
    const url = i => location.origin + "/kuma/" + "b".repeat(32) + "/image" + String(i).repeat(96) + "/file.jpg";
    const file = (path,type,url=path) => ({type,id:path,path,relativePath:path,url});
    const tracks = Array.from({length:8}, (_,i) => file("海岸录音 " + i + ".wav","audio"));
    const images = Array.from({length:7}, (_,i) => file("插图 " + (i+1) + ".jpg","image",url(i+1)));
    const subtitleFiles = tracks.map(t => file(t.path + ".lrc","subtitle"));
    const work = {id:"kikoeru:root-1:coast",sourceType:"kikoeru",title:"沿海慢车",creator:"海岸录音室",language:"zh",
      audioCount:tracks.length,videoCount:0,imageCount:7,coverPath:url(0),mediaFiles:[...tracks,...images],subtitleFiles};
    function Fixture() {
      const [detail,show] = useState(true);
      const [open,play] = useState(false);
      const close = () => { open ? play(false) : show(false); return true; };
      useMobileBack(false, close);
      const box = useImageLightbox();
      const videoRef = useRef(null);
      const bar = <PlayerBar currentMediaType="audio" workId={work.id} workTitle={work.title} coverPath={work.coverPath}
        trackName={tracks[0].path} audioRef={useRef(null)} videoRef={videoRef} hideWorkInfo={open}
        onOpenNowPlaying={() => play(true)} onNext={unexpected} togglePlay={unexpected}/>;
      const page = detail && <>
        <WorkDetail work={work} activeAudio={tracks[0]} onBack={close} onRefreshFiles={unexpected} onSelectSubtitle={unexpected}
          onSelectMedia={file => file.type === "image" ? box.openLightbox(images,file) : unexpected()}/>
        <MediaViewer workId={work.id} allImages={box.images} currentImageIndex={box.index}
          lightboxOpen={box.open} onCloseLightbox={box.closeLightbox}/>
      </>;
      return <AppShell activeView="recent" player={bar} playerExpanded={open} onNavigate={unexpected} onEnqueue={unexpected}>
        <DesktopPages catalog={<button onClick={() => show(true)}>查看作品</button>} detail={page} playerOpen={open}/>
        {open && <NowPlayingView work={work} mediaType="audio" mediaUrl={tracks[0].url} playing={false} videoRef={videoRef}
          currentTimeSeconds={12} durationSeconds={185} subtitleFontScale="medium" cues={[]} availableSubtitles={subtitleFiles}
          queue={tracks} queueLength={tracks.length} queueIndex={0} detailQueue={{visible:false}}
          onSeekTo={unexpected} onPlayQueueItem={unexpected} onBack={close}/>}
      </AppShell>;
    }
    createRoot(document.getElementById("root")).render(<Fixture/>);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const delayed = Promise.withResolvers();
try {
  const page = await browser.newPage({viewport:{width:1180,height:760}});
  page.setDefaultTimeout(5000);
  const errors = [], reads = Array(8).fill(0);
  let active = 0, peak = 0;
  page.on("pageerror", e => errors.push(e.message));
  const home = "http://127.0.0.1:48117/work";
  await page.route("**/*", async route => {
    const request = route.request();
    if (request.url() === home) return route.fulfill({contentType:"text/html",body:'<!doctype html><div id="root"></div>'});
    const match = request.url().match(/\/image([0-7])\1{95}\/file\.jpg$/);
    if (!match || request.resourceType() !== "fetch") {
      errors.push(request.url());
      return route.abort();
    }
    const index = Number(match[1]);
    reads[index]++;
    peak = Math.max(peak, ++active);
    if (index === 1) await delayed.promise;
    await route.fulfill({contentType:"image/jpeg",headers:{"cache-control":"private, no-store"},body:photos[index]});
    active--;
  });
  await page.goto(home);
  const photos = (await page.evaluate(() => Array.from({length:8}, (_,i) => {
    const canvas = document.createElement("canvas");
    canvas.width = 800+i;
    canvas.height = 600;
    const context = canvas.getContext("2d");
    context.fillStyle = "hsl(" + i*45 + " 65% 40%)";
    context.fillRect(0,0,canvas.width,600);
    return canvas.toDataURL("image/jpeg").split(",")[1];
  }))).map(data => Buffer.from(data,"base64"));
  await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".css")).text});
  await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".js")).text});

  // Warm every image before navigating. One pending read must leave the second slot usable.
  const once = () => assert.deepEqual(reads, Array(8).fill(1));
  const tiles = page.locator(".work-detail-image-grid img");
  await page.waitForFunction(() => document.querySelectorAll(".work-detail-image-grid img[data-artwork=ready]").length === 6);
  await page.getByRole("tab",{name:/音轨/,selected:true}).waitFor();
  once();
  assert.equal(peak,2);
  assert.equal(active,1);
  await tiles.evaluateAll(images => { window.tiles = images; });
  const image = async (locator,width) => {
    await locator.waitFor();
    const [actual,src] = await locator.evaluate(img => [img.naturalWidth,img.src]);
    assert.equal(actual,width);
    assert.match(src,/^blob:/);
    return src;
  };
  const cover = await image(page.locator(".work-detail-cover[data-ready]"),800);
  const turn = async (distance, target) => {
    const offset = await page.evaluate(distance => {
      const strip = document.querySelector(".work-detail-strip");
      const rect = strip.getBoundingClientRect();
      window.pan([rect.left+rect.width/2, innerHeight-rect.top-35, Math.sign(distance)*14, "start"]);
      window.pan([5,5,distance,"move"]);
      const x = parseFloat(strip.style.translate);
      window.pan([5,5,distance,"end"]);
      return x;
    },distance);
    assert.equal(offset,-distance);
    await page.locator(".work-detail-strip:not([data-turning]) [role=tabpanel][data-detail-pane="+target+"]").waitFor();
  };
  await turn(180,"images");
  for (let i=0; i<2; ++i) {
    await turn(180,"subtitles");
    await turn(180,"files");
    await turn(-180,"subtitles");
    await turn(-180,"images");
  }
  assert.ok(await tiles.evaluateAll(images => images.length === 7 && images.every((img,i)=>img === window.tiles[i])));
  const thumb = await image(tiles.nth(1),480);
  const lightbox = async () => {
    await page.locator(".work-detail-image-card").nth(1).click();
    const src = await image(page.locator(".lightbox-slide:not([aria-hidden]) img[data-loaded=true]"),802);
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({state:"detached"});
    return src;
  };
  const full = await lightbox();
  assert.notEqual(full,thumb);
  await page.locator(".player-info").click();
  const strip = page.locator(".now-playing-gallery-thumbnail");
  const selected = page.locator(".now-playing-gallery img[data-ready]:not([aria-hidden])");
  assert.equal(await image(selected,800),cover);
  await strip.nth(1).click();
  await page.locator(".now-playing-gallery .gallery-wait:not([aria-hidden])").waitFor();
  assert.equal(await selected.count(),0);
  await strip.nth(2).click();
  assert.equal(await image(strip.nth(2).locator("img[data-artwork=ready]"),480),thumb);
  assert.equal(await image(selected,802),full);
  // Completing the older request must not replace the currently selected image.
  once();
  delayed.resolve();
  const late = await image(strip.nth(1).locator("img[data-artwork=ready]"),480);
  assert.equal(await image(selected,802),full);
  await page.locator(".now-playing-toolbar > button").click();
  await page.getByRole("tab",{name:/图片/,selected:true}).waitFor();
  await page.waitForFunction(() => document.querySelectorAll(".work-detail-image-grid img[data-artwork=ready]").length === 7);
  assert.equal(await image(tiles.first(),480),late);
  await page.locator(".work-detail-back").click();
  await page.getByText("查看作品").click();
  assert.equal(await image(page.locator(".work-detail-cover[data-ready]"),800),cover);
  await page.getByRole("tab",{name:/图片/}).click();
  assert.equal(await lightbox(),full);
  once();
  assert.deepEqual(await page.evaluate(()=>window.actions),[]);
  assert.deepEqual(errors,[]);
  console.log("Passed work image warmup, pending swipe, retained panes, player and lightbox reuse");
} finally {
  delayed.resolve();
  await browser.close();
}
