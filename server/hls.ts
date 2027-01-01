import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import type { ServerMediaFile } from "./types.js";

export interface HlsOptions {
  cacheDir: string;
  /** Only the configured mount path is used. Request headers never enter the cache. */
  publicBaseUrl?: string;
  ffmpegPath?: string;
}

type Manifest = { manifestPath: string; generated: boolean };
const pending = new Map<string, Promise<Manifest>>();
let conversions = 0;
export class HlsBusy extends Error {}

export function hlsDirectory(cacheDir: string, id: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Invalid media id");
  // A base64url id can exceed the maximum filesystem component length.
  const key = id.length <= 200 ? id : "." + createHash("sha256").update(id).digest("hex");
  return path.resolve(cacheDir, "hls", key);
}

export async function ensureHlsManifest(file: ServerMediaFile, options: HlsOptions): Promise<Manifest> {
  const streamDir = hlsDirectory(options.cacheDir, file.id);
  const current = pending.get(streamDir);
  if (current) return current;
  const work = generate(file, options, streamDir);
  pending.set(streamDir, work);
  try {
    return await work;
  } finally {
    pending.delete(streamDir);
  }
}

async function completeVideoManifest(playlist: string, dir: string, stamp: string): Promise<boolean> {
  if (!playlist.startsWith("#EXTM3U\n") || !playlist.trimEnd().endsWith("\n#EXT-X-ENDLIST")) return false;
  const segments = playlist.split(/\r?\n/).filter(line => line && !line.startsWith("#"));
  if (!segments.length) return false;
  // Check the whole playlist in one directory read, even for long videos.
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name));
  return segments.every(name => name.startsWith("segment-" + stamp + "-") && files.has(name));
}

async function generate(file: ServerMediaFile, options: HlsOptions, streamDir: string): Promise<Manifest> {
  for (const dir of [options.cacheDir, path.dirname(streamDir), streamDir]) {
    await fs.mkdir(dir, { recursive: true });
    if (!(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid HLS directory");
  }
  const manifestPath = path.join(streamDir, "master.m3u8");
  const stamp = await sourceStamp(file.absolutePath);
  const prefix = "#EXTM3U\n#KUMA-SOURCE:" + stamp + "\n";
  const mount = options.publicBaseUrl ? new URL(options.publicBaseUrl).pathname.replace(/\/$/, "") : "";
  const audio = prefix + [
    "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXTINF:1.000,",
    mount + "/api/media/" + encodeURIComponent(file.id), "#EXT-X-ENDLIST", "",
  ].join("\n");
  // This also invalidates legacy audio playlists containing a previous request's Host.
  const cached = await fs.lstat(manifestPath).catch(() => null);
  if (cached?.isFile() && cached.size <= 4 * 1024 * 1024) {
    const content = await fs.readFile(manifestPath, "utf8");
    const valid = file.type === "audio" ? content === audio
      : content.startsWith(prefix) && await completeVideoManifest(content, streamDir, stamp);
    if (valid) return { manifestPath, generated: false };
  }

  const video = file.type === "video";
  if (video && conversions >= 2) throw new HlsBusy();
  if (video) conversions++;
  try {
    const temp = await fs.mkdtemp(path.join(streamDir, ".build-"));
    try {
      const output = path.join(temp, "master.m3u8");
      if (!video) {
        await fs.writeFile(output, audio, { flag: "wx" });
      } else {
        const segments = "segment-" + stamp + "-%03d.ts";
        await runFfmpeg(options.ffmpegPath ?? "ffmpeg", [
          "-nostdin", "-i", file.absolutePath, "-map", "0", "-c", "copy", "-f", "hls",
          "-hls_time", "6", "-hls_playlist_type", "vod", "-hls_segment_filename", path.join(temp, segments), output,
        ]);
        const raw = await fs.readFile(output, "utf8");
        if (!await completeVideoManifest(raw, temp, stamp) || stamp !== await sourceStamp(file.absolutePath)) {
          throw new Error("Incomplete HLS conversion or source changed");
        }
        await fs.writeFile(output, prefix + raw.slice("#EXTM3U\n".length));
        for (const name of await fs.readdir(temp)) {
          if (name !== "master.m3u8") await fs.rename(path.join(temp, name), path.join(streamDir, name));
        }
      }
      // Publish the playlist only once every referenced segment is in place.
      await fs.rename(output, manifestPath);
      return { manifestPath, generated: true };
    } finally {
      await fs.rm(temp, { recursive: true, force: true });
    }
  } finally {
    if (video) conversions--;
  }
}

async function sourceStamp(file: string): Promise<string> {
  const info = await fs.stat(file, { bigint: true });
  if (!info.isFile()) throw new Error("Invalid HLS input");
  return createHash("sha256").update([info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":")).digest("hex").slice(0, 24);
}

function runFfmpeg(ffmpegPath: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    // Do not accumulate or expose stderr containing source paths.
    const child = spawn(ffmpegPath, args, { stdio: "ignore", timeout: 300_000, killSignal: "SIGKILL" });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("ffmpeg did not finish successfully"));
    });
  });
}
