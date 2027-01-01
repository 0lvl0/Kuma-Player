import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scanMediaLibrary } from "../../../server/scanner";

let tempDir: string;

beforeEach(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "nas-scanner-"));
});

afterEach(async () => {
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe("scanMediaLibrary", () => {
  it("distinguishes a missing library root from an empty directory before replacing the index", async () => {
    expect((await scanMediaLibrary(tempDir)).works).toEqual([]);
    await expect(scanMediaLibrary(path.join(tempDir, "unmounted"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("revises a replacement without changing its playback ID or the unchanged cover", async () => {
    const folder = path.join(tempDir, "RJ01000001");
    const track = path.join(folder, "片段 #1.wav");
    await fs.mkdir(folder);
    await fs.writeFile(path.join(folder, "cover.jpg"), "cover");
    const writeTrack = async (data: string) => {
      await fs.writeFile(track, data);
      await fs.utimes(track, 1_720_000_000, 1_720_000_000);
      const files = (await scanMediaLibrary(tempDir)).works[0]!.files;
      return { audio: files.find(file => file.type === "audio")!, cover: files.find(file => file.type === "image")! };
    };
    const before = await writeTrack("first");
    await fs.rename(track, track + ".bak");
    const after = await writeTrack("other");
    expect(before.audio.mediaVersion).toMatch(/^[0-9a-f]{24}$/);
    expect(after.audio.mediaVersion).toMatch(/^[0-9a-f]{24}$/);
    expect(after.audio.mediaVersion).not.toBe(before.audio.mediaVersion);
    expect({ ...after.audio, mediaVersion: before.audio.mediaVersion }).toEqual(before.audio);
    expect(after.cover).toEqual(before.cover);
  });

  it("ignores RJ in an ancestor and preserves distinct, stable same-number folders", async () => {
    const root = path.join(tempDir, "RJ123456-parent");
    for (const name of ["Unnumbered", "RJ000001 A", "RJ000001 B"]) {
      const folder = path.join(root, name);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path.join(folder, "track.ogg"), "sample");
      await fs.writeFile(path.join(folder, "cover.jpg"), "sample");
    }
    const { works } = await scanMediaLibrary(root);
    expect(works.find(work => work.title === "Unnumbered")?.id).toBe("generic_folder:Unnumbered");
    expect(works.filter(work => work.rjCode === "RJ000001")).toHaveLength(2);
    expect(new Set(works.map(work => work.id))).toHaveLength(3);
    expect((await scanMediaLibrary(root)).works).toEqual(works);
    for (const work of works) {
      expect(work.files.every(file => file.workId === work.id)).toBe(true);
      expect(work.files.some(file => file.id === work.coverAssetId)).toBe(true);
    }
  });

  it("builds stable works with classified media and cover assets", async () => {
    const workDir = path.join(tempDir, "RJ01000001");
    await fs.mkdir(path.join(workDir, "images"), { recursive: true });
    await fs.writeFile(path.join(workDir, "track01.mp3"), "audio");
    await fs.writeFile(path.join(workDir, "sample.mp4"), "video");
    await fs.writeFile(path.join(workDir, "track01.srt"), "subtitle");
    await fs.writeFile(path.join(workDir, "images", "folder.jpg"), "image");

    const index = await scanMediaLibrary(tempDir);

    expect(index.works).toHaveLength(1);
    expect(index.works[0]).toMatchObject({
      id: "dlsite:RJ01000001",
      title: "RJ01000001",
      sourceType: "dlsite",
      rjCode: "RJ01000001",
      coverAssetId: expect.any(String),
    });
    expect(index.works[0]?.files.map((file) => file.type).sort()).toEqual(["audio", "image", "subtitle", "video"]);
    expect(index.works[0]?.files.every((file) => path.isAbsolute(file.absolutePath))).toBe(true);
  });
});
