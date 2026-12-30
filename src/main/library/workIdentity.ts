import path from "node:path";
import type { SourceType, WorkKind, WorkLanguage } from "../../shared/types.js";
import { extractRjCode } from "./rjParser.js";

export interface WorkIdentity {
  id: string;
  sourceType: SourceType;
  externalId: string | null;
  rjCode: string | null;
  workKind: WorkKind;
  language: WorkLanguage;
  creator: string | null;
  title: string | null;
  rootPath: string;
}

/**
 * Creates the provisional identity used while scanning a filesystem root.
 * The repository adds the immutable library-root id before persistence.
 */
export function createLocalFolderWorkIdentity(folderPath: string, libraryRoot: string): WorkIdentity {
  const resolvedFolderPath = path.resolve(folderPath);
  return {
    id: createLocalPathIdentity(libraryRoot, resolvedFolderPath, "folder"),
    sourceType: "local",
    externalId: null,
    rjCode: extractRjCode(path.basename(resolvedFolderPath)),
    workKind: "folder",
    language: inferLanguage(resolvedFolderPath),
    creator: null,
    title: path.basename(resolvedFolderPath),
    rootPath: resolvedFolderPath,
  };
}

export function createDlsiteWorkIdentity(libraryRoot: string, filePath: string): WorkIdentity | null {
  const rjCode = extractRjCode(filePath);
  if (!rjCode) return null;

  const rootPath = findWorkRoot(libraryRoot, filePath, rjCode);
  return createLocalFolderWorkIdentity(rootPath, libraryRoot);
}

export function createDlsiteFolderWorkIdentity(folderPath: string): WorkIdentity | null {
  const rjCode = extractRjCode(path.basename(folderPath));
  if (!rjCode) return null;

  return createLocalFolderWorkIdentity(folderPath, path.dirname(folderPath));
}

export function createGenericFolderWorkIdentityFromRoot(
  folderPath: string,
  libraryRoot = path.dirname(folderPath),
  scopeToAbsolutePath = false,
): WorkIdentity {
  // `scopeToAbsolutePath` is retained for source compatibility. Local
  // identities are always scoped to the supplied root and never to a title.
  const identityRoot = scopeToAbsolutePath ? path.dirname(path.resolve(folderPath)) : libraryRoot;
  return createLocalFolderWorkIdentity(folderPath, identityRoot);
}

export function createGenericFolderWorkIdentity(libraryRoot: string, filePath: string): WorkIdentity | null {
  const relativeParts = path.relative(libraryRoot, filePath).split(path.sep);
  if (relativeParts.length < 2) return null;

  const rootPath = path.join(libraryRoot, relativeParts[0]);
  return createLocalFolderWorkIdentity(rootPath, libraryRoot);
}

export function createSingleFileWorkIdentity(libraryRoot: string, filePath: string): WorkIdentity {
  const fileName = path.basename(filePath);
  const resolvedFilePath = path.resolve(filePath);
  return {
    id: createLocalPathIdentity(libraryRoot, resolvedFilePath, "single_file"),
    sourceType: "local",
    externalId: null,
    rjCode: extractRjCode(fileName),
    workKind: "single_file",
    language: inferLanguage(resolvedFilePath),
    creator: null,
    title: path.basename(fileName, path.extname(fileName)),
    rootPath: resolvedFilePath,
  };
}

export function inferLanguage(input: string): WorkLanguage {
  const basename = path.basename(input);
  const rjCode = extractRjCode(basename);
  const name = rjCode ? basename.replace(new RegExp(rjCode, "ig"), "") : basename;
  if (/[\u3040-\u30ff]/.test(name)) return "ja";
  if (/[\u4e00-\u9fff]/.test(name)) return "zh";
  if (/[A-Za-z]/.test(name)) return "en";
  return "unknown";
}

export function normalizeLocalRelativePath(libraryRoot: string, workPath: string): string {
  const relativePath = path.relative(path.resolve(libraryRoot), path.resolve(workPath));
  if (relativePath === "") return ".";
  if (path.isAbsolute(relativePath) || relativePath === ".." || relativePath.startsWith(`..${path.sep}`)) {
    throw new Error(`作品路径不在资料库根目录内: ${workPath}`);
  }
  return relativePath.split(path.sep).join("/").normalize("NFC");
}

export function createLocalPathIdentity(libraryRoot: string, workPath: string, workKind: WorkKind): string {
  return `local:${workKind}:${encodeURIComponent(normalizeLocalRelativePath(libraryRoot, workPath))}`;
}

export function createPersistedLocalWorkId(
  libraryRootId: number,
  workKind: WorkKind,
  normalizedRelativePath: string,
): string {
  return `local:root-${libraryRootId}:${workKind}:${encodeURIComponent(normalizedRelativePath.normalize("NFC"))}`;
}

function findWorkRoot(libraryRoot: string, filePath: string, rjCode: string): string {
  const relativeParts = path.relative(libraryRoot, filePath).split(path.sep);
  const rjIndex = relativeParts.findIndex((part) => part.toUpperCase().includes(rjCode));
  if (rjIndex < 0) return libraryRoot;
  return path.join(libraryRoot, ...relativeParts.slice(0, rjIndex + 1));
}
