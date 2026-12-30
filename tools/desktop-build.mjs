import { readFileSync } from "node:fs";
import { join } from "node:path";

function checkedNumber(value) {
  // Match the native host's positive u32 range.
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 0xffff_ffff) {
    throw new Error(`桌面 Build 号无效：${value}`);
  }
  return String(value);
}

// Tauri uses this tracked value for both desktop hosts, including direct CLI builds.
export function tauriDesktopBuild(projectDir) {
  const config = JSON.parse(readFileSync(join(projectDir, "src-tauri", "tauri.conf.json"), "utf8"));
  const number = config.bundle?.macOS?.bundleVersion;
  if (typeof number !== "string") throw new Error("缺少桌面 Build 号 bundle.macOS.bundleVersion");
  return checkedNumber(number);
}
