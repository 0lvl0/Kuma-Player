import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updateCounter } from "../tools/build-counter.mjs";
import { tauriDesktopBuild } from "../tools/desktop-build.mjs";

test("构建工具与锁文件统一声明 Node.js 24 起步", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  assert.equal(manifest.engines?.node, ">=24.0.0");
  assert.deepEqual(lock.packages[""].engines, manifest.engines);
});

test("异常退出后仍可分配编号，多个进程不会领到同一编号", async t => {
  const projectDir = project(t);
  const file = join(projectDir, "state", "android-version-code");
  const counter = JSON.stringify(new URL("../tools/build-counter.mjs", import.meta.url).href);
  const abandoned = spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { updateCounter } from ${counter}; updateCounter(process.argv[1], () => process.exit(42))`, file]);
  assert.equal(abandoned.status, 42);
  writeFileSync(file + ".pending", "partial");
  const script = `import { updateCounter } from ${counter}; console.log(updateCounter(process.argv[1], current => Number(current) + 1))`;
  const builds = await Promise.all(Array.from({ length: 6 }, () =>
    promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, file])));
  assert.deepEqual(builds.map(result => Number(result.stdout.trim())).sort(), [1, 2, 3, 4, 5, 6]);
  assert.equal(readFileSync(file, "utf8").trim(), "6");
});

function project(t) {
  const projectDir = mkdtempSync(join(tmpdir(), "kuma-build-"));
  t.after(() => rmSync(projectDir, { recursive: true, force: true }));
  return projectDir;
}

test("计数更新被拒绝时不覆盖原始文件", t => {
  const file = join(project(t), "android-version-code");
  writeFileSync(file, "12x");
  assert.throws(() => updateCounter(file, current => {
    if (!Number.isInteger(Number(current))) throw new Error("计数无效");
    return Number(current) + 1;
  }), /计数无效/);
  assert.equal(readFileSync(file, "utf8"), "12x");
});

function setTauriBuild(dir, bundleVersion) {
  mkdirSync(join(dir, "src-tauri"), { recursive: true });
  writeFileSync(join(dir, "src-tauri", "tauri.conf.json"),
    JSON.stringify({ bundle: { macOS: { bundleVersion } } }));
}

test("Tauri 桌面端从同一份配置读取编号，重复构建和旧的本地计数都不会改变它", t => {
  const mac = project(t);
  const win = project(t);
  mkdirSync(join(win, "state"));
  const old = join(win, "state", "desktop-build-number-next-0.2.5");
  writeFileSync(old, "52\n");
  for (const dir of [mac, win]) {
    for (const build of ["3", "3", "4", "3"]) {
      setTauriBuild(dir, build);
      assert.equal(tauriDesktopBuild(dir), build);
    }
  }
  assert.equal(existsSync(join(mac, "state")), false);
  assert.equal(readFileSync(old, "utf8"), "52\n");
});

test("旧环境变量和 GitHub 运行号不能覆盖 Tauri 的桌面 Build", t => {
  const projectDir = project(t);
  setTauriBuild(projectDir, "17");
  const entry = JSON.stringify(new URL("../tools/desktop-build.mjs", import.meta.url).href);
  const script = `import { tauriDesktopBuild } from ${entry}; console.log(tauriDesktopBuild(process.argv[1]))`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, projectDir], {
    env: { ...process.env, KUMA_DESKTOP_BUILD: "1", GITHUB_RUN_NUMBER: "91" }, encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), "17");
});

test("Tauri 的 Build 缺失或非法时停止打包，不退回 1", t => {
  const projectDir = project(t);
  for (const value of [undefined, null, 3, "", "0", "-3", "01", "1.5", " 9", "5x", "4294967296"]) {
    setTauriBuild(projectDir, value);
    assert.throws(() => tauriDesktopBuild(projectDir), /Build/);
  }
  setTauriBuild(projectDir, "4294967295");
  assert.equal(tauriDesktopBuild(projectDir), "4294967295");
});
