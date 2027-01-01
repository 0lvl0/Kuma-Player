// node tests/mobile/artwork-reuse.mjs — the real no-store loopback contract,
// including interrupted card loads and the wrap copies at either end of a reel.
import assert from "node:assert/strict";
import { build } from "esbuild";
import { chromium } from "playwright";

const home = "http://127.0.0.1:54723/";
const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"', "import.meta.url": JSON.stringify(home) },
  loader: { ".jpg": "dataurl", ".png": "dataurl", ".webp": "dataurl" },
  stdin: { resolveDir: process.cwd(), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { createRef } from "react";
    import { MobileNowPlaying } from "./src/renderer/mobile/MobilePlayer";
    import { CardArtwork } from "./src/renderer/components/CardArtwork";
    import { ComicCover } from "./src/renderer/components/ComicCover";
    import { trimCoverPool } from "./src/renderer/hooks/coverPool";
    import "./src/renderer/styles.css";
    import "./src/renderer/focused-shell.css";
    import "./src/renderer/transport.css";
    import "./src/renderer/tauri/mobile.css";
    window.dlsitePlayer = {isTauri:true, isMobile:window.mobile, recoverGateway:async()=>({restarted:false})};
    const view = createRoot(document.getElementById("root"));
    const url = id => location.origin + "/kuma/" + "c".repeat(32) + "/image" + String(id).padStart(96,"0") + "/file.jpg";
    window.card = (kind,id) => view.render(<div className="fs-library-results" style={{width:300,height:420}}><article style={{position:"relative",width:250,height:350}}>
      {kind === "comic" ? <ComicCover key={id} url={url(id)} title={"漫画" + id} immediate />
        : <CardArtwork url={url(id)} alt={"作品" + id} eager />}
    </article></div>);
    const work = {id:"album", title:"测试图集", mediaFiles:Array.from({ length:6 }, (_,i)=>({
      type:"image", url:url(i+1)
    }))};
    const fail = () => { throw Error("Unexpected tap"); };
    window.trim = trimCoverPool;
    window.album = () => view.render(<main className="app-shell" data-tauri-shell="true">
      <section className="workspace">
        <MobileNowPlaying work={work} mediaType="audio" mediaUrl="local" videoRef={createRef()}
          trackName="音轨" currentTimeSeconds={10} durationSeconds={120} subtitleFontScale="medium"
          onBack={fail} onSeekBy={fail} onSeekTo={fail} onTogglePlay={fail}
          queue={[{relativePath:"音轨", path:"音轨"}]} queueIndex={0} availableSubtitles={[]} cues={[]} />
      </section>
    </main>);
  ` },
});

const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  for (const mobile of [false, true]) {
    const page = await browser.newPage({ viewport: mobile ? {width:390,height:844} : {width:1250,height:800},
      isMobile:mobile, hasTouch:mobile });
    page.setDefaultTimeout(6000);
    const errors = [], reads = new Map(), gates = new Map();
    let pressure = false;
    page.on("pageerror", error => errors.push(error.message));
    await page.route("**/*", async route => {
      const url = route.request().url();
      if (url === home) return route.fulfill({contentType:"text/html", body:`<!doctype html>
        <html class="${mobile ? "mobile-app" : ""}"><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
        <body><div id="root"></div></body></html>`});
      const match = url.match(/\/image(\d{96})\/(file|preview)\.jpg$/);
      if (!match) return route.abort();
      const id = Number(match[1]);
      reads.set(id, (reads.get(id) ?? 0) + 1);
      if (id === 1 && reads.get(id) > 1 && !pressure) return route.fulfill({ status: 503 });
      const gate = gates.get(id);
      if (gate) await gate.promise;
      return route.fulfill({headers:{"cache-control":"private, no-store"},contentType:"image/jpeg",body:picture});
    });
    await page.goto(home);
    const picture = Buffer.from(await page.evaluate(mobile => {
      window.mobile = mobile;
      const canvas = document.createElement("canvas");
      canvas.width = 500;
      canvas.height = 320;
      const context = canvas.getContext("2d");
      context.fillStyle = "#57816d";
      context.fillRect(0,0,500,320);
      return canvas.toDataURL("image/jpeg").split(",")[1];
    },mobile),"base64");
    await page.addStyleTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".css")).text});
    await page.addScriptTag({content:bundle.outputFiles.find(f=>f.path.endsWith(".js")).text});
    for (const [kind,id] of [["work",10],["comic",20]]) {
      const gate = Promise.withResolvers();
      gates.set(id,gate);
      const card = async n => {
        await page.evaluate(([kind,n]) => window.card(kind,n), [kind,n]);
        const image = page.locator('img[alt*="' + n + '"]');
        await image.waitFor({state:"attached"});
        return image;
      };
      const requested = page.waitForRequest(req => req.url().includes("/image" + String(id).padStart(96,"0") + "/"));
      const first = await card(id);
      const initial = await first.elementHandle();
      await requested;
      await card(id + 1);
      const restored = await card(id);
      gate.resolve();
      await page.waitForSelector('img[data-ready=true],img[data-artwork=ready]',{state:"attached"});
      assert.ok(await restored.evaluate((image,old) => image === old && image.naturalWidth === 500,initial),
        "return should take over the original " + kind + " image");
      await card(id + 1);
      assert.ok(await (await card(id)).evaluate((image,old) => image === old && image.hasAttribute("data-reused"),initial));
      assert.equal(reads.get(id),1);
    }
    if (mobile) {
      await page.evaluate(() => window.album());
      await page.getByRole("button", {name:"收起播放队列"}).tap();
      await page.locator(".mobile-reading-queue").waitFor({state:"detached"});
      const shown = async n => page.waitForFunction(n => {
        const reel = document.querySelector(".mobile-reel");
        const node = reel?.querySelector(".mobile-slide[data-current=true] img[data-ready]");
        return node?.naturalWidth === 500 && !reel.hasAttribute("data-panning")
          && document.querySelector(".mobile-pages [aria-current]")?.ariaLabel === "查看第 " + n + " 张图片";
      },n);
      const turn = async n => {
        await page.getByRole("button", {name:"查看第 " + n + " 张图片"}).tap();
        await shown(n);
      };
      await shown(1);
      const current = page.locator(".mobile-slide[data-current=true] img");
      const first = await current.elementHandle();
      await turn(2);
      await turn(3);
      await turn(2);
      await turn(1);
      assert.ok(await current.evaluate((image,old) => image === old && image.hasAttribute("data-reused"),first));
      assert.equal(reads.get(1),1, "the first image should survive a no-store round trip");
      assert.equal(reads.get(6),1, "retain a speculative neighbour while the pixel budget allows it");
      await page.locator(".mobile-reel").tap();
      await page.locator(".mobile-art-viewer .mobile-slide[data-current=true] img[data-ready]").waitFor();
      await page.getByRole("button",{name:"关闭图片查看"}).tap();
      await shown(1);
      assert.ok(await current.evaluate((image,old) => image === old,first));
      for (const id of [1,2,6]) assert.equal(reads.get(id),1,
        "fullscreen entry and return should keep the current image and neighbours");
      assert.equal(await page.locator(".mobile-artwork").evaluate(el => el.style.getPropertyValue("--art-ratio")), "1.5625");
      await turn(2);
      await turn(3);
      pressure = true;
      await page.evaluate(() => window.trim());
      await shown(3);
      await turn(2);
      await turn(1);
      assert.equal(reads.get(1),2, "memory pressure should evict parked originals only");
    }
    assert.deepEqual(errors,[]);
    console.log(mobile ? "Mobile cards and reel" : "Desktop cards", "passed no-store returns", Object.fromEntries(reads));
    await page.close();
  }
} finally { await browser.close(); }
