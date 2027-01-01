import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, unlinkSync, type Stats } from "node:fs";
import { isAbsolute } from "node:path";
import type { NasDownloadIndependentInput } from "../../shared/nasDownload.js";

const importFlag = "--import-nas-config=";
const maxImportBytes = 64 * 1024;
export type NasConfigImportResult = "not-requested" | "imported" | "failed";

/** The caller wraps configure + consume in one database transaction. No input reaches logs. */
export function importNasConfigFromArgs(
  args: readonly string[],
  commit: (input: NasDownloadIndependentInput, consumeSource: () => void) => void,
): NasConfigImportResult {
  const matches = args.filter((argument) => argument === "--import-nas-config" || argument.startsWith(importFlag));
  if (matches.length === 0) return "not-requested";
  let descriptor: number | undefined;
  try {
    if (matches.length !== 1 || !matches[0].startsWith(importFlag)) throw new Error();
    const path = matches[0].slice(importFlag.length);
    if (!isAbsolute(path) || path.includes("\0") || typeof process.getuid !== "function") throw new Error();
    const uid = process.getuid();
    const initial = lstatSync(path);
    validateFile(initial, uid);
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(descriptor);
    validateFile(opened, uid);
    if (!sameFile(initial, opened)) throw new Error();
    const bytes = Buffer.alloc(maxImportBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > maxImportBytes || !sameFile(opened, fstatSync(descriptor))) throw new Error();
    const input: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)));
    bytes.fill(0);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error();
    const fields = input as Record<string, unknown>;
    if (Object.keys(fields).sort().join(",") !== "serviceUrl,token"
      || typeof fields.serviceUrl !== "string" || !fields.serviceUrl.trim()
      || typeof fields.token !== "string" || !fields.token.trim()) throw new Error();
    let consumed = false;
    const sourceDescriptor = descriptor;
    commit({ serviceUrl: fields.serviceUrl, token: fields.token }, () => {
      if (consumed || !sameFile(opened, fstatSync(sourceDescriptor)) || !sameFile(opened, lstatSync(path))) throw new Error();
      unlinkSync(path);
      consumed = true;
    });
    if (!consumed) throw new Error();
    return "imported";
  } catch {
    // Filesystem errors and configure errors can contain paths or secrets. Never expose either.
    return "failed";
  } finally {
    if (descriptor !== undefined) {
      try { closeSync(descriptor); } catch { /* No sensitive diagnostics during startup. */ }
    }
  }
}

function validateFile(file: Stats, uid: number): void {
  if (!file.isFile() || file.uid !== uid || file.nlink !== 1 || (file.mode & 0o7777) !== 0o600
    || file.size <= 0 || file.size > maxImportBytes) throw new Error();
}

function sameFile(left: Stats, right: Stats): boolean {
  return right.isFile() && left.dev === right.dev && left.ino === right.ino && left.uid === right.uid
    && left.mode === right.mode && left.nlink === right.nlink && left.size === right.size
    && left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs;
}
