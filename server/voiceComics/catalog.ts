import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { audioExtensions, imageExtensions, subtitleExtensions, videoExtensions, type MediaType } from "../../src/shared/mediaTypes.js";
import type { LibraryIndex, ServerMediaFile, ServerWork } from "../types.js";
import { voiceComicEditionFromPath, type VoiceComicEdition } from "./editions.js";

export interface VoiceComicScanOptions {
  enrich?: (code: string) => Promise<Record<string, unknown> | null>;
  /** 不提供时跳过时长探测；不执行转码或修改媒体文件。 */
  ffprobePath?: string;
}

type ScannedFile = Omit<ServerMediaFile, "id" | "workId">;
interface Source {
  relativePath: string;
  absolutePath: string;
  kind: "directory" | "file";
  code: string | null;
  createdMs: number;
  files: ScannedFile[];
}

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function sourceCode(name: string): string | null {
  const codes = new Set(Array.from(name.matchAll(/(RJ|BJ|VJ)(\d+)/gi), (match) => {
    const digits = match[2]!;
    if (digits.length < 6 || digits.length > 9) throw new Error(`作品编号必须包含 6 到 9 位数字，请先确认来源：${name}`);
    return match[1]!.toUpperCase() + digits;
  }));
  if (codes.size > 1) throw new Error(`来源名称包含多个作品编号，无法安全归类：${name}`);
  return [...codes][0] ?? null;
}

function classify(filePath: string): MediaType | null {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  if ((videoExtensions as readonly string[]).includes(extension)) return "video";
  if ((audioExtensions as readonly string[]).includes(extension)) return "audio";
  if ((imageExtensions as readonly string[]).includes(extension)) return "image";
  if ((subtitleExtensions as readonly string[]).includes(extension)) return "subtitle";
  return null;
}

function text(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (value && typeof value === "object" && "name" in value) return text(value.name);
  return null;
}

function titleFromMetadata(metadata: Record<string, unknown> | null): string | null {
  return [metadata?.work_name, metadata?.title].map(text)
    .find((candidate) => candidate !== null && !/^(?:RJ|BJ|VJ)\d+$/i.test(candidate)) ?? null;
}

async function probeDuration(filePath: string, ffprobePath: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    execFile(ffprobePath, ["-v", "error", "-show_entries", "format=duration", "-of", "json", filePath],
      { encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024 }, (error, stdout) => {
        if (error) { reject(new Error(`视频时长探测失败：${filePath}`, { cause: error })); return; }
        try {
          const result = JSON.parse(stdout) as { format?: { duration?: unknown } } | null;
          const raw = result?.format?.duration;
          const seconds = typeof raw === "number" || typeof raw === "string" && raw.trim() ? Number(raw) : Number.NaN;
          resolve(Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null);
        } catch (cause) { reject(new Error(`视频时长响应格式无效：${filePath}`, { cause })); }
      });
  });
}

async function probeVideos(groups: Map<string, Source[]>, executable?: string) {
  const durations = new Map<string, number>();
  if (!executable) return durations;
  function* videos() {
    for (const sources of groups.values()) {
      for (const { files } of sources) {
        for (const file of files) if (file.type === "video") yield file.absolutePath;
      }
    }
  }
  const queue = videos();
  let failure: unknown;
  // Share one iterator across works. Join all active probes before accepting a new scan.
  const worker = async () => {
    while (!failure) {
      const item = queue.next();
      if (item.done) return;
      try {
        const duration = await probeDuration(item.value, executable);
        if (duration !== null) durations.set(item.value, duration);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  if (failure) throw failure;
  return durations;
}

/** 全程只读取来源目录，任何读取错误都会使本次扫描失败，调用方可保留旧索引。 */
export async function scanVoiceComicLibrary(libraryRoot: string, options: VoiceComicScanOptions = {}): Promise<LibraryIndex> {
  if (!libraryRoot.trim() || libraryRoot.includes("\0")) throw new Error("音声漫画目录路径无效。");
  const requestedRoot = path.resolve(libraryRoot);
  if (!(await fs.lstat(requestedRoot)).isDirectory()) throw new Error("音声漫画来源必须是实际目录，不能是符号链接。");
  const root = await fs.realpath(requestedRoot);
  if (options.ffprobePath !== undefined && (!options.ffprobePath.trim() || options.ffprobePath.includes("\0"))) {
    throw new Error("视频时长探测程序路径无效。");
  }
  const summary = { sourceCount: 0, includedSourceCount: 0, skippedWithoutVideoCount: 0, ignoredFileCount: 0 };
  const groups = new Map<string, Source[]>();

  async function inspect(entryPath: string) {
    if (!isWithin(root, entryPath)) throw new Error(`来源路径越出资料库：${entryPath}`);
    const stat = await fs.lstat(entryPath, { bigint: true });
    if (stat.isSymbolicLink()) throw new Error(`资料库中不允许符号链接：${entryPath}`);
    const actual = await fs.realpath(entryPath);
    if (!isWithin(root, actual) || actual !== entryPath) throw new Error(`来源路径经过链接或越出资料库：${entryPath}`);
    if (!stat.isDirectory() && !stat.isFile()) throw new Error(`不支持的来源文件类型：${entryPath}`);
    return stat;
  }

  async function collect(entryPath: string): Promise<ScannedFile[]> {
    const stat = await inspect(entryPath);
    if (stat.isDirectory()) {
      const files: ScannedFile[] = [];
      for (const name of (await fs.readdir(entryPath)).sort(compare)) files.push(...await collect(path.join(entryPath, name)));
      return files;
    }
    const type = classify(entryPath);
    if (!type) { summary.ignoredFileCount += 1; return []; }
    return [{
      type, absolutePath: entryPath, relativePath: path.relative(root, entryPath).split(path.sep).join("/"),
      sizeBytes: Number(stat.size), modifiedAt: stat.mtime.toISOString(),
      // Keep the playback ID stable. Detect same-size replacements without reading each video again.
      mediaVersion: hash([stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(":")).slice(0, 24),
    }];
  }

  for (const name of (await fs.readdir(root)).sort(compare)) {
    const sourcePath = path.join(root, name);
    const stat = await inspect(sourcePath);
    const kind = stat.isDirectory() ? "directory" : "file";
    if (kind === "file" && classify(name) !== "video") { summary.ignoredFileCount += 1; continue; }
    summary.sourceCount += 1;
    const files = await collect(sourcePath);
    const code = sourceCode(name);
    const id = code ? `voice-comic:${code}` : `voice-comic:local-${hash(`${kind}\0${name}`)}`;
    const sources = groups.get(id) ?? [];
    const createdMs = Number(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs);
    sources.push({ relativePath: name, absolutePath: sourcePath, kind, code, createdMs, files });
    groups.set(id, sources);
  }

  // 先按作品合并再判断视频，保留同编号其他来源中的音频、图片和字幕。
  for (const [id, sources] of groups) {
    if (sources.some((source) => source.files.some((file) => file.type === "video"))) summary.includedSourceCount += sources.length;
    else { summary.skippedWithoutVideoCount += sources.length; groups.delete(id); }
  }

  const durations = await probeVideos(groups, options.ffprobePath);
  const works: ServerWork[] = [];
  for (const [id, sources] of [...groups.entries()].sort(([a], [b]) => compare(a, b))) {
    const first = sources[0]!;
    const code = first.code;
    const enriched = code && options.enrich ? await options.enrich(code) : null;
    const files: ServerMediaFile[] = sources.flatMap((source) => source.files.map((file) => ({
      ...file, id: `voice-comic-file-${hash(`${id}\0${file.relativePath}`)}`, workId: id,
    }))).sort((a, b) => compare(a.relativePath, b.relativePath));
    const voiceComicEditions: Record<string, VoiceComicEdition> = {};
    const voiceComicDurationsMs: Record<string, number> = {};
    for (const file of files) {
      if (file.type !== "video") continue;
      voiceComicEditions[file.id] = voiceComicEditionFromPath(file.relativePath);
      const duration = durations.get(file.absolutePath);
      if (duration !== undefined) voiceComicDurationsMs[file.id] = duration;
    }
    const circle = text(enriched?.circle) ?? text(enriched?.maker_name) ?? text(enriched?.maker) ?? text(enriched?.brand);
    const tagSource = Array.isArray(enriched?.genres) ? enriched.genres : Array.isArray(enriched?.tags) ? enriched.tags : [];
    const genres = tagSource.map(text).filter((tag): tag is string => tag !== null);
    const images = files.filter((file) => file.type === "image");
    const cover = images.find((file) => /^(?:cover|folder|front)\.[^.]+$/i.test(path.basename(file.relativePath))) ?? images[0];
    const videoSources = sources.filter((source) => source.files.some((file) => file.type === "video"));
    works.push({
      id, sourceType: code ? "dlsite" : "generic_folder", externalId: code, rjCode: code,
      workKind: sources.length === 1 && first.kind === "file" ? "single_file" : "folder", language: "unknown",
      creator: circle, circle, title: titleFromMetadata(enriched) ?? code ?? (first.kind === "file" ? path.parse(first.relativePath).name : first.relativePath),
      rootPath: sources.length === 1 && first.kind === "directory" ? first.absolutePath : root,
      sourceCreatedAt: new Date(Math.min(...videoSources.map((source) => source.createdMs))).toISOString(),
      coverAssetId: cover?.id ?? null, files,
      metadataJson: {
        ...enriched, ...(circle ? { circle } : {}), ...(genres.length ? { genres } : {}),
        voiceComicEditions, voiceComicDurationsMs, voiceComicSources: sources.map((source) => source.relativePath),
        voiceComicScanSummary: { ...summary },
      },
    });
  }
  return { scannedAt: new Date().toISOString(), rootPath: root, works };
}
