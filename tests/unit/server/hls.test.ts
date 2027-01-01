import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHlsManifest, HlsBusy, hlsDirectory } from "../../../server/hls";
import type { ServerMediaFile } from "../../../server/types";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn, default: { spawn } }));
let cacheDir: string;
const jobs: Array<{ child: EventEmitter; output: string; segment: string }> = [];
beforeEach(async () => {
  cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "kuma-hls-"));
  jobs.length = 0;
  spawn.mockReset().mockImplementation((_exe: string, args: string[]) => {
    const child = new EventEmitter();
    const segment = args[args.indexOf("-hls_segment_filename") + 1]!.replace("%03d", "000");
    jobs.push({ child, output: args.at(-1)!, segment });
    return child;
  });
});
afterEach(async () => { await fs.rm(cacheDir, { recursive: true, force: true }); });

async function video(id: string): Promise<ServerMediaFile> {
  const absolutePath = path.join(cacheDir, id + ".mp4");
  await fs.writeFile(absolutePath, "video");
  return { id, type: "video", workId: id, absolutePath, relativePath: id + ".mp4", sizeBytes: 5, modifiedAt: "" };
}

async function complete(index: number) {
  const job = jobs[index]!;
  await fs.writeFile(job.segment, "complete");
  await fs.writeFile(job.output, "#EXTM3U\n#EXTINF:1,\n" + path.basename(job.segment) + "\n#EXT-X-ENDLIST\n");
  job.child.emit("close", 0);
}

it("shares a conversion, publishes segments first and invalidates changed files", async () => {
  const file = await video("sample");
  const build = () => ensureHlsManifest(file, { cacheDir });
  const first = Promise.all(Array.from({ length: 10 }, build));
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1));
  expect(spawn.mock.calls[0]![2]).toMatchObject({ timeout: 300_000, stdio: "ignore", killSignal: "SIGKILL" });
  const dir = hlsDirectory(cacheDir, file.id);
  expect((await fs.readdir(dir)).includes("master.m3u8")).toBe(false);
  await complete(0);
  const results = await first;
  expect(new Set(results.map(value => value.manifestPath)).size).toBe(1);
  expect(await fs.readFile(path.join(dir, path.basename(jobs[0]!.segment)), "utf8")).toBe("complete");
  expect((await build()).generated).toBe(false);
  await fs.appendFile(file.absolutePath, "changed");
  const next = build();
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(2));
  await complete(1);
  expect((await next).generated).toBe(true);
  expect(path.basename(jobs[1]!.segment)).not.toEqual(path.basename(jobs[0]!.segment));
  expect((await fs.readdir(dir)).some(name => name.startsWith(".build-"))).toBe(false);
});

it.each(["missing segment", "truncated playlist"])("rebuilds a cached video with a %s", async damage => {
  const file = await video("sample");
  const build = () => ensureHlsManifest(file, { cacheDir });
  const first = build();
  await vi.waitFor(() => expect(jobs).toHaveLength(1));
  await complete(0);
  const { manifestPath } = await first;
  const segment = path.join(path.dirname(manifestPath), path.basename(jobs[0]!.segment));
  const playlist = await fs.readFile(manifestPath, "utf8");
  if (damage === "missing segment") await fs.unlink(segment);
  else await fs.writeFile(manifestPath, playlist.split("#EXT-X-ENDLIST")[0]!);
  const retry = build();
  await vi.waitFor(() => expect(jobs).toHaveLength(2));
  await complete(1);
  expect((await retry).generated).toBe(true);
  expect(await fs.readFile(segment, "utf8")).toBe("complete");
  expect(await fs.readFile(manifestPath, "utf8")).toBe(playlist);
});

it("bounds active processes and cleans up failures before accepting retries", async () => {
  const [a, b, c] = await Promise.all(["a", "b", "c"].map(video));
  const build = (file: ServerMediaFile) => ensureHlsManifest(file, { cacheDir });
  const running = Promise.allSettled([build(a!), build(b!)]);
  await vi.waitFor(() => expect(jobs).toHaveLength(2));
  await expect(build(c!)).rejects.toBeInstanceOf(HlsBusy);
  await fs.writeFile(jobs[0]!.output, "partial");
  jobs[0]!.child.emit("close", 1);
  jobs[1]!.child.emit("error", new Error("unavailable"));
  expect((await running).map(item => item.status)).toEqual(["rejected", "rejected"]);
  for (const file of [a!, b!]) expect(await fs.readdir(hlsDirectory(cacheDir, file.id))).toEqual([]);
  const retry = build(a!);
  await vi.waitFor(() => expect(jobs).toHaveLength(3));
  await complete(2);
  expect((await retry).generated).toBe(true);
});
