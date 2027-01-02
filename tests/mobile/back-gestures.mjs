// node tests/mobile/back-gestures.mjs. Real touch arbitration and animation
// playback are required for this test, including edge gestures.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

const bundle = await build({
  bundle: true, write: false, minify: true, jsx: "automatic", outdir: "memory",
  define: { "process.env.NODE_ENV": '"production"' },
  stdin: { resolveDir: fileURLToPath(new URL("../../", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from "react-dom/client";
    import { useEffect, useState } from "react";
    import { useMobileBack } from "./src/renderer/mobile/useMobileBack";
    import { MobilePage, MobilePages } from "./src/renderer/mobile/MobilePages";
    import { ModalDialog } from "./src/renderer/components/ModalDialog";
    function Fixture() {
      const [state, set] = useState("detail");
      const [preview, show] = useState(false);
      const home = state === "recent";
      const settings = state === "preference" || state === "settings";
      const player = ["player", "queue", "dialog"].includes(state);
      const detail = player || state === "detail";
      const dismiss = useMobileBack(true, () => {
        if (home) return false;
        set(player ? "detail" : detail ? "offline" : "recent");
        return true;
      }, phase => {
        show(phase === "start");
        if (phase === "commit") set("detail");
      });
      useEffect(() => {
        const key = event => {
          if (state === "queue" && event.key === "Escape" && !event.defaultPrevented) {
            event.preventDefault();
            set("player");
          }
        };
        document.addEventListener("keydown", key);
        window.go = set;
        window.dismiss = dismiss;
        window.state = state;
        return () => document.removeEventListener("keydown", key);
      }, [state]);
      const sections = <>
        <MobilePage name="index" covered={state === "preference"}>目录</MobilePage>
        {state === "preference" && <MobilePage name="preference" covered={false}>
          <button className="mobile-settings-back" data-page-back onClick={() => dismiss(() => set("settings"))}>上一级</button>
        </MobilePage>}
      </>;
      return <main className="workspace">
        <MobilePages view={home ? "recent" : settings ? "settings" : "offline"}
          catalog={settings ? sections : <div className="list"><div>列表</div></div>}
          detail={detail && <div>详情</div>} playerOpen={player} preview={preview} />
        {player && <section className="mobile-player">
          {(state === "queue" || state === "dialog") && <div className="mobile-reading-queue" />}
        </section>}
        {state === "dialog" && <ModalDialog titleId="dialog" onClose={() => set("queue")}>
          <h2 id="dialog">选项</h2>
        </ModalDialog>}
      </main>;
    }
    createRoot(document.getElementById("root")).render(<Fixture/>);
  ` },
});
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH });
try {
  const page = await browser.newPage({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(3000);
  const cdp = await page.context().newCDPSession(page);
  const wait = state => page.waitForFunction(s => window.state === s && !document.querySelector("[data-departing]"), state);
  const mount = async platform => {
    await page.goto("about:blank");
    await page.setContent('<!doctype html><html class="mobile-app"><meta name="viewport" content="width=device-width,initial-scale=1"><body><div id="root"></div></body></html>');
    await page.evaluate(platform => {
      window.dlsitePlayer = {platform};
      window.addEventListener("touchmove", e => { if (e.defaultPrevented) window.blocked = true; });
    }, platform);
    await page.addStyleTag({content: bundle.outputFiles.find(f => f.path.endsWith(".css")).text +
      `body { margin:0 } .workspace, .dialog-overlay, .dialog-box, .mobile-player { position:fixed; inset:0 }
       .list { height:100%; overflow:auto } .list > div { height:4000px }
       #probe { position:fixed; inset:180px 0 auto; height:90px; margin:0; width:100% }`});
    await page.addScriptTag({content: bundle.outputFiles.find(f => f.path.endsWith(".js")).text});
    await wait("detail");
  };
  const go = async state => { await page.evaluate(s => window.go(s), state); await wait(state); };
  const touch = (type, x, y = 220, timestamp) => cdp.send("Input.dispatchTouchEvent", {
    type, timestamp, touchPoints: x === undefined ? [] : [{x, y, id: 1}],
  });
  const start = async (side, x = side === 1 ? 5 : 388) => {
    await page.evaluate(() => { window.blocked = false; });
    await touch("touchStart", x);
    return (distance, down = 0) => touch("touchMove", x + side * distance, 220 + down);
  };
  const swipe = async (side, x) => {
    const move = await start(side, x);
    await move(48);
    await move(187);
    await touch("touchEnd");
  };
  const untouched = async state => {
    assert.deepEqual(await page.evaluate(() => [window.state, !!window.blocked,
      !!document.querySelector("[data-departing], [data-revealed]")]), [state, false, false]);
  };
  // Timestamp the last pair of real touch events so release velocity is
  // independent of the machine's rendering speed.
  const release = async (direction, from, to, elapsedMs, expected) => {
    await go("detail");
    const x = direction === 1 ? 5 : 388;
    const time = Date.now() / 1000;
    const last = time + .04 + elapsedMs / 1000;
    await touch("touchStart", x, 220, time);
    await touch("touchMove", x + direction * from, 220, time + .04);
    await touch("touchMove", x + direction * to, 220, last);
    const displayed = await page.evaluate(() => {
      const panel = document.querySelector("[data-departing]");
      window.addEventListener("touchend", () => {
        const first = panel.getAnimations().flatMap(a => a.effect.getKeyframes()).find(k => k.translate);
        window.settleFrom = parseFloat(first?.translate);
      }, { once: true });
      return parseFloat(panel.style.translate);
    });
    await touch("touchEnd", undefined, 220, last + .01);
    assert.equal(await page.evaluate(() => window.settleFrom), displayed, "Settle from the position on screen");
    await wait(expected);
  };
  await mount("ios");
  {
    const direction = 1;
    await go("detail");
    const move = await start(direction);
    const drag = async distance => {
      await move(distance);
      const [front, back] = await page.evaluate(() => ["[data-departing]", "[data-revealed]"].map(selector =>
        parseFloat(document.querySelector(selector)?.style.translate)));
      const under = .21 * (front - page.viewportSize().width * direction);
      assert.ok(Math.abs(back - under) < .01, "Both layers must follow the same offset");
      return front * direction;
    };
    assert.equal(await drag(50), 50);
    assert.equal(await drag(100), 100);
    const jitter = [];
    for (const dx of [102, 98, 102, 98, 102, 98]) jitter.push(await drag(dx));
    const span = Math.max(...jitter) - Math.min(...jitter);
    assert.ok(span > 0 && span < 1.5, "Dampen a 4px wobble without freezing: " + jitter);
    let previous = jitter.at(-1);
    for (let dx = 100; dx <= 108; dx++) {
      const current = await drag(dx);
      assert.ok(previous < current && current <= dx && dx - current < 2, "A slow drag must keep advancing");
      previous = current;
    }
    assert.equal(await drag(184), 184);
    assert.equal(await drag(72), 72, "A deliberate reversal must track immediately");
    await touch("touchCancel");
    await wait("detail");
    assert.equal(await page.locator("[data-revealed]").count(), 0);
    const short = await start(direction);
    await short(28);
    await touch("touchEnd");
    await wait("detail");
    await release(direction, 40, 60, 25, "offline"); // Short flick.
    await release(direction, 170, 148, 30, "detail"); // Reverse beyond the distance threshold.
    await release(direction, 120, 122, 40, "offline"); // Finger crosses 31% before the damped panel.
    await go("detail");
    await swipe(direction);
    await wait("offline");
    await swipe(direction);
    await wait("recent");
    await swipe(direction);
    await untouched("recent");
  }
  await go("dialog");
  for (const state of ["queue", "player", "detail", "offline"]) {
    const before = await page.evaluate(() => window.state);
    await swipe(-1);
    await untouched(before);
    await swipe(1);
    await wait(state);
  }
  await swipe(-1);
  await untouched("offline");
  await go("preference");
  await page.locator('[data-page="preference"]').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
  await swipe(-1);
  await untouched("preference");
  await swipe(1);
  await wait("settings");
  await go("detail");
  const reverse = await start(1);
  await reverse(180);
  await reverse(28);
  await touch("touchEnd");
  await wait("detail");
  for (const event of ["resize", "blur", "visibilitychange"]) {
    await go("detail");
    await page.evaluate(event => {
      window.blocked = false;
      window.dismiss(() => window.go("offline"));
      if (!document.querySelector("[data-departing]")) throw Error("Missing exit transition");
      (event === "visibilitychange" ? document : window).dispatchEvent(new Event(event));
    }, event);
    await wait("offline");
    await untouched("offline");
  }
  await go("detail");
  const interrupted = await start(1);
  await interrupted(180);
  await page.evaluate(() => window.dispatchEvent(new Event("resize")));
  await touch("touchEnd");
  await wait("detail");
  const stale = await start(1);
  await stale(180);
  await page.evaluate(() => window.go("dialog"));
  await page.locator('[role="dialog"]').waitFor();
  await touch("touchEnd");
  await wait("dialog");
  await page.evaluate(() => window.dismiss());
  await wait("queue");
  await go("dialog");
  for (const state of ["queue", "player", "detail", "offline"]) {
    await page.evaluate(() => window.dismiss());
    await wait(state);
  }
  await swipe(-1, 350);
  await untouched("offline");
  const vertical = await start(-1);
  await vertical(10, -40);
  await vertical(26, -115);
  await touch("touchEnd");
  await untouched("offline");
  await page.waitForFunction(() => document.querySelector(".mobile-page:not([inert]) .list").scrollTop > 0);
  for (const kind of ["range", "slider", "mobile-reel", "gallery-reel", "mobile-queue-handle",
    "mobile-transport", "mobile-tabs", "mobile-mini", "draggable", "scroll", "opt-out"]) {
    await page.evaluate(kind => {
      const node = document.createElement(kind === "range" ? "input" : "div");
      node.id = "probe";
      node.className = kind;
      if (kind === "range") node.type = "range";
      if (kind === "slider") node.role = "slider";
      if (kind === "draggable") node.draggable = true;
      if (kind === "opt-out") node.dataset.noSwipeBack = "";
      if (kind === "scroll") {
        node.style.overflowX = "auto";
        node.innerHTML = '<div style="height:90px;width:1000px"></div>';
      }
      document.body.appendChild(node);
    }, kind);
    await swipe(1);
    await untouched("offline");
    await page.locator("#probe").evaluate(node => node.remove());
  }
  // A change in motion preference intentionally cancels a drag in progress.
  // Wait for that notification before starting the reduced-motion gesture.
  await page.evaluate(() => {
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    window.reducedReady = motion.matches;
    motion.addEventListener("change", event => { window.reducedReady = event.matches; }, { once: true });
  });
  await page.emulateMedia({reducedMotion: "reduce"});
  await page.waitForFunction(() => window.reducedReady);
  await go("detail");
  await swipe(-1);
  await untouched("detail");
  const reduced = await start(1);
  await reduced(168);
  assert.equal(await page.locator("[data-departing], [data-revealed]").count(), 0);
  await touch("touchEnd");
  await wait("offline");
  await page.emulateMedia({reducedMotion: "no-preference"});
  await mount("android");
  await swipe(-1);
  await untouched("detail");
  const press = () => page.evaluate(() => window.dispatchEvent(new Event("kuma:android-back", {cancelable:true})));
  for (const state of ["offline", "recent"]) {
    assert.equal(await press(), false);
    assert.ok(await page.evaluate(() => document.querySelector("[data-departing]").getAnimations()
      .some(a => parseFloat(a.effect.getKeyframes().at(-1).translate) > 0)), "Android system Back exits to the right");
    await wait(state);
  }
  assert.equal(await press(), true);
  assert.deepEqual(errors, []);
  console.log("Passed mobile back edges, gesture conflicts, layer order, reduced motion and Android system back.");
} finally { await browser.close(); }
