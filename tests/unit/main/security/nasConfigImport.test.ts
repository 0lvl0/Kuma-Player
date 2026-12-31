// @vitest-environment node
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { importNasConfigFromArgs } from "../../../../src/main/security/nasConfigImport";

let directory: string;
let file: string;
const config = { serviceUrl: "http://100.64.0.8:8081", token: "private-example-token" };
// The one-shot importer requires a UID and a private POSIX file mode.
const hasPosixOwner = typeof process.getuid === "function";
function save(value: unknown = config) { writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); }
function argument(path = file) { return `--import-nas-config=${path}`; }

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), "nas-config-import-")); file = join(directory, "private.json"); });
afterEach(() => { vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }); });

describe("explicit private NAS config import", () => {
  it("does nothing without the exact explicit argument", () => {
    const commit = vi.fn();
    expect(importNasConfigFromArgs(["player", "--other=file", "--import-nas-configure=/file"], commit)).toBe("not-requested");
    expect(commit).not.toHaveBeenCalled();
  });

  it.skipIf(hasPosixOwner)("leaves private files untouched when ownership cannot be checked", () => {
    save();
    const commit = vi.fn();
    expect(importNasConfigFromArgs(["player", argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify(config));
  });

  it.runIf(hasPosixOwner)("imports only the two supported fields and consumes only the specified file", () => {
    save();
    const sibling = join(directory, "keep.json");
    writeFileSync(sibling, "preserve", { mode: 0o600 });
    const commit = vi.fn((_input, consume) => consume());
    expect(importNasConfigFromArgs(["player", argument()], commit)).toBe("imported");
    expect(commit).toHaveBeenCalledWith(config, expect.any(Function));
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(sibling, "utf8")).toBe("preserve");
  });

  it.each([
    ["--import-nas-config"], ["--import-nas-config=relative.json"], ["--import-nas-config="],
  ])("rejects malformed invocation %s", (...args) => {
    const commit = vi.fn();
    expect(importNasConfigFromArgs(args, commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
  });

  it("rejects duplicate arguments before applying any configuration", () => {
    save();
    const commit = vi.fn();
    expect(importNasConfigFromArgs([argument(), argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it.each([0o644, 0o660, 0o640, 0o602, 0o700])("rejects file mode %s", (mode) => {
    save(); chmodSync(file, mode);
    const commit = vi.fn();
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it.runIf(hasPosixOwner)("rejects another user's file", () => {
    save();
    const uid = process.getuid!();
    vi.spyOn(process as { getuid: () => number }, "getuid").mockReturnValue(uid + 1);
    const commit = vi.fn();
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(["symlink", "hardlink", "directory"])("rejects a %s", (kind) => {
    const target = join(directory, "original.json");
    writeFileSync(target, JSON.stringify(config), { mode: 0o600 });
    if (kind === "symlink") {
      if (process.platform === "win32") {
        const folder = join(directory, "other");
        mkdirSync(folder);
        symlinkSync(folder, file, "junction");
      } else symlinkSync(target, file);
    }
    if (kind === "hardlink") linkSync(target, file);
    if (kind === "directory") mkdirSync(file, { mode: 0o600 });
    const commit = vi.fn();
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(target)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  it("rejects over 64 KiB without calling the config client", () => {
    writeFileSync(file, Buffer.alloc(64 * 1024 + 1), { mode: 0o600 });
    const commit = vi.fn();
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([{}, [], null, { serviceUrl: config.serviceUrl }, { ...config, extra: "not-allowed" }, { ...config, token: "" }, { ...config, serviceUrl: " " }])("rejects invalid shape %j", (value) => {
    save(value);
    const commit = vi.fn();
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(commit).not.toHaveBeenCalled();
    expect(existsSync(file)).toBe(true);
  });

  it("does not leak configure errors or delete the source when validation/encryption fails", () => {
    save();
    const commit = vi.fn(() => { throw new Error(`unsafe diagnostic ${config.token}`); });
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(existsSync(file)).toBe(true);
  });

  it.runIf(hasPosixOwner)("refuses to delete a file replaced while configuring", () => {
    save();
    const commit = vi.fn((_input, consume) => {
      unlinkSync(file);
      writeFileSync(file, "do not remove", { mode: 0o600 });
      consume();
    });
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(readFileSync(file, "utf8")).toBe("do not remove");
  });

  it.runIf(hasPosixOwner)("refuses to consume a source whose permissions changed during the transaction", () => {
    save();
    const commit = vi.fn((_input, consume) => { chmodSync(file, 0o644); consume(); });
    expect(importNasConfigFromArgs([argument()], commit)).toBe("failed");
    expect(existsSync(file)).toBe(true);
  });
});
