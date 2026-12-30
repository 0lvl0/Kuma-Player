import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function readVoiceComicToken(tokenFile: string | undefined): string {
  if (!tokenFile) throw new Error("NAS_API_TOKEN_FILE is required for voice-comic-test");
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error("NAS API token must contain 32–256 safe characters");
  return token;
}

/** Publish a complete key atomically. Concurrent starts and restarts use the same key. */
export function persistentVoiceComicToken(dataDir: string): string {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(dataDir, "api-token");
  if (!fs.existsSync(keyPath)) {
    const temporary = path.join(dataDir, `.api-token-${randomUUID()}.tmp`);
    fs.writeFileSync(temporary, randomBytes(32).toString("hex") + "\n", { flag: "wx", mode: 0o600 });
    try {
      fs.linkSync(temporary, keyPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      fs.unlinkSync(temporary);
    }
  }
  return readVoiceComicToken(keyPath);
}

/** The development exception is local to the actual listener, never a forwarded host. */
export function standardApiToken(dataDir: string, bindHost: string, env: NodeJS.ProcessEnv): string | undefined {
  if (env.NAS_API_TOKEN_FILE) return readVoiceComicToken(env.NAS_API_TOKEN_FILE);
  if (env.NAS_ALLOW_UNAUTHENTICATED_LOOPBACK === "1") {
    if (bindHost === "127.0.0.1" || bindHost === "::1") return undefined;
    throw new Error("NAS_ALLOW_UNAUTHENTICATED_LOOPBACK requires a loopback listener");
  }
  return persistentVoiceComicToken(dataDir);
}

export function assertSeparateVoiceComicData(libraryRoot: string, dataDir: string): void {
  const source = fs.realpathSync(libraryRoot);
  // Resolve existing ancestors too, so a symlink cannot turn a separate data directory into the source.
  let ancestor = path.resolve(dataDir);
  const missing: string[] = [];
  while (!fs.existsSync(ancestor)) {
    missing.unshift(path.basename(ancestor));
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error("Cannot resolve voice comic data directory");
    ancestor = parent;
  }
  const data = path.join(fs.realpathSync(ancestor), ...missing);
  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  };
  if (contains(source, data) || contains(data, source)) throw new Error("Voice comic source and data directories must be separate");
}
