import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tauriDesktopBuild } from "./desktop-build.mjs";
import { finishPackage, watchPackage } from "./verify-package.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const number = tauriDesktopBuild(root);
console.log(`Kuma Player ${version} · Build ${number}`);
const tauri = join(root, "node_modules/@tauri-apps/cli/tauri.js");
const args = process.argv.slice(2);
const verify = watchPackage(root, process.platform, args, version, number);
const run = spawnSync(process.execPath, [tauri, "build", ...args], {
  cwd: root, stdio: "inherit",
});
if (run.error) throw run.error;
if (run.status === 0) finishPackage(root, verify);
process.exitCode = run.status ?? 1;
