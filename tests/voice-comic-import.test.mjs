import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { customCodeFor, prepareVoiceComicImport } from "../tools/prepare-voice-comic-import.mjs";

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "voice-comic-import-"));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const source = path.join(base, "source");
  await fs.mkdir(source);
  return { base, source, output: path.join(base, "view") };
}

async function write(source, relative, content = "fixture") {
  const target = path.join(source, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
  return target;
}

test("默认仅预览，同 RJ 两个不同目录的全部版本和媒体统计均保留", async (t) => {
  const options = await fixture(t);
  await write(options.source, "[RJ99000002] 版本甲/movie.mp4", "video-A");
  await write(options.source, "[RJ99000002] 版本甲/bonus.wav", "audio");
  await write(options.source, "[RJ99000002] 版本甲/cover.jpg", "image");
  await write(options.source, "[RJ99000002] 版本乙/movie.mp4", "video-B-long");
  await write(options.source, "[RJ99000002] 版本乙/movie.srt", "subtitle");
  const manifest = await prepareVoiceComicImport(options);
  assert.equal(manifest.works.length, 1);
  assert.equal(manifest.works[0].versions.length, 2);
  assert.equal(new Set(manifest.works[0].versions.map((item) => item.versionId)).size, 2);
  assert.equal(manifest.stats.files, 5);
  assert.equal(manifest.stats.bytes, 37);
  assert.equal(manifest.stats.video.files, 2);
  assert.equal(manifest.stats.audio.files, 1);
  assert.equal(manifest.stats.image.files, 1);
  assert.equal(manifest.stats.subtitle.files, 1);
  await assert.rejects(fs.lstat(options.output), { code: "ENOENT" });
});

test("应用时仅建链接，原文件内容和属性不变，同名视频不会互相覆盖", async (t) => {
  const options = await fixture(t);
  const first = await write(options.source, "RJ99000003 甲/same.mp4", "first-video");
  const second = await write(options.source, "RJ99000003 乙/same.mp4", "second-video");
  const before = await Promise.all([first, second].map((file) => fs.stat(file)));
  const manifest = await prepareVoiceComicImport({ ...options, apply: true });
  const work = manifest.works[0];
  const contents = [];
  for (const version of work.versions) {
    const link = path.join(options.output, work.entryName, version.versionId);
    assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
    contents.push(await fs.readFile(path.join(link, "same.mp4"), "utf8"));
  }
  assert.deepEqual(contents.sort(), ["first-video", "second-video"]);
  const after = await Promise.all([first, second].map((file) => fs.stat(file)));
  for (let index = 0; index < before.length; index += 1) {
    assert.equal(after[index].ino, before[index].ino);
    assert.equal(after[index].mtimeMs, before[index].mtimeMs);
    assert.equal(after[index].size, before[index].size);
  }
  assert.equal(await fs.readFile(first, "utf8"), "first-video");
  assert.equal(await fs.readFile(second, "utf8"), "second-video");
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(options.output, "manifest.json"), "utf8")), manifest);
});

test("无编号目录使用稳定 CC，根层有编号与无编号视频保留原文件名", async (t) => {
  const options = await fixture(t);
  await write(options.source, "无编号作品/chapter.mp4");
  await write(options.source, "未编号单片.mp4");
  await write(options.source, "BJ123456 视频.mkv");
  await write(options.source, "说明.txt");
  const first = await prepareVoiceComicImport({ ...options, apply: true });
  const second = await prepareVoiceComicImport({ ...options, output: path.join(options.base, "another-view") });
  assert.equal(first.works.length, 3);
  assert.equal(first.works.filter((item) => item.custom).length, 2);
  assert.deepEqual(first.works.map((item) => [item.code, item.versions[0].versionId]),
    second.works.map((item) => [item.code, item.versions[0].versionId]));
  assert.deepEqual(first.ignoredRootFiles, ["说明.txt"]);
  for (const work of first.works) {
    if (work.custom) assert.match(work.entryName, /^CC\d{8} .+/);
    const version = work.versions[0];
    if (version.kind === "file") {
      const link = path.join(options.output, version.viewPath);
      assert.equal(path.basename(link), version.relativePath);
      assert.equal((await fs.lstat(link)).isSymbolicLink(), true);
      assert.equal(await fs.readFile(link, "utf8"), "fixture");
    }
  }
});

test("根层视频和目录的相同 RJ 合并为一个作品，两者仍分别可读", async (t) => {
  const options = await fixture(t);
  await write(options.source, "RJ99000001 正篇/chapter.mp4", "chapter");
  await write(options.source, "RJ99000001 单片.mp4", "standalone");
  const manifest = await prepareVoiceComicImport({ ...options, apply: true });
  assert.equal(manifest.works.length, 1);
  assert.equal(manifest.works[0].versions.length, 2);
  assert.equal(manifest.stats.video.files, 2);
  const file = manifest.works[0].versions.find((version) => version.kind === "file");
  const directory = manifest.works[0].versions.find((version) => version.kind === "directory");
  assert.equal(await fs.readFile(path.join(options.output, file.viewPath), "utf8"), "standalone");
  assert.equal(await fs.readFile(path.join(options.output, directory.viewPath, "chapter.mp4"), "utf8"), "chapter");
});

test("重复应用不覆盖已有视图，也不覆盖未知内容", async (t) => {
  const options = await fixture(t);
  await write(options.source, "RJ123456/a.mp4");
  await prepareVoiceComicImport({ ...options, apply: true });
  const manifestPath = path.join(options.output, "manifest.json");
  const originalManifest = await fs.readFile(manifestPath, "utf8");
  await assert.rejects(prepareVoiceComicImport({ ...options, apply: true }), /输出目录已存在/);
  assert.equal(await fs.readFile(manifestPath, "utf8"), originalManifest);
  const unknown = path.join(options.base, "unknown");
  await fs.mkdir(unknown);
  await fs.writeFile(path.join(unknown, "keep.txt"), "keep");
  await assert.rejects(prepareVoiceComicImport({ ...options, output: unknown, apply: true }), /输出目录已存在/);
  assert.equal(await fs.readFile(path.join(unknown, "keep.txt"), "utf8"), "keep");
});

test("拒绝源内输出及通过父目录链接绕回源内的输出", async (t) => {
  const options = await fixture(t);
  await assert.rejects(prepareVoiceComicImport({ ...options, output: path.join(options.source, "view"), apply: true }), /源目录之外/);
  const alias = path.join(options.base, "alias");
  await fs.symlink(options.source, alias, "dir");
  await assert.rejects(prepareVoiceComicImport({ ...options, output: path.join(alias, "view"), apply: true }), /源目录之外/);
  assert.deepEqual(await fs.readdir(options.source), []);
});

test("生成的容器链接目标与本机预览路径分离，并拒绝目标越界与源链接", async (t) => {
  const options = await fixture(t);
  await write(options.source, "RJ123456/a.mp4");
  const manifest = await prepareVoiceComicImport({ ...options, linkSourceRoot: "/comic-source", apply: true });
  const version = manifest.works[0].versions[0];
  assert.equal(version.linkTarget, "/comic-source/RJ123456");
  assert.equal(await fs.readlink(path.join(options.output, version.viewPath)), version.linkTarget);
  await assert.rejects(prepareVoiceComicImport({ ...options, output: path.join(options.base, "bad-view"), linkSourceRoot: "/comic/../escape" }), /容器源目录/);
  await fs.symlink(options.base, path.join(options.source, "RJ654321"), "dir");
  await assert.rejects(prepareVoiceComicImport({ ...options, output: path.join(options.base, "safe-view") }), /不允许符号链接/);
});

test("CC 编号碰撞在创建视图前报错，数字编号按 Kikoeru 规则归一", async (t) => {
  const options = await fixture(t);
  const customName = "自定义作品";
  const code = customCodeFor(customName, "directory");
  await write(options.source, `${customName}/a.mp4`);
  await write(options.source, `${code} 显式编号/b.mp4`);
  await assert.rejects(prepareVoiceComicImport({ ...options, apply: true }), /CC 编号碰撞/);
  await assert.rejects(fs.lstat(options.output), { code: "ENOENT" });
  await fs.rm(path.join(options.source, customName), { recursive: true });
  await write(options.source, "RJ1234567/c.mp4");
  const manifest = await prepareVoiceComicImport(options);
  assert.ok(manifest.works.some((work) => work.code === "RJ01234567"));
});

test("命令行默认预览不写入，错误参数返回中文错误", async (t) => {
  const options = await fixture(t);
  await write(options.source, "无编号作品/a.mp4");
  const script = fileURLToPath(new URL("../tools/prepare-voice-comic-import.mjs", import.meta.url));
  const preview = spawnSync(process.execPath, [script, "--source", options.source, "--output", options.output], { encoding: "utf8" });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /仅预览，未写入文件/);
  await assert.rejects(fs.lstat(options.output), { code: "ENOENT" });
  const invalid = spawnSync(process.execPath, [script, "--unknown"], { encoding: "utf8" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /未知参数/);
});
