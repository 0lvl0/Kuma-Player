import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = await realpath(fileURLToPath(new URL("../", import.meta.url)));
const [flag, destination, ...extra] = process.argv.slice(2);
if (flag !== "--output" || !destination || extra.length > 0) {
  throw new Error("用法：npm run package:voice-comic-web -- --output /新目录");
}
const requested = path.resolve(destination);
const output = path.join(await realpath(path.dirname(requested)), path.basename(requested));
if (output === repo || output.startsWith(repo + path.sep)) {
  throw new Error("请将部署包保存到仓库之外的新目录。");
}

execFileSync(process.execPath, [
  path.join(repo, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.voice-comic-web.config.ts",
], { cwd: repo, stdio: "inherit" });
await mkdir(output, { mode: 0o700 });
const template = path.join(repo, "deploy/voice-comic-web");
await Promise.all([
  copyFile(path.join(repo, "server/voiceComicWebServer.mjs"), path.join(output, "voiceComicWebServer.mjs")),
  cp(path.join(repo, "dist-voice-comic-web"), path.join(output, "dist-voice-comic-web"), { recursive: true }),
  ...["Dockerfile", "compose.yaml", ".env.example", ".dockerignore", "README.md"].map((name) => (
    copyFile(path.join(template, name), path.join(output, name))
  )),
]);
console.log(`已生成音声漫画网页 App 部署包：${output}`);
