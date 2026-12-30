import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const VOICE_COMIC_METADATA_MAX_BYTES = 1024 * 1024;
export const VOICE_COMIC_COVER_MAX_BYTES = 12 * 1024 * 1024;
const timeoutMs = 20_000;
const metadataMaxAgeMs = 24 * 60 * 60 * 1000;
const coverExtensions = ["jpg", "png", "webp", "gif"] as const;

export interface VoiceComicResourceOptions {
  maxBytes: number;
  timeoutMs: number;
  proxyUrl: string;
}

export interface VoiceComicMetadataOptions {
  dataDir: string;
  proxyUrl?: string;
  curlPath?: string;
  fetchResource?: (url: string, options: VoiceComicResourceOptions) => Promise<Buffer>;
}

interface CachedMetadata {
  code: string;
  fetchedAt: number;
  metadata: Record<string, unknown>;
  coverUrl: string | null;
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value.trim() || null : null;
}

function normalizeCode(value: string): string | null {
  return /^(?:RJ|BJ|VJ)\d{6,9}$/i.test(value) ? value.toUpperCase() : null;
}

function allowedUrl(value: string, resource: "metadata" | "cover"): string | null {
  if (/[\u0000-\u0020\\]/.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
    if (resource === "metadata") {
      if (url.hostname !== "www.dlsite.com" || url.pathname !== "/maniax/api/=/product.json") return null;
    } else if (!["img.dlsite.jp", "img.dlsite.net"].includes(url.hostname)) return null;
    return url.href;
  } catch { return null; }
}

function imageUrl(item: Record<string, unknown>): string | null {
  const candidates: unknown[] = [];
  for (const value of [item.image_main, item.work_image]) {
    if (typeof value === "string") candidates.push(value);
    const nested = object(value);
    if (nested) candidates.push(nested.url, nested.relative_url, nested.path_short);
  }
  for (const candidate of candidates) {
    let value = text(candidate);
    if (!value) continue;
    if (value.startsWith("//")) value = `https:${value}`;
    else if (value.startsWith("modpub/")) value = `https://img.dlsite.jp/${value}`;
    else if (value.startsWith("/")) value = `https://img.dlsite.jp${value}`;
    else if (/^(?:doujin|professional|books)\//.test(value)) value = `https://img.dlsite.jp/modpub/images2/work/${value}`;
    const validated = allowedUrl(value, "cover");
    if (validated) return validated;
  }
  return null;
}

// 官网 product.json（2026-11-08 只读核实）：数组，product_id/workno，work_name，
// maker_name，genres: [{id,name,...}]，image_main: {url,relative_url,path_short,...}。
// Kikoeru 源码也使用该入口：https://github.com/Number178/kikoeru-express/blob/alpha/scraper/dlsite.js
function parseProduct(value: unknown, code: string): CachedMetadata | null {
  if (!Array.isArray(value)) return null;
  for (const candidate of value) {
    const item = object(candidate);
    if (!item) continue;
    const ids = [item.product_id, item.workno].filter((id) => id !== undefined && id !== null);
    if (!ids.length || ids.some((id) => typeof id !== "string" || id.toUpperCase() !== code)) continue;
    const title = text(item.work_name) ?? text(item.product_name);
    if (!title) continue;
    const circle = text(item.maker_name);
    const tags = Array.isArray(item.genres) ? [...new Set(item.genres.map((genre) =>
      text(object(genre)?.name)).filter((tag): tag is string => tag !== null))] : [];
    return {
      code, fetchedAt: Date.now(), coverUrl: imageUrl(item),
      metadata: { product_id: code, work_name: title, title, ...(circle ? { circle, maker_name: circle } : {}), ...(tags.length ? { tags } : {}) },
    };
  }
  return null;
}

function imageExtension(bytes: Buffer): typeof coverExtensions[number] | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "webp";
  if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("ascii"))) return "gif";
  return null;
}

function curlResource(curlPath: string, url: string, options: VoiceComicResourceOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(curlPath, [
      "--disable", "--silent", "--show-error", "--fail", "--proto", "=https", "--proto-redir", "=https",
      "--max-redirs", "0", "--max-time", String(options.timeoutMs / 1000), "--connect-timeout", "8",
      "--max-filesize", String(options.maxBytes), "--proxy", options.proxyUrl, "--noproxy", "",
      "--user-agent", "KumaPlayerVoiceComic/0.2", "--write-out", "\n%{http_code}", "--url", url,
    ], { encoding: "buffer", timeout: options.timeoutMs + 1_000, maxBuffer: options.maxBytes + 4 }, (error, stdout) => {
      if (error) { reject(new Error("公开资源请求失败。")); return; }
      const status = Number(stdout.subarray(-3).toString("ascii"));
      if (stdout.length < 4 || stdout[stdout.length - 4] !== 10 || !Number.isInteger(status) || status < 200 || status >= 300) {
        reject(new Error("公开资源响应状态无效。")); return;
      }
      resolve(stdout.subarray(0, -4));
    });
  });
}

async function atomicWrite(filePath: string, contents: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, contents, { flag: "wx" });
    await fs.rename(temporary, filePath);
  } finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
}

export function createVoiceComicMetadataProvider(options: VoiceComicMetadataOptions): {
  enrich(code: string): Promise<Record<string, unknown> | null>;
  coverPath(code: string): Promise<string | null>;
} {
  const metadataDir = path.resolve(options.dataDir, "voice-comic", "metadata");
  const coversDir = path.resolve(options.dataDir, "voice-comic", "covers");
  const proxyUrl = options.proxyUrl?.trim() ?? "";
  const fetchResource = options.fetchResource ?? ((url, request) => curlResource(options.curlPath ?? "curl", url, request));
  const pending = new Map<string, Promise<Record<string, unknown> | null>>();

  async function request(url: string, resource: "metadata" | "cover"): Promise<Buffer> {
    const validated = allowedUrl(url, resource);
    if (!validated) throw new Error("公开资源地址不受信任。");
    const maxBytes = resource === "metadata" ? VOICE_COMIC_METADATA_MAX_BYTES : VOICE_COMIC_COVER_MAX_BYTES;
    const bytes = await fetchResource(validated, { maxBytes, timeoutMs, proxyUrl });
    if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes || bytes.length === 0) throw new Error("公开资源大小无效。");
    return bytes;
  }

  async function coverPath(value: string): Promise<string | null> {
    const code = normalizeCode(value);
    if (!code) return null;
    for (const extension of coverExtensions) {
      const filePath = path.join(coversDir, `${code}.${extension}`);
      try {
        const stat = await fs.lstat(filePath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > VOICE_COMIC_COVER_MAX_BYTES) continue;
        const file = await fs.open(filePath, "r");
        try {
          const header = Buffer.alloc(12);
          const { bytesRead } = await file.read(header, 0, header.length, 0);
          if (imageExtension(header.subarray(0, bytesRead)) === extension) return filePath;
        } finally {
          await file.close();
        }
      } catch { /* 缺失、损坏和不可访问的缓存都允许之后重试。 */ }
    }
    return null;
  }

  async function readCached(code: string): Promise<CachedMetadata | null> {
    try {
      const filePath = path.join(metadataDir, `${code}.json`);
      const stat = await fs.lstat(filePath);
      if (!stat.isFile() || stat.size > VOICE_COMIC_METADATA_MAX_BYTES) return null;
      const cached = object(JSON.parse(await fs.readFile(filePath, "utf8")));
      const metadata = object(cached?.metadata);
      if (cached?.code !== code || metadata?.product_id !== code || !text(metadata.work_name)) return null;
      return {
        code, metadata,
        fetchedAt: typeof cached.fetchedAt === "number" && Number.isFinite(cached.fetchedAt) ? cached.fetchedAt : 0,
        coverUrl: typeof cached.coverUrl === "string" ? allowedUrl(cached.coverUrl, "cover") : null,
      };
    } catch { return null; }
  }

  async function enrichUncached(code: string): Promise<Record<string, unknown> | null> {
    let cached = await readCached(code);
    let cover = await coverPath(code);
    if (!cached || (!cached.coverUrl && !cover) || Date.now() - cached.fetchedAt >= metadataMaxAgeMs) {
      try {
        const url = `https://www.dlsite.com/maniax/api/=/product.json?workno=${code}`;
        const fresh = parseProduct(JSON.parse((await request(url, "metadata")).toString("utf8")), code);
        if (fresh) {
          cached = fresh;
          await atomicWrite(path.join(metadataDir, `${code}.json`), JSON.stringify(fresh)).catch(() => {});
        }
      } catch { /* 网络或 schema 失败时继续使用旧缓存，不中止扫描。 */ }
    }
    if (!cached) return null;
    if (!cover && cached.coverUrl) {
      try {
        const bytes = await request(cached.coverUrl, "cover");
        const extension = imageExtension(bytes);
        if (extension) {
          const filePath = path.join(coversDir, `${code}.${extension}`);
          await atomicWrite(filePath, bytes);
          cover = filePath;
        }
      } catch { /* 不缓存失败；下一次 enrich 会重新尝试缺失封面。 */ }
    }
    const { voiceComicCoverCode: _ignored, ...metadata } = cached.metadata;
    return { ...metadata, ...(cover ? { voiceComicCoverCode: code } : {}) };
  }

  return {
    coverPath,
    async enrich(value) {
      const code = normalizeCode(value);
      if (!code) return null;
      const existing = pending.get(code);
      if (existing) return existing;
      const operation = enrichUncached(code).catch(() => null);
      pending.set(code, operation);
      try { return await operation; } finally { pending.delete(code); }
    },
  };
}
