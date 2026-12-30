// macOS arm64: node tests/mobile/ios-tracking-ipc.mjs <booted iOS simulator UDID>
// Exercise the real Tauri bridge during UIKit tracking. A disposable empty profile
// makes both catalog commands fail locally, isolating IPC from network latency.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const id = process.argv[2];
const sim = (...args) => execFileSync("xcrun", ["simctl", ...args], {encoding:"utf8"}).trim();
const {devices} = JSON.parse(sim("list", "devices", "booted", "-j"));
assert.ok(Object.entries(devices).some(([os, rows]) => os.includes(".iOS-") &&
  rows.some(row => row.udid === id && row.state === "Booted")), "Specify a booted iOS simulator UDID");

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "kuma-ipc-"));
const bundle = "org.kumaplayer.tracking-" + randomUUID().toLowerCase();
const path = name => join(dir, name);
const read = name => readFileSync(path(name), "utf8");
const write = (name, text) => writeFileSync(path(name), text);
const build = (bin, ...args) => execFileSync(bin, args, {
  cwd: dir, stdio: ["ignore", "ignore", "inherit"],
  env: {...process.env, CARGO_TARGET_DIR: path("target"), IPHONEOS_DEPLOYMENT_TARGET:"16.0",
    CARGO_PROFILE_DEV_DEBUG:"0", KUMA_MOBILE_BUILD:"1"},
});
let installed = false;
try {
  for (const name of ["Cargo.lock", "Cargo.toml", "src-tauri", "crates", "package.json", "build"]) {
    cpSync(join(root, name), path(name), {recursive:true});
  }
  const config = "src-tauri/tauri.ios.conf.json";
  write(config, JSON.stringify({...JSON.parse(read(config)), identifier:bundle}));
  mkdirSync(path("dist-tauri"));
  write("dist-tauri/index.html", '<!doctype html><title>Starting</title><script src="probe.js"></script>');
  write("dist-tauri/probe.js", `
    const results = [];
    async function probe(round) {
      await Promise.all([
        ["app:version", null],
        ["kikoeru:listWorks", {rootId:1, page:2, pageSize:40}],
        ["voiceComic:listWorks", {sourceId:"empty", mode:"page", cursor:null, limit:40}]
      ].map(async ([channel, payload]) => {
        const start = Date.now();
        let reply = "OK";
        try { await window.__TAURI_INTERNALS__.invoke("player", {channel, payload}); }
        catch (err) { reply = String(err); }
        results.push({round, channel, reply, start, end:Date.now()});
      }));
      if (round === 0) document.title = "Ready";
      if (results.length === 12) document.title = "Done";
    }
    probe(0);
  `);

  const main = "src-tauri/ios/KumaPlayer/main.swift";
  write(main, read(main).replace(/\nstartApp\(\)\s*$/, `
import WebKit
func findWeb(_ view:UIView) -> WKWebView? {
    if let web = view as? WKWebView { return web }
    for child in view.subviews { if let web = findWeb(child) { return web } }
    return nil
}
var exited = 0
Timer.scheduledTimer(withTimeInterval:0.1, repeats:true) { timer in
    guard let web = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene })
        .flatMap({ $0.windows }).compactMap(findWeb).first else { return }
    if web.title == "Ready" && exited == 0 {
        for n in 1...2 {
            let call = Timer(fire:Date(timeIntervalSinceNow:n == 1 ? 0.10 : 0.55), interval:0, repeats:false) { _ in
                precondition(RunLoop.main.currentMode == .tracking)
                web.evaluateJavaScript("probe(" + String(n) + "); void 0")
            }
            RunLoop.main.add(call, forMode:.tracking)
        }
        let stop = Date(timeIntervalSinceNow:1.60)
        while Date() < stop { _ = RunLoop.main.run(mode:.tracking, before:stop) }
        exited = Int(Date().timeIntervalSince1970 * 1000)
        web.evaluateJavaScript("history.replaceState({}, '', '/subtitle.html'); setTimeout(()=>probe(3),150)")
    } else if web.title == "Done" {
        timer.invalidate()
        web.evaluateJavaScript("JSON.stringify(results)") { json, _ in
            guard let rows = json as? String else { return }
            let out = URL(fileURLWithPath:NSTemporaryDirectory()).appendingPathComponent("ipc.txt")
            try? (String(exited) + " " + rows).write(to:out, atomically:true, encoding:.utf8)
        }
    }
}
startApp()
`));
  build("cargo", "build", "--locked", "-p", "kuma-tauri", "--lib", "--features", "smoke", "--target", "aarch64-apple-ios-sim");
  build("xcodebuild", "-project", "src-tauri/ios/KumaPlayer.xcodeproj", "-scheme", "KumaPlayer", "-configuration", "Debug",
    "-destination", "platform=iOS Simulator,id=" + id, "-derivedDataPath", path("target/xcode"),
    "ARCHS=arm64", "CODE_SIGNING_ALLOWED=NO", "PRODUCT_BUNDLE_IDENTIFIER=" + bundle, "build");
  const app = path("target/xcode/Build/Products/Debug-iphonesimulator/KumaPlayer.app");
  assert.equal(execFileSync("plutil", ["-extract", "CFBundleIdentifier", "raw", app + "/Info.plist"], {encoding:"utf8"}).trim(), bundle);
  sim("install", id, app);
  installed = true;
  const file = join(sim("get_app_container", id, bundle, "data"), "tmp/ipc.txt");
  sim("launch", id, bundle);
  for (let n = 0; n < 120 && !existsSync(file); n++) await sleep(250);
  assert.ok(existsSync(file), "Timed out waiting for the IPC probe");
  const output = readFileSync(file, "utf8");
  const exited = Number(output.split(" ", 1)[0]);
  const rows = JSON.parse(output.slice(output.indexOf(" ") + 1));
  console.table(rows.map(({round, channel, start, end}) => ({round, channel, ms:end-start})));
  assert.equal(rows.length, 12);
  for (const row of rows) {
    if (row.round === 3) assert.equal(row.reply, "不允许的播放器页面。");
    else if (row.channel === "app:version") assert.equal(row.reply, "OK");
    else assert.match(row.reply, /来源不存在|音声漫画功能已关闭/);
    if ([1,2].includes(row.round)) assert.ok(row.end < exited, row.channel + " waited for tracking to end");
  }
} finally {
  try { if (installed) sim("uninstall", id, bundle); }
  finally { rmSync(dir, {recursive:true, force:true}); }
}
