import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { accessSync, constants, existsSync, lstatSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const usage = '用法：node start-local.mjs ["漫画视频目录" [端口]]，默认端口 8080。';
const host = "127.0.0.1";
const [source, port = "8080"] = process.argv.slice(2);

async function ask() {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write("请输入已有的漫画视频目录（原始目录的完整路径）：");
  try {
    for await (const line of input) return line.trim().replace(/^(["'])(.*)\1$/, "$2");
  } finally {
    input.close();
  }
}

function contains(parent, child) {
  const rel = path.relative(parent, child);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}

async function start() {
  if (source === "--help" || source === "-h") return console.log(usage);
  if (Number(process.versions.node.split(".")[0]) < 24) throw Error("请先安装 Node.js 24 或更高版本。");
  if (process.argv.length > 4 || !/^[1-9]\d{0,4}$/.test(port) || +port > 65535) throw Error(usage);
  if (spawnSync("ffprobe", ["-version"], { stdio: "ignore", timeout: 5000, windowsHide: true }).status !== 0)
    throw Error("未找到可用的 ffprobe。请先安装 FFmpeg 并确认终端能运行 ffprobe -version。");

  const value = source ?? await ask();
  if (!value?.trim()) throw Error("未填写漫画视频目录。");
  const dir = path.resolve(value.replace(/^~(?=[\\/]|$)/, () => homedir()));
  if (!existsSync(dir) || !lstatSync(dir).isDirectory()) throw Error("请选择已存在的真实目录，不能使用符号链接。");
  const root = realpathSync(dir);
  accessSync(root, constants.R_OK | constants.X_OK);
  const base = path.join(realpathSync(homedir()), ".kuma-voice-comic");
  const data = path.join(base, createHash("sha256").update(root).digest("hex").slice(0, 24));
  if (contains(root, base) || contains(base, root)) throw Error("请单独选择漫画目录，不能包含本机服务数据或与其重叠。");
  for (const entry of [base, data, path.join(data, "api-token"), path.join(data, "index.sqlite")])
    if (existsSync(entry) && lstatSync(entry).isSymbolicLink()) throw Error("本机数据目录和文件不能使用符号链接。");

  // Never stop another service or touch its index if the port is taken.
  const probe = createServer().listen(+port, host);
  await once(probe, "listening");
  await new Promise(resolve => probe.close(resolve));
  process.umask(0o077);
  for (const key of ["NAS_API_TOKEN_FILE", "NAS_TRUSTED_PROXY_IP", "PUBLIC_BASE_URL", "FFPROBE_PATH", "FFMPEG_PATH"])
    delete process.env[key];
  Object.assign(process.env, {
    NAS_LIBRARY_KIND: "voice-comic", NAS_LIBRARY_ROOT: root, NAS_DATA_DIR: data,
    NAS_BIND_HOST: host, PORT: port, VOICE_COMIC_ONLINE_METADATA: "0",
  });
  await import("./server.mjs");
  console.log(`本机连接地址：http://${host}:${port}\n密钥文件：${path.join(data, "api-token")}`);
  console.log("打开 Kuma Player 的「音声漫画 → 远程音声漫画」，填写地址和密钥，连接后点「扫描远程目录」。");
  console.log("在 0.3.2 中，请到「设置 → 音声漫画」连接服务，再到「音声漫画」点「扫描 NAS 目录」。保持此终端运行，按 Ctrl+C 停止。");
}

start().catch(error => {
  console.error(error.code === "EADDRINUSE" ? `端口 ${port} 已占用，原服务未受影响。可另选端口。\n${usage}`
    : error.code === "EACCES" ? "没有读写权限，请检查目录权限或更换端口。" : error.message);
  process.exitCode = 1;
});
