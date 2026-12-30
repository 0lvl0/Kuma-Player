import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface MountedNetworkVolume {
  mountPath: string;
  mountUrl: string;
}

export interface StoredNetworkMountProfile {
  mountUrl: string;
  mountPath: string;
  relativePath: string;
}

export interface NetworkReconnectResult {
  connected: boolean;
  needsConfiguration: boolean;
  suggestedMountUrl: string | null;
  resolvedRootPath: string;
  profile: StoredNetworkMountProfile | null;
  message: string;
}

interface EnsureNetworkRootOptions {
  force?: boolean;
  rootId: number;
  rootPath: string;
  profile: StoredNetworkMountProfile | null;
  mountUrl?: string;
}

interface NetworkVolumeManagerDependencies {
  accessPath?: (targetPath: string) => Promise<void>;
  delay?: (milliseconds: number) => Promise<void>;
  listMountedVolumes?: () => Promise<MountedNetworkVolume[]>;
  listWindowsNetworkDrives?: () => Promise<Map<string, string>>;
  now?: () => number;
  openMountUrl: (mountUrl: string) => Promise<void>;
  platform?: NodeJS.Platform;
  pollAttempts?: number;
  pollIntervalMs?: number;
  probeTimeoutMs?: number;
  reconnectTimeoutMs?: number;
}

interface SystemProfilerVolume {
  spnetworkvolume_fsmtnonname?: unknown;
  spnetworkvolume_fstypename?: unknown;
  spnetworkvolume_mntfromname?: unknown;
}

/** macOS 挂载根；该流程仅处理 POSIX 路径，不依赖宿主平台。 */
const volumesRoot = "/Volumes";

function pathForPlatform(platform: NodeJS.Platform): typeof path {
  return platform === "win32" ? path.win32 : path.posix;
}

/** UNC 网络路径，如 \\NAS\share\folder */
function isUncNetworkPath(value: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(value);
}

/** Windows 盘符根，如 "e:"；仅匹配盘符形式，避免依赖宿主平台的 path.parse */
function windowsDriveRoot(value: string): string | null {
  const match = /^([a-zA-Z]:)[\\/]/.exec(value);
  return match ? match[1]!.toLowerCase() : null;
}

export class NetworkVolumeManager {
  private readonly accessPath: (targetPath: string) => Promise<void>;
  private readonly delay: (milliseconds: number) => Promise<void>;
  private readonly inflight = new Map<number, {
    force: boolean;
    mountUrl: string | null;
    promise: Promise<NetworkReconnectResult>;
  }>();
  private readonly listMountedVolumes: () => Promise<MountedNetworkVolume[]>;
  private readonly listWindowsNetworkDrives: () => Promise<Map<string, string>>;
  private readonly failureState = new Map<number, { count: number; failedAt: number }>();
  private readonly now: () => number;
  private readonly openMountUrl: (mountUrl: string) => Promise<void>;
  private readonly pathImpl: typeof path;
  private readonly platform: NodeJS.Platform;
  private readonly pollAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly probeTimeoutMs: number;
  private readonly reconnectTimeoutMs: number;

  constructor(dependencies: NetworkVolumeManagerDependencies) {
    this.accessPath = dependencies.accessPath ?? ((targetPath) => fs.access(targetPath));
    this.delay = dependencies.delay ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
    this.listMountedVolumes = dependencies.listMountedVolumes ?? listMountedNetworkVolumes;
    this.listWindowsNetworkDrives = dependencies.listWindowsNetworkDrives ?? listWindowsNetworkDrives;
    this.now = dependencies.now ?? Date.now;
    this.openMountUrl = dependencies.openMountUrl;
    this.platform = dependencies.platform ?? process.platform;
    this.pathImpl = pathForPlatform(this.platform);
    this.pollAttempts = dependencies.pollAttempts ?? 20;
    this.pollIntervalMs = dependencies.pollIntervalMs ?? 500;
    this.probeTimeoutMs = dependencies.probeTimeoutMs ?? 750;
    this.reconnectTimeoutMs = dependencies.reconnectTimeoutMs ?? 15_000;
  }

  ensureAvailable(options: EnsureNetworkRootOptions): Promise<NetworkReconnectResult> {
    const current = this.inflight.get(options.rootId);
    const requestedMountUrl = options.mountUrl?.trim() || options.profile?.mountUrl || null;
    if (current) {
      if (options.mountUrl && current.mountUrl !== requestedMountUrl) {
        return this.startOperation(options, requestedMountUrl);
      }
      if (options.force && !current.force) {
        return current.promise.then((result) => result.connected ? result : this.ensureAvailable(options));
      }
      return current.promise;
    }
    return this.startOperation(options, requestedMountUrl);
  }

  private startOperation(
    options: EnsureNetworkRootOptions,
    requestedMountUrl: string | null,
  ): Promise<NetworkReconnectResult> {
    let entry: {
      force: boolean;
      mountUrl: string | null;
      promise: Promise<NetworkReconnectResult>;
    };
    const operation = this.ensureAvailableOnce(options).finally(() => {
      if (this.inflight.get(options.rootId) === entry) this.inflight.delete(options.rootId);
    });
    entry = {
      force: options.force === true,
      mountUrl: requestedMountUrl,
      promise: operation,
    };
    this.inflight.set(options.rootId, entry);
    return operation;
  }

  private async ensureAvailableOnce(options: EnsureNetworkRootOptions): Promise<NetworkReconnectResult> {
    const pathImpl = this.pathImpl;
    const resolvedRootPath = pathImpl.resolve(options.rootPath);
    if (this.platform === "win32") {
      return this.ensureAvailableOnWindows(options, resolvedRootPath);
    }
    const volumeLocation = volumeLocationForRoot(resolvedRootPath, pathImpl);
    let mountUrl: string | null = null;
    try {
      mountUrl = options.mountUrl
        ? normalizeSmbMountUrl(options.mountUrl)
        : options.profile?.mountUrl
          ? normalizeSmbMountUrl(options.profile.mountUrl)
          : null;
    } catch (error) {
      return {
        ...unavailableResult(resolvedRootPath, error instanceof Error ? error.message : "NAS 地址无效。"),
        needsConfiguration: true,
      };
    }

    const mountedVolumes = await this.safeListMountedVolumes();
    if (mountUrl) {
      const relativePath = normalizeRelativePath(options.profile?.relativePath ?? volumeLocation?.relativePath ?? "", pathImpl);
      if (relativePath === null) {
        return {
          ...unavailableResult(resolvedRootPath, "NAS 资料库相对路径无效，请重新设置共享地址。"),
          needsConfiguration: true,
          suggestedMountUrl: mountUrlForDisplay(mountUrl),
        };
      }
      const mountedRoot = await this.findAvailableMountedRoot(
        mountedVolumes,
        mountUrl,
        relativePath,
        options.profile?.mountPath,
      );
      if (mountedRoot) {
        this.clearFailure(options.rootId);
        return connectedNetworkResult(mountedRoot.rootPath, mountedRoot.volume, relativePath, "NAS 已连接。");
      }
    } else {
      const containingVolume = findContainingNetworkVolume(resolvedRootPath, mountedVolumes, pathImpl);
      if (containingVolume && await canAccess(resolvedRootPath, this.accessPath, this.probeTimeoutMs)) {
        return {
          connected: true,
          needsConfiguration: false,
          suggestedMountUrl: null,
          resolvedRootPath,
          profile: profileForMountedRoot(resolvedRootPath, containingVolume, pathImpl),
          message: "NAS 已连接。",
        };
      }

      if (await canAccess(resolvedRootPath, this.accessPath, this.probeTimeoutMs)) {
        return {
          connected: true,
          needsConfiguration: false,
          suggestedMountUrl: null,
          resolvedRootPath,
          profile: null,
          message: "资料库目录可用。",
        };
      }
    }

    if (!mountUrl) {
      if (this.platform !== "darwin" || (!volumeLocation && !options.profile)) {
        return unavailableResult(resolvedRootPath, "资料库目录当前不可达，已继续保留原有索引。");
      }
      return {
        connected: false,
        needsConfiguration: true,
        suggestedMountUrl: null,
        resolvedRootPath,
        profile: null,
        message: "首次自动连接需要确认一次 NAS 共享地址，密码仍由 macOS 钥匙串保管。",
      };
    }

    const baseProfile = options.profile ?? {
      mountUrl,
      mountPath: volumeLocation?.mountPath ?? pathImpl.dirname(resolvedRootPath),
      relativePath: volumeLocation?.relativePath ?? "",
    };
    const relativePath = normalizeRelativePath(baseProfile.relativePath, pathImpl);
    if (relativePath === null) {
      return {
        ...unavailableResult(resolvedRootPath, "NAS 资料库相对路径无效，请重新设置共享地址。"),
        needsConfiguration: true,
        suggestedMountUrl: mountUrlForDisplay(mountUrl),
      };
    }
    const profile: StoredNetworkMountProfile = { ...baseProfile, mountUrl, relativePath };
    const failure = this.failureState.get(options.rootId);
    const cooldownMs = failure ? Math.min(30_000 * (2 ** Math.max(0, failure.count - 1)), 300_000) : 0;
    if (!options.force && failure && this.now() - failure.failedAt < cooldownMs) {
      return {
        ...unavailableResult(resolvedRootPath, "NAS 仍处于离线状态，应用稍后会自动重试；也可以点击“连接 NAS”立即重试。"),
        profile,
      };
    }

    try {
      await this.openMountUrl(mountUrl);
    } catch (error) {
      this.recordFailure(options.rootId);
      const message = error instanceof Error && error.message.trim()
        ? error.message.trim()
        : "macOS 未能发起 NAS 连接。";
      return {
        ...unavailableResult(resolvedRootPath, `自动连接 NAS 失败：${message}`),
        needsConfiguration: true,
        suggestedMountUrl: mountUrlForDisplay(mountUrl),
        profile,
      };
    }

    const deadline = Date.now() + this.reconnectTimeoutMs;
    for (let attempt = 0; attempt < this.pollAttempts && Date.now() < deadline; attempt += 1) {
      const volumes = await this.safeListMountedVolumes();
      const mountedRoot = await this.findAvailableMountedRoot(
        volumes,
        mountUrl,
        profile.relativePath,
        profile.mountPath,
      );
      if (mountedRoot) {
        this.clearFailure(options.rootId);
        return connectedNetworkResult(
          mountedRoot.rootPath,
          mountedRoot.volume,
          profile.relativePath,
          "NAS 已自动连接。",
        );
      }
      if (attempt + 1 < this.pollAttempts && Date.now() < deadline) {
        await this.delay(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())));
      }
    }

    this.recordFailure(options.rootId);
    return {
      ...unavailableResult(
        resolvedRootPath,
        "NAS 自动连接超时。请确认 NAS 已开机且网络可达；若 macOS 弹出认证窗口，请完成一次认证并勾选记住密码。",
      ),
      needsConfiguration: true,
      suggestedMountUrl: mountUrlForDisplay(mountUrl),
      profile,
    };
  }

  /**
   * Windows 没有 Finder/钥匙串式的挂载流程：UNC 路径与映射盘由系统在访问时
   * 惰性重连（凭据由 Windows 凭据管理器保存）。因此这里用“探测 + 有限轮询”
   * 代替 macOS 的 openMountUrl 流程，网络路径首次探测失败后短暂重试。
   */
  private async ensureAvailableOnWindows(
    options: EnsureNetworkRootOptions,
    resolvedRootPath: string,
  ): Promise<NetworkReconnectResult> {
    if (await canAccess(resolvedRootPath, this.accessPath, this.probeTimeoutMs)) {
      this.clearFailure(options.rootId);
      return {
        connected: true,
        needsConfiguration: false,
        suggestedMountUrl: null,
        resolvedRootPath,
        profile: null,
        message: "资料库目录可用。",
      };
    }

    const networkKind = await this.describeWindowsNetworkPath(options.rootPath);
    if (!networkKind) {
      return unavailableResult(resolvedRootPath, "资料库目录当前不可达，已继续保留原有索引。");
    }

    const failure = this.failureState.get(options.rootId);
    const cooldownMs = failure ? Math.min(30_000 * (2 ** Math.max(0, failure.count - 1)), 300_000) : 0;
    if (!options.force && failure && this.now() - failure.failedAt < cooldownMs) {
      return unavailableResult(resolvedRootPath, "NAS 仍处于离线状态，应用稍后会自动重试；也可以点击“连接 NAS”立即重试。");
    }

    const deadline = Date.now() + this.reconnectTimeoutMs;
    for (let attempt = 0; attempt < this.pollAttempts && Date.now() < deadline; attempt += 1) {
      if (await canAccess(resolvedRootPath, this.accessPath, this.probeTimeoutMs)) {
        this.clearFailure(options.rootId);
        return {
          connected: true,
          needsConfiguration: false,
          suggestedMountUrl: null,
          resolvedRootPath,
          profile: null,
          message: "NAS 已连接。",
        };
      }
      if (attempt + 1 < this.pollAttempts && Date.now() < deadline) {
        await this.delay(Math.min(this.pollIntervalMs, Math.max(0, deadline - Date.now())));
      }
    }

    this.recordFailure(options.rootId);
    return unavailableResult(resolvedRootPath, networkKind.unreachableMessage);
  }

  private async describeWindowsNetworkPath(rawRootPath: string): Promise<{ unreachableMessage: string } | null> {
    if (isUncNetworkPath(rawRootPath)) {
      return {
        unreachableMessage: `无法访问网络路径 ${rawRootPath}，请确认 NAS 已开机且网络可达；Windows 会在访问时使用已保存的凭据自动重连。`,
      };
    }
    const drive = windowsDriveRoot(rawRootPath);
    if (!drive) return null;
    const mappings = await this.safeListWindowsNetworkDrives();
    const share = mappings.get(drive);
    if (!share) return null;
    return {
      unreachableMessage: `无法访问 ${rawRootPath}（${share} 的映射盘），请确认 NAS 已开机且网络映射仍有效；可在资源管理器或 net use 中检查该盘符。`,
    };
  }

  private async safeListWindowsNetworkDrives(): Promise<Map<string, string>> {
    try {
      return await withTimeout(this.listWindowsNetworkDrives(), this.probeTimeoutMs, new Map());
    } catch {
      return new Map();
    }
  }

  private async findAvailableMountedRoot(
    volumes: MountedNetworkVolume[],
    mountUrl: string,
    relativePath: string,
    preferredMountPath?: string,
  ): Promise<{ rootPath: string; volume: MountedNetworkVolume } | null> {
    const candidates: Array<{ rootPath: string; volume: MountedNetworkVolume }> = [];
    const matchingVolumes = volumes
      .filter((volume) => matchesSmbShare(volume.mountUrl, mountUrl))
      .sort((left, right) => Number(samePath(left.mountPath, preferredMountPath ?? "", this.pathImpl))
        - Number(samePath(right.mountPath, preferredMountPath ?? "", this.pathImpl)));
    for (const volume of matchingVolumes) {
      const rootPath = resolveInsideMount(volume.mountPath, relativePath, this.pathImpl);
      if (rootPath && await canAccess(rootPath, this.accessPath, this.probeTimeoutMs)) {
        candidates.push({ rootPath, volume });
      }
    }
    const preferred = candidates.find((candidate) => samePath(candidate.volume.mountPath, preferredMountPath ?? "", this.pathImpl));
    if (preferred) return preferred;
    return candidates.length === 1 ? candidates[0] : null;
  }

  private clearFailure(rootId: number): void {
    this.failureState.delete(rootId);
  }

  private recordFailure(rootId: number): void {
    const current = this.failureState.get(rootId);
    this.failureState.set(rootId, {
      count: (current?.count ?? 0) + 1,
      failedAt: this.now(),
    });
  }

  private async safeListMountedVolumes(): Promise<MountedNetworkVolume[]> {
    try {
      return await withTimeout(this.listMountedVolumes(), this.probeTimeoutMs, []);
    } catch {
      return [];
    }
  }


}

export async function listMountedNetworkVolumes(): Promise<MountedNetworkVolume[]> {
  const stdout = await execFileText("/usr/sbin/system_profiler", ["SPNetworkVolumeDataType", "-json"], 1_000);
  return parseSystemProfilerNetworkVolumes(stdout);
}

/**
 * 解析 `net use` 输出中的盘符映射（盘符 -> UNC 共享，如 e: -> \\NAS\share）。
 * 各语言版本的列宽与状态词不同，但盘符与 UNC 列始终是 ASCII，按内容提取。
 */
export function parseWindowsNetUseOutput(stdout: string): Map<string, string> {
  const mappings = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const match = /([a-zA-Z]:)\s+(\\\\[^\s]+)/.exec(line);
    if (!match) continue;
    mappings.set(match[1]!.toLowerCase(), match[2]!.replace(/\/+$/, ""));
  }
  return mappings;
}

export async function listWindowsNetworkDrives(): Promise<Map<string, string>> {
  try {
    const stdout = await execFileText("net", ["use"], 2_000);
    return parseWindowsNetUseOutput(stdout);
  } catch {
    return new Map();
  }
}

export function normalizeSmbMountUrl(value: string): string {
  const parsed = new URL(value.trim());
  if (parsed.protocol !== "smb:") throw new Error("目前自动连接仅支持 smb:// NAS 地址。");
  if (!parsed.hostname) throw new Error("NAS 地址缺少主机名。");
  if (parsed.password) throw new Error("NAS 地址中不要填写密码；密码应由 macOS 钥匙串保存。");
  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length !== 1) throw new Error("NAS 地址应填写到共享目录，例如 smb://主机/共享名称。");
  parsed.hostname = normalizeSmbHost(parsed.hostname);
  if (parsed.port === "445") parsed.port = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString().replace(/\/$/, "");
}

export function parseSystemProfilerNetworkVolumes(stdout: string): MountedNetworkVolume[] {
  const parsed = JSON.parse(stdout) as { SPNetworkVolumeDataType?: unknown };
  const rows = Array.isArray(parsed.SPNetworkVolumeDataType)
    ? parsed.SPNetworkVolumeDataType as SystemProfilerVolume[]
    : [];
  return rows.flatMap((row) => {
    if (
      row.spnetworkvolume_fstypename !== "smbfs"
      || typeof row.spnetworkvolume_fsmtnonname !== "string"
      || typeof row.spnetworkvolume_mntfromname !== "string"
    ) return [];
    const mountUrl = smbMountUrlFromSource(row.spnetworkvolume_mntfromname);
    return mountUrl ? [{ mountPath: path.posix.resolve(row.spnetworkvolume_fsmtnonname), mountUrl }] : [];
  });
}

function unavailableResult(rootPath: string, message: string): NetworkReconnectResult {
  return {
    connected: false,
    needsConfiguration: false,
    suggestedMountUrl: null,
    resolvedRootPath: rootPath,
    profile: null,
    message,
  };
}

function profileForMountedRoot(rootPath: string, volume: MountedNetworkVolume, pathImpl: typeof path): StoredNetworkMountProfile {
  const relativePath = relativePathInside(rootPath, volume.mountPath, pathImpl);
  if (relativePath === null) throw new Error("NAS 资料库路径不在当前共享目录内。");
  return {
    mountUrl: normalizeSmbMountUrl(volume.mountUrl),
    mountPath: volume.mountPath,
    relativePath,
  };
}

function connectedNetworkResult(
  rootPath: string,
  volume: MountedNetworkVolume,
  relativePath: string,
  message: string,
): NetworkReconnectResult {
  return {
    connected: true,
    needsConfiguration: false,
    suggestedMountUrl: null,
    resolvedRootPath: rootPath,
    profile: {
      mountUrl: normalizeSmbMountUrl(volume.mountUrl),
      mountPath: volume.mountPath,
      relativePath,
    },
    message,
  };
}

function volumeLocationForRoot(
  rootPath: string,
  pathImpl: typeof path,
): { mountPath: string; relativePath: string; volumeName: string } | null {
  const relativeToVolumes = relativePathInside(rootPath, volumesRoot, pathImpl);
  if (relativeToVolumes === null) return null;
  if (!relativeToVolumes || relativeToVolumes.startsWith("..") || pathImpl.isAbsolute(relativeToVolumes)) return null;
  const [volumeName, ...relativeSegments] = relativeToVolumes.split(pathImpl.sep).filter(Boolean);
  if (!volumeName || volumeName.startsWith(".")) return null;
  return {
    mountPath: pathImpl.join(volumesRoot, volumeName),
    relativePath: relativeSegments.join(pathImpl.sep),
    volumeName,
  };
}

function findContainingNetworkVolume(
  rootPath: string,
  volumes: MountedNetworkVolume[],
  pathImpl: typeof path,
): MountedNetworkVolume | null {
  return volumes
    .filter((volume) => isPathInside(rootPath, volume.mountPath, pathImpl))
    .sort((left, right) => right.mountPath.length - left.mountPath.length)[0] ?? null;
}

function isPathInside(candidatePath: string, parentPath: string, pathImpl: typeof path): boolean {
  return relativePathInside(candidatePath, parentPath, pathImpl) !== null;
}

function smbMountUrlFromSource(source: string): string | null {
  if (!source.startsWith("//")) return null;
  try {
    return normalizeSmbMountUrl(`smb:${source}`);
  } catch {
    return null;
  }
}

function matchesSmbShare(actual: string, expected: string): boolean {
  try {
    const actualUrl = new URL(normalizeSmbMountUrl(actual));
    const expectedUrl = new URL(normalizeSmbMountUrl(expected));
    const actualUsername = decodeURIComponent(actualUrl.username).normalize("NFC").toLocaleLowerCase();
    const expectedUsername = decodeURIComponent(expectedUrl.username).normalize("NFC").toLocaleLowerCase();
    return normalizeSmbHost(actualUrl.hostname) === normalizeSmbHost(expectedUrl.hostname)
      && (actualUrl.port || "445") === (expectedUrl.port || "445")
      && decodeURIComponent(actualUrl.pathname).normalize("NFC").toLocaleLowerCase()
        === decodeURIComponent(expectedUrl.pathname).normalize("NFC").toLocaleLowerCase()
      && (!expectedUsername || actualUsername === expectedUsername);
  } catch {
    return false;
  }
}

function normalizeSmbHost(hostname: string): string {
  return hostname.normalize("NFC").replace(/\.+$/u, "").toLocaleLowerCase();
}

function mountUrlForDisplay(mountUrl: string): string {
  try {
    return decodeURI(mountUrl);
  } catch {
    return mountUrl;
  }
}

function normalizeRelativePath(relativePath: string, pathImpl: typeof path = path.posix): string | null {
  const normalized = relativePath.normalize("NFC");
  if (pathImpl.isAbsolute(normalized)) return null;
  const segments = normalized.split(/[\\/]+/u).filter(Boolean);
  if (segments.some((segment) => segment === "..")) return null;
  return segments.join(pathImpl.sep);
}

function relativePathInside(candidatePath: string, parentPath: string, pathImpl: typeof path = path.posix): string | null {
  const normalizedParent = pathImpl.resolve(parentPath).normalize("NFC");
  const normalizedCandidate = pathImpl.resolve(candidatePath).normalize("NFC");
  const relative = pathImpl.relative(normalizedParent, normalizedCandidate);
  return relative === "" || (!relative.startsWith("..") && !pathImpl.isAbsolute(relative))
    ? relative
    : null;
}

function resolveInsideMount(mountPath: string, relativePath: string, pathImpl: typeof path = path.posix): string | null {
  const normalizedRelativePath = normalizeRelativePath(relativePath, pathImpl);
  if (normalizedRelativePath === null) return null;
  const resolved = pathImpl.resolve(mountPath, normalizedRelativePath);
  return isPathInside(resolved, mountPath, pathImpl) ? resolved : null;
}

function samePath(left: string, right: string, pathImpl: typeof path = path.posix): boolean {
  if (!left || !right) return false;
  return pathImpl.resolve(left).normalize("NFC") === pathImpl.resolve(right).normalize("NFC");
}

async function canAccess(
  targetPath: string,
  accessPath: (targetPath: string) => Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  try {
    return await withTimeout(accessPath(targetPath).then(() => true, () => false), timeoutMs, false);
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    void promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

function execFileText(executable: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { encoding: "utf8", timeout }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}
