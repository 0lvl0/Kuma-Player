// node tests/desktop/work-images.mjs — one work, one delayed original, no external service.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const home = "http://127.0.0.1:48117/work";
const worker = await build({
  entryPoints: ["src/renderer/hooks/workThumbnail.worker.ts"], write: false, bundle: true, format: "esm",
});
const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.url": JSON.stringify(home) },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { useEffect, useRef, useState } from "react";
    import { WorkImage } from "./src/renderer/components/WorkImageTile";
    import { prepareWorkImages } from "./src/renderer/hooks/workImages";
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
    const url = i => location.origin + "/kuma/" + "b".repeat(32) + "/image" + String(i).padStart(96,"0") + "/file.jpg";
    const file = (path,type,url=path) => ({type,id:path,path,relativePath:path,url});
    const tracks = Array.from({length:30}, (_,i) => file("海岸录音 " + i + ".wav","audio"));
    const images = Array.from({length:17}, (_,i) => file("插图 " + (i+1) + ".jpg","image",url(i+1)));
    const subtitleFiles = tracks.map(t => file(t.path + ".lrc","subtitle"));
    const work = {id:"kikoeru:root-1:coast",sourceType:"kikoeru",title:"沿海慢车",creator:"海岸录音室",language:"zh",
      audioCount:tracks.length,videoCount:0,imageCount:images.length,coverPath:url(0),mediaFiles:[...tracks,...images],subtitleFiles};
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
    const fresh = i => url(i).replace("b".repeat(32), "c".repeat(32));
    function Buffering() {
      const [selected, select] = useState(null);
      const audio = useRef(null);
      useEffect(() => {
        const read = window.dlsitePlayer.readWorkImage;
        let started = 0;
        window.completed = 0;
        window.dlsitePlayer.readWorkImage = async src => {
          if (++started === 2) Object.defineProperty(audio.current, "paused", {value:false, configurable:true});
          const data = await read(src);
          window.completed++;
          return data;
        };
        return prepareWorkImages([2,3,4,5,6].map(i => ({url:fresh(i)})));
      },[]);
      return <main>
        <audio ref={audio}/>
        {[4,5].map(i => <button key={i} onClick={() => select(i)}>查看图片 {i}</button>)}
        {selected && <WorkImage src={fresh(selected)} alt={"大图 " + selected} fetchPriority="high"
          onLoad={e => {e.currentTarget.dataset.ready = "true";}}/>}
      </main>;
    }
    const root = createRoot(document.getElementById("root"));
    root.render(<Fixture/>);
    window.buffering = () => root.render(<Buffering/>);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
const delayed = Promise.withResolvers();
try {
  const page = await browser.newPage({viewport:{width:1180,height:760}});
  page.setDefaultTimeout(5000);
  const errors = [], reads = Array(18).fill(0);
  let active = 0, peak = 0, workers = 0;
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", message => {
    if (message.type() === "error" || message.type() === "warning") errors.push(message.text());
  });
  await page.route(/^https?:/, async route => {
    const request = route.request();
    if (request.url() === home) return route.fulfill({contentType:"text/html",body:'<!doctype html><title>Kuma Player</title><div id="root"></div>'});
    if (request.url() === new URL("./workThumbnail.worker.ts", home).href) {
      workers++;
      return route.fulfill({contentType:"text/javascript",body:worker.outputFiles[0].text});
    }
    const match = request.url().match(/\/image(\d{96})\/file\.jpg$/);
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
  assert.equal(page.url(),home);
  assert.equal(await page.title(),"Kuma Player");
  const photos = (await page.evaluate(() => Array.from({length:18}, (_,i) => {
    const canvas = document.createElement("canvas");
    canvas.width = 800+i;
    canvas.height = i < 3 ? 600 : [2100, 1080, 360, canvas.width][i % 4];
    const context = canvas.getContext("2d");
    context.fillStyle = "hsl(" + i*45 + " 65% 40%)";
    context.fillRect(0,0,canvas.width,canvas.height);
    context.lineWidth = 24;
    context.strokeStyle = "white";
    context.strokeRect(22,22,canvas.width-44,canvas.height-44);
    context.fillStyle = "white";
    context.font = "bold 148px sans-serif";
    context.textAlign = "center";
    context.fillText(String(i),canvas.width/2,canvas.height/2+50);
    return canvas.toDataURL("image/jpeg").split(",")[1];
  }))).map(data => Buffer.from(data,"base64"));
  await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".css")).text});
  await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".js")).text});

  // Warm every image before navigating. One pending read must leave the second slot usable.
  const once = () => assert.deepEqual(reads, Array(18).fill(1));
  const tiles = page.locator(".work-detail-image-grid img");
  await page.waitForFunction(() => document.querySelectorAll(".work-detail-image-grid img[data-artwork=ready]").length === 16);
  assert.equal(workers,1);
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
  assert.ok(await tiles.evaluateAll(images => images.length === 17 && images.every((img,i)=>img === window.tiles[i])));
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
  await page.waitForFunction(() => document.querySelectorAll(".work-detail-image-grid img[data-artwork=ready]").length === 17);
  await tiles.last().scrollIntoViewIfNeeded();
  await tiles.last().hover();
  assert.ok(await tiles.evaluateAll(images => images.every(img => {
    const frame = img.closest(".work-detail-image-preview").getBoundingClientRect();
    const bounds = img.getBoundingClientRect();
    return img.naturalWidth > 0 && getComputedStyle(img).objectFit === "contain" &&
      ["top","left","width","height"].every(key => Math.abs(frame[key]-bounds[key]) < 1);
  })), "all thumbnails fit their frames even when scrolled or hovered");
  assert.equal(await page.locator("vite-error-overlay").count(),0);
  assert.equal(await image(tiles.first(),480),late);
  await page.locator(".work-detail-back").click();
  await page.getByText("查看作品").click();
  assert.equal(await image(page.locator(".work-detail-cover[data-ready]"),800),cover);
  await page.getByRole("tab",{name:/图片/}).click();
  assert.equal(await lightbox(),full);
  once();
  // Both speculative reads finish while audio is buffering. These pending
  // resizes must not occupy either reader when the user makes two choices.
  await page.evaluate(() => window.buffering());
  await page.waitForFunction(() => window.completed === 2);
  for (const n of [4,5]) {
    await page.getByRole("button",{name:"查看图片 " + n}).click();
    await image(page.locator('img[alt="大图 ' + n + '"][data-ready]'),800+n);
  }
  assert.equal(await page.evaluate(() => window.completed),4);
  await page.locator("audio").evaluate(audio => { delete audio.paused; });
  await page.waitForFunction(() => window.completed === 5);
  assert.deepEqual(await page.evaluate(()=>window.actions),[]);
  assert.deepEqual(errors,[]);
  console.log("Passed image warmup, pending swipe, retained panes, player and lightbox reuse, consecutive clicks during audio buffering");
} finally {
  delayed.resolve();
  await browser.close();
}
