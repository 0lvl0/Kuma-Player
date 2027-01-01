import fs from "node:fs/promises";
import path from "node:path";
import type { Dirent } from "node:fs";
import { audioExtensions, imageExtensions, subtitleExtensions, videoExtensions } from "../src/shared/mediaTypes.js";
import type { MediaType } from "../src/shared/mediaTypes.js";
import { mediaVersion } from "./mediaVersion.js";
import type { LibraryIndex, ServerMediaFile, ServerWork } from "./types.js";

const rjPattern = /RJ\d{6,9}(?!\d)/i;

export async function scanMediaLibrary(libraryRoot: string): Promise<LibraryIndex> {
  const root = path.resolve(libraryRoot);
  // A disconnected root must fail the scan instead of replacing the index with an empty one.
  const entries = await fs.readdir(root, { withFileTypes: true });
  const workDirs = entries.filter((entry) => entry.isDirectory());
  const rootFiles = entries.filter((entry) => entry.isFile());
  const works: ServerWork[] = [];
  const folders: Array<{ root: string; files: ServerMediaFile[]; code: string | null }> = [];
  const counts = new Map<string, number>();

  for (const entry of workDirs) {
    const workRoot = path.join(root, entry.name);
    const files = await collectMediaFiles(root, workRoot);
    if (files.length > 0) {
      const code = entry.name.match(rjPattern)?.[0]?.toUpperCase() ?? null;
      if (code) counts.set(code, (counts.get(code) ?? 0) + 1);
      folders.push({ root: workRoot, files, code });
    }
  }
  for (const folder of folders) {
    const duplicate = folder.code !== null && counts.get(folder.code)! > 1;
    works.push(createWork(folder.root, folder.files, folder.code, duplicate));
  }

  const looseFiles: ServerMediaFile[] = [];
  for (const entry of rootFiles) {
    const filePath = path.join(root, entry.name);
    const mediaType = classifyMediaPath(filePath);
    if (!mediaType) continue;
    looseFiles.push(await createMediaFile(root, filePath, mediaType, "single_file:pending"));
  }

  for (const file of looseFiles) {
    const id = `single_file:${file.relativePath}`;
    works.push({
      id,
      sourceType: "single_file",
      externalId: file.relativePath,
      rjCode: null,
      workKind: "single_file",
      language: "unknown",
      creator: null,
      title: path.basename(file.relativePath, path.extname(file.relativePath)),
      circle: null,
      rootPath: root,
      coverAssetId: null,
      files: [{ ...file, id: mediaFileId(id, file.relativePath), workId: id }],
      metadataJson: null,
    });
  }

  return {
    scannedAt: new Date().toISOString(),
    rootPath: root,
    works: works.sort((a, b) => a.id.localeCompare(b.id)),
  };
}

async function collectMediaFiles(libraryRoot: string, workRoot: string): Promise<ServerMediaFile[]> {
  const collected: ServerMediaFile[] = [];

  async function visit(currentPath: string): Promise<void> {
    const entries = await safeReadDir(currentPath);
    for (const entry of entries) {
      const entryPath = path.join(currentPath, entry.name);
      if (entry.isDirectory()) {
        await visit(entryPath);
        continue;
      }
      if (!entry.isFile()) continue;

      const mediaType = classifyMediaPath(entryPath);
      if (!mediaType) continue;
      collected.push(await createMediaFile(libraryRoot, entryPath, mediaType, "pending"));
    }
  }

  await visit(workRoot);
  return collected.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
}

async function safeReadDir(directoryPath: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

async function createMediaFile(
  libraryRoot: string,
  filePath: string,
  type: MediaType,
  workId: string,
): Promise<ServerMediaFile> {
  const stats = await fs.stat(filePath, { bigint: true });
  const relativePath = normalizeRelativePath(path.relative(libraryRoot, filePath));
  return {
    id: mediaFileId(workId, relativePath),
    workId,
    type,
    absolutePath: path.resolve(filePath),
    relativePath,
    sizeBytes: Number(stats.size),
    modifiedAt: stats.mtime.toISOString(),
    mediaVersion: mediaVersion(stats),
  };
}

function createWork(workRoot: string, files: ServerMediaFile[], rjCode: string | null, duplicate: boolean): ServerWork {
  const folder = path.basename(workRoot);
  // Generic libraries keep editions separate. Only ambiguous RJ groups need a suffix.
  const id = rjCode ? "dlsite:" + rjCode : "generic_folder:" + folder;
  const workId = duplicate ? id + ":" + Buffer.from(folder).toString("base64url") : id;
  const title = duplicate ? folder : rjCode ?? folder;
  const indexed = files.map((file) => ({ ...file, id: mediaFileId(workId, file.relativePath), workId }));
  const cover = selectCover(indexed);

  return {
    id: workId,
    sourceType: rjCode ? "dlsite" : "generic_folder",
    externalId: rjCode,
    rjCode,
    workKind: "folder",
    language: "unknown",
    creator: null,
    title,
    circle: null,
    rootPath: path.resolve(workRoot),
    coverAssetId: cover?.id ?? null,
    files: indexed,
    metadataJson: null,
  };
}

function selectCover(files: ServerMediaFile[]): ServerMediaFile | null {
  const images = files.filter((file) => file.type === "image");
  return images.find((file) => /(^|\/)(folder|cover|front)\./i.test(file.relativePath)) ?? images[0] ?? null;
}

function classifyMediaPath(filePath: string): MediaType | null {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  if ((audioExtensions as readonly string[]).includes(extension)) return "audio";
  if ((videoExtensions as readonly string[]).includes(extension)) return "video";
  if ((imageExtensions as readonly string[]).includes(extension)) return "image";
  if ((subtitleExtensions as readonly string[]).includes(extension)) return "subtitle";
  return null;
}

function mediaFileId(workId: string, relativePath: string): string {
  return Buffer.from(`${workId}\n${normalizeRelativePath(relativePath)}`).toString("base64url");
}

function normalizeRelativePath(relativePath: string): string {
  return relativePath.split(path.sep).join("/");
}

function isMissingPathError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}
