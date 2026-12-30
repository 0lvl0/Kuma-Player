#!/usr/bin/env node
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const extensions = {
  video: new Set([".mp4", ".mkv", ".webm"]),
  audio: new Set([".wav", ".mp3", ".flac", ".m4a", ".ogg"]),
  image: new Set([".jpg", ".jpeg", ".png", ".webp", ".gif"]),
  subtitle: new Set([".srt", ".vtt", ".lrc", ".ass"]),
};
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const digest = (value) => createHash("sha256").update(value).digest("hex");
const identity = (relativePath, kind) => `${kind}\0${relativePath.normalize("NFC")}`;

function requiredPath(value, label) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new Error(`${label}必须是有效路径。`);
  }
  return path.resolve(value);
}

function within(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function normalizeCode(prefix, digits) {
  return prefix.toUpperCase() + digits.padStart(digits.length <= 6 ? 6 : digits.length === 7 ? 8 : digits.length, "0");
}

function codeFromName(name) {
  const codes = new Set(Array.from(name.matchAll(/(RJ|BJ|VJ|CC)(\d+)/gi),
    (match) => normalizeCode(match[1], match[2])));
  if (codes.size > 1) throw new Error(`同一来源名称包含多个作品编号，无法自动归类：${name}`);
  return [...codes][0] ?? null;
}

export function customCodeFor(relativePath, kind) {
  const number = Number.parseInt(digest(identity(relativePath, kind)).slice(0, 12), 16) % 90_000_000 + 10_000_000;
  return `CC${number}`;
}

function customTitle(name, kind) {
  let title = (kind === "file" ? path.parse(name).name : name).normalize("NFC")
    .replace(/CC\d+/gi, "").replace(/[\u0000-\u001f\u007f/\\]/g, " ").replace(/\s+/g, " ").trim();
  while (Buffer.byteLength(title, "utf8") > 180) title = Array.from(title).slice(0, -1).join("");
  return title || "自定义作品";
}

function emptyStats() {
  return {
    files: 0, bytes: 0,
    video: { files: 0, bytes: 0 }, audio: { files: 0, bytes: 0 },
    image: { files: 0, bytes: 0 }, subtitle: { files: 0, bytes: 0 }, other: { files: 0, bytes: 0 },
    extensions: {},
  };
}

function addFile(stats, filePath, size) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`文件大小无效：${filePath}`);
  const extension = path.extname(filePath).toLowerCase() || "(无后缀)";
  const type = Object.keys(extensions).find((key) => extensions[key].has(extension)) ?? "other";
  stats.files += 1;
  stats.bytes += size;
  stats[type].files += 1;
  stats[type].bytes += size;
  const bucket = stats.extensions[extension] ??= { files: 0, bytes: 0 };
  bucket.files += 1;
  bucket.bytes += size;
}

function addStats(total, stats) {
  total.files += stats.files;
  total.bytes += stats.bytes;
  for (const type of [...Object.keys(extensions), "other"]) {
    total[type].files += stats[type].files;
    total[type].bytes += stats[type].bytes;
  }
  for (const [extension, entry] of Object.entries(stats.extensions)) {
    const bucket = total.extensions[extension] ??= { files: 0, bytes: 0 };
    bucket.files += entry.files;
    bucket.bytes += entry.bytes;
  }
}

async function inspectSource(sourcePath, sourceRoot) {
  const stats = emptyStats();
  async function visit(current) {
    if (!within(sourceRoot, current)) throw new Error(`来源路径越出源目录：${current}`);
    const entry = await fs.lstat(current);
    if (entry.isSymbolicLink()) throw new Error(`源目录中不允许符号链接，请先人工确认：${current}`);
    if (entry.isDirectory()) {
      for (const name of (await fs.readdir(current)).sort(compare)) await visit(path.join(current, name));
    } else if (entry.isFile()) {
      addFile(stats, current, entry.size);
    } else {
      throw new Error(`不支持的来源文件类型：${current}`);
    }
  }
  await visit(sourcePath);
  return stats;
}

async function planImport({ source, output, linkSourceRoot }) {
  const sourcePath = requiredPath(source, "源目录");
  if (!(await fs.lstat(sourcePath)).isDirectory()) throw new Error("源路径必须是实际目录，不能是符号链接。");
  const sourceRoot = await fs.realpath(sourcePath);
  const requestedOutput = requiredPath(output, "输出目录");
  if (within(sourcePath, requestedOutput)) throw new Error("输出目录必须位于源目录之外。");
  const outputParent = await fs.realpath(path.dirname(requestedOutput));
  if (!(await fs.stat(outputParent)).isDirectory()) throw new Error("输出父路径必须是已存在的目录。");
  const outputRoot = path.join(outputParent, path.basename(requestedOutput));
  if (within(sourceRoot, outputRoot)) throw new Error("输出目录必须位于源目录之外（包括符号链接指向的路径）。");
  try {
    await fs.lstat(outputRoot);
    throw new Error("输出目录已存在，拒绝覆盖；请使用一个新的独立目录。");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  let linkRoot = sourceRoot;
  if (linkSourceRoot !== undefined) {
    if (typeof linkSourceRoot !== "string" || !path.posix.isAbsolute(linkSourceRoot)
      || /[\0\\]/.test(linkSourceRoot) || linkSourceRoot.split("/").includes("..")) {
      throw new Error("容器源目录必须是无 ..、无反斜杠的绝对路径。");
    }
    linkRoot = path.posix.normalize(linkSourceRoot);
  }

  const works = new Map();
  const ignoredRootFiles = [];
  const versionIds = new Set();
  for (const name of (await fs.readdir(sourceRoot)).sort(compare)) {
    const sourceEntry = path.join(sourceRoot, name);
    const entry = await fs.lstat(sourceEntry);
    if (entry.isSymbolicLink()) throw new Error(`源目录中不允许符号链接，请先人工确认：${sourceEntry}`);
    const kind = entry.isDirectory() ? "directory" : entry.isFile() ? "file" : null;
    if (!kind) throw new Error(`不支持的来源文件类型：${sourceEntry}`);
    if (kind === "file" && !extensions.video.has(path.extname(name).toLowerCase())) {
      ignoredRootFiles.push(name);
      continue;
    }
    const detectedCode = codeFromName(name);
    const code = detectedCode ?? customCodeFor(name, kind);
    if (code.startsWith("CC") && works.has(code)) {
      throw new Error(`自定义 CC 编号碰撞：${code}；未生成任何视图，请人工分配不同的 CC 编号。`);
    }
    // 十六进制中的 c 映射为 g，避免路径哈希意外匹配原生扫描器的 CC\d+。
    const versionId = `v-${digest(identity(name, kind)).slice(0, 16).replaceAll("c", "g")}`;
    if (versionIds.has(versionId)) throw new Error(`来源版本标识碰撞：${versionId}`);
    versionIds.add(versionId);
    const stats = await inspectSource(sourceEntry, sourceRoot);
    const work = works.get(code) ?? {
      code,
      custom: code.startsWith("CC"),
      entryName: code.startsWith("CC") ? `${code} ${customTitle(name, kind)}` : code,
      versions: [],
      stats: emptyStats(),
    };
    const linkTarget = linkSourceRoot === undefined ? sourceEntry : path.posix.join(linkRoot, name);
    work.versions.push({
      versionId, sourcePath: sourceEntry, relativePath: name, kind, linkTarget,
      viewPath: path.posix.join(work.entryName, versionId, ...(kind === "file" ? [name] : [])),
      stats,
    });
    addStats(work.stats, stats);
    works.set(code, work);
  }
  const items = [...works.values()].sort((a, b) => compare(a.code, b.code));
  const stats = emptyStats();
  for (const work of items) addStats(stats, work.stats);
  return { schemaVersion: 1, sourceRoot, linkSourceRoot: linkRoot, outputRoot, works: items, stats, ignoredRootFiles };
}

export async function prepareVoiceComicImport(options) {
  const manifest = await planImport(options);
  if (!options.apply) return manifest;
  await fs.mkdir(manifest.outputRoot); // 独占创建，已有内容绝不覆盖。
  try {
    for (const work of manifest.works) {
      const workRoot = path.join(manifest.outputRoot, work.entryName);
      await fs.mkdir(workRoot);
      for (const version of work.versions) {
        const versionPath = path.join(workRoot, version.versionId);
        if (version.kind === "directory") {
          await fs.symlink(version.linkTarget, versionPath, "dir");
        } else {
          await fs.mkdir(versionPath);
          await fs.symlink(version.linkTarget, path.join(versionPath, version.relativePath), "file");
        }
      }
    }
    await fs.writeFile(path.join(manifest.outputRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { flag: "wx" });
  } catch (error) {
    throw new Error(`生成视图失败；已创建的独立输出目录保留供检查，不会自动删除：${manifest.outputRoot}`, { cause: error });
  }
  return manifest;
}

function parseArgs(args) {
  const options = { apply: false };
  const names = { "--source": "source", "--output": "output", "--link-source-root": "linkSourceRoot" };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return null;
    if (seen.has(arg)) throw new Error(`参数重复：${arg}`);
    seen.add(arg);
    if (arg === "--apply") options.apply = true;
    else if (Object.hasOwn(names, arg)) {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`参数缺少值：${arg}`);
      options[names[arg]] = value;
    } else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!options) {
    console.log("用法：node tools/prepare-voice-comic-import.mjs --source 源目录 --output 新输出目录 [--link-source-root 容器内源目录] [--apply]\n默认只预览；显式 --apply 才创建符号链接视图。输出父目录必须已存在；不会覆盖已有目录，也不会修改或复制源文件。\n容器需将原目录只读挂载到 --link-source-root 指定的位置；预览统计只读取文件属性。");
    return;
  }
  const manifest = await prepareVoiceComicImport(options);
  console.log(`${options.apply ? "已生成独立导入视图" : "仅预览，未写入文件"}：${manifest.works.length} 部作品，${manifest.stats.files} 个文件，${manifest.stats.video.files} 个视频，${manifest.stats.bytes} 字节。`);
  console.log(JSON.stringify(manifest, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    const describe = (failure) => failure.code
      ? `文件访问失败（${failure.code}）${failure.path ? `：${failure.path}` : ""}`
      : failure.message;
    console.error(`导入准备失败：${describe(error)}${error.cause ? `；原因：${describe(error.cause)}` : ""}`);
    process.exitCode = 1;
  });
}
