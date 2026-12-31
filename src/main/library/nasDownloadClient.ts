import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type {
  NasDownloadConfig, NasDownloadConfigureInput, NasDownloadEnqueueInput,
  NasDownloadJob, NasDownloadJobInput, NasDownloadStatus, NasDownloadSource,
  NasDownloadPreview, NasInventoryInput, NasWorkInventory,
} from "../../shared/nasDownload.js";
import { normalizeNasWorkId } from "../../shared/nasDownload.js";
import { isAsmrServerUrl, normalizeAsmrServerUrl } from "../../shared/kikoeruProvider.js";
import type { KikoeruSecretEncryption } from "./kikoeruAuth.js";

export interface SavedNasDownloadConfig {
  serviceUrl: string;
  encryptedToken: string | null;
}

export interface NasDownloadStorage {
  get(): SavedNasDownloadConfig | null;
  otherServiceUrls?(): string[];
  getSaved?(serviceUrl: string): SavedNasDownloadConfig | null;
  save(config: SavedNasDownloadConfig): void;
  clear(): void;
}

const maxResponseBytes = 8 * 1024 * 1024;
const maxRequestBytes = 1024 * 1024;
const maxManifestEntries = 50_000;
const manifestLimitMessage = "文件清单最多支持 50000 个文件和目录。";
const nonNegativeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const shortText = z.string().max(4096);
const jobSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/),
  workId: z.string().min(1).max(32),
  title: shortText,
  sourceUrl: z.string().max(2048),
  state: z.enum(["queued", "preparing", "downloading", "verifying", "paused", "failed", "scan_pending", "completed", "exists"]),
  retryInSeconds: nonNegativeInteger.nullish(),
  totalFiles: nonNegativeInteger,
  completedFiles: nonNegativeInteger,
  totalBytes: nonNegativeInteger,
  downloadedBytes: nonNegativeInteger,
  currentFile: shortText.nullable(),
  error: shortText.nullable(),
  destination: shortText.nullable(),
  createdAt: z.string().datetime({ offset: true }),
  updatedAt: z.string().datetime({ offset: true }),
});
const jobsSchema = z.array(jobSchema).max(10_000);
const statusSchema = z.object({
  version: z.string().min(1).max(128),
  proxyConfigured: z.boolean(),
  proxyOnline: z.boolean(),
  sourceOnline: z.boolean(),
  kikoeruOnline: z.boolean(),
  libraryWritable: z.boolean(),
  freeBytes: nonNegativeInteger,
  message: shortText.nullable(),
});
const inventorySchema = z.object({
  workId: z.string().max(32), state: z.enum(["exists", "missing", "unknown"]),
  inLibrary: z.boolean().nullable(), indexed: z.boolean().nullable(),
  mediaStatus: z.enum(["present", "placeholder", "link", "unreadable"]).optional(),
  destination: shortText.nullable(), job: jobSchema.nullable(), message: shortText.nullable(),
});
const relativePathSchema = z.string().min(1).max(4096).refine((value) =>
  !/[\\\x00-\x1f\x7f]/.test(value) && value.split("/").every((part) => part !== "" && part !== "." && part !== ".."));
const manifestIdSchema = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
const previewSchema = z.object({
  workId: z.string().max(32), title: shortText, sourceUrl: z.string().max(2048), manifestId: manifestIdSchema,
  entries: z.array(z.object({ path: relativePathSchema, type: z.enum(["file", "directory"]), size: nonNegativeInteger.nullable() })).max(maxManifestEntries),
  totalFiles: nonNegativeInteger, totalBytes: nonNegativeInteger, unknownSizeFiles: nonNegativeInteger,
});

class NasDownloadError extends Error {}
class TransientInventoryError extends NasDownloadError {}

// Only messages constructed by this client may cross the inventory IPC boundary.
export function inventoryFailureMessage(error: unknown): string {
  return error instanceof NasDownloadError ? error.message : "无法检查下载服务的库存，请稍后重试。";
}

const transientNetworkCodes = new Set([
  "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH",
  "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);

/** HTTP is restricted to literal local/private IPs, avoiding hostname rebinding. */
export function normalizeNasDownloadServiceUrl(input: unknown): string {
  if (typeof input !== "string" || !input.trim() || input.length > 2048) {
    throw new NasDownloadError("请填写 NAS 下载服务地址。");
  }
  let url: URL;
  try { url = new URL(input.trim()); } catch { throw new NasDownloadError("NAS 下载服务地址无效。"); }
  if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) {
    throw new NasDownloadError("NAS 服务地址只能使用 HTTP 或 HTTPS，不能包含账号、密码、查询参数或片段。");
  }
  if (url.protocol === "http:" && !isPrivateHttpHost(url.hostname)) {
    throw new NasDownloadError("公网 NAS 服务必须使用 HTTPS；HTTP 请填写局域网、回环或 Tailscale 私网 IP。");
  }
  return url.toString().replace(/\/+$/, "");
}

function isPrivateHttpHost(hostname: string): boolean {
  if (hostname === "[::1]") return true;
  if (isIP(hostname) !== 4) return false;
  const [first, second] = hostname.split(".").map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127);
}

export class NasDownloadClient {
  private configRevision = 0;
  private readonly previews = new Map<string, { preview: NasDownloadPreview; serviceUrl: string }>();

  constructor(
    private readonly storage: NasDownloadStorage,
    private readonly encryption: KikoeruSecretEncryption,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000,
    private readonly previewTimeoutMs = 60_000,
  ) {}

  config(): NasDownloadConfig {
    const saved = this.storage.get();
    const otherServiceUrls = this.storage.otherServiceUrls?.();
    return { serviceUrl: saved?.serviceUrl ?? "", hasToken: Boolean(saved?.encryptedToken),
      ...(otherServiceUrls?.length ? { otherServiceUrls } : {}) };
  }

  configure(input: NasDownloadConfigureInput): NasDownloadConfig {
    const next = this.prepareConfiguration(input);
    this.configRevision++;
    return this.persistConfiguration(next);
  }

  /** Changing an active installation or credential through the UI verifies the new service first. */
  async configureVerified(input: NasDownloadConfigureInput): Promise<NasDownloadConfig & { status?: NasDownloadStatus }> {
    const previous = this.storage.get();
    const next = this.prepareConfiguration(input);
    if (next && !next.encryptedToken) {
      throw new NasDownloadError("请填写该下载服务的 API 密钥。");
    }
    const revision = ++this.configRevision;
    const status = next?.encryptedToken
      ? await this.request("/api/status", statusSchema, undefined, { config: next })
      : undefined;
    const current = this.storage.get();
    if (this.configRevision !== revision || previous?.serviceUrl !== current?.serviceUrl || previous?.encryptedToken !== current?.encryptedToken) {
      throw new NasDownloadError("NAS 配置已在其他操作中变更，请重新检查设置。");
    }
    return { ...this.persistConfiguration(next), ...(status ? { status } : {}) };
  }

  private prepareConfiguration(input: NasDownloadConfigureInput): SavedNasDownloadConfig | null {
    if (!input || typeof input.serviceUrl !== "string" || (input.token !== undefined && typeof input.token !== "string")) {
      throw new NasDownloadError("NAS 下载服务配置无效。");
    }
    if (!input.serviceUrl.trim()) return null;
    const serviceUrl = normalizeNasDownloadServiceUrl(input.serviceUrl);
    const saved = this.storage.get();
    // Changing endpoints never transfers an existing credential to a new server.
    let encryptedToken = saved?.serviceUrl === serviceUrl ? saved.encryptedToken
      : this.storage.getSaved?.(serviceUrl)?.encryptedToken ?? null;
    const token = input.token?.trim();
    if (token) {
      if (token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) throw new NasDownloadError("NAS API 密钥格式无效。");
      this.assertSecureStorage();
      try { encryptedToken = this.encryption.encryptString(token).toString("base64"); }
      catch { throw new NasDownloadError("无法加密 NAS API 密钥，请解锁系统安全存储后重试。"); }
    }
    return { serviceUrl, encryptedToken };
  }

  private persistConfiguration(config: SavedNasDownloadConfig | null): NasDownloadConfig {
    if (config) this.storage.save(config);
    else this.storage.clear();
    this.previews.clear();
    return this.config();
  }

  status(): Promise<NasDownloadStatus> {
    return this.request("/api/status", statusSchema);
  }

  jobs(): Promise<NasDownloadJob[]> {
    return this.request("/api/jobs", jobsSchema, undefined, { timeoutMs: Math.min(this.timeoutMs, 8000) });
  }

  async inventory(input: NasInventoryInput): Promise<NasWorkInventory> {
    const workId = requireWorkId(input?.workId);
    const config = this.storage.get() ?? undefined;
    const assertCurrent = () => {
      const current = this.storage.get();
      if (current?.serviceUrl !== config?.serviceUrl || current?.encryptedToken !== config?.encryptedToken) {
        throw new NasDownloadError("NAS 配置已变更，请重新检查库存。");
      }
    };
    const read = () => this.request("/api/inventory", inventorySchema, { workId }, { config, modernEndpoint: true });
    // This POST is read-only. Never replay job creation, pause or retry requests.
    const result = await read().catch(async (error: unknown) => {
      if (!(error instanceof TransientInventoryError)) throw error;
      await delay(350);
      assertCurrent();
      return read();
    });
    assertCurrent();
    if (normalizeNasWorkId(result.workId) !== workId || (result.job && normalizeNasWorkId(result.job.workId) !== workId)
      || (result.state === "missing" && (result.inLibrary !== false || result.indexed !== false || result.destination !== null))
      || (result.mediaStatus === "present" && (result.inLibrary !== true || result.state !== "exists"))
      || (result.mediaStatus && result.mediaStatus !== "present" && (result.inLibrary !== null || result.state === "missing"))
      || (result.state === "exists" && result.inLibrary !== true && result.indexed !== true)) {
      throw new NasDownloadError("NAS 仓检响应不一致，请升级下载服务后重试。");
    }
    return { ...result, workId };
  }

  async preview(input: NasDownloadSource): Promise<NasDownloadPreview> {
    const source = normalizeSource(input);
    const serviceUrl = this.config().serviceUrl;
    const result = await this.request("/api/preview", previewSchema, source, { modernEndpoint: true, timeoutMs: this.previewTimeoutMs });
    const paths = new Set(result.entries.map((entry) => entry.path));
    if (normalizeNasWorkId(result.workId) !== source.workId || result.sourceUrl !== source.sourceUrl
      || paths.size !== result.entries.length || result.totalFiles !== result.entries.filter((entry) => entry.type === "file").length) {
      throw new NasDownloadError("NAS 文件预览响应不一致，请刷新预览。");
    }
    if (this.config().serviceUrl !== serviceUrl) throw new NasDownloadError("NAS 服务已改变，请重新预览。");
    const preview = { ...result, workId: source.workId };
    if (this.previews.size >= 32) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(preview.manifestId, { preview, serviceUrl });
    return preview;
  }

  enqueue(input: NasDownloadEnqueueInput): Promise<NasDownloadJob> {
    const source = normalizeSource(input);
    const hasManifest = input.manifestId !== undefined;
    const hasSelection = input.selectedPaths !== undefined;
    if (hasManifest !== hasSelection) throw new NasDownloadError("文件选择必须同时包含预览编号与所选路径，请重新预览。");
    if (!hasManifest) return this.request("/api/jobs", jobSchema, source);
    const manifest = manifestIdSchema.safeParse(input.manifestId);
    if (Array.isArray(input.selectedPaths) && input.selectedPaths.length > maxManifestEntries) {
      throw new NasDownloadError("最多选择 50000 个文件或目录，请改选父目录或减少所选项。");
    }
    const selection = z.array(relativePathSchema).min(1).max(maxManifestEntries).safeParse(input.selectedPaths);
    if (!manifest.success || !selection.success || new Set(selection.data).size !== selection.data.length) {
      throw new NasDownloadError("文件选择无效，请重新选择文件或目录。");
    }
    const known = this.previews.get(manifest.data);
    if (!known || known.serviceUrl !== this.config().serviceUrl || known.preview.workId !== source.workId
      || known.preview.sourceUrl !== source.sourceUrl) throw new NasDownloadError("文件预览已失效，请重新预览后下载。");
    const paths = new Set(known.preview.entries.map((entry) => entry.path));
    if (selection.data.some((value) => !paths.has(value))) throw new NasDownloadError("所选路径不在文件预览中，请重新预览。");
    return this.request("/api/jobs", jobSchema, { ...source, manifestId: manifest.data, selectedPaths: selection.data });
  }

  retry(input: NasDownloadJobInput): Promise<NasDownloadJob> {
    return this.jobAction(input, "retry");
  }

  pause(input: NasDownloadJobInput): Promise<NasDownloadJob> {
    return this.jobAction(input, "pause");
  }

  private jobAction(input: NasDownloadJobInput, action: "retry" | "pause"): Promise<NasDownloadJob> {
    if (!input || typeof input.jobId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.jobId)) {
      throw new NasDownloadError("NAS 下载任务编号无效。");
    }
    return this.request(`/api/jobs/${encodeURIComponent(input.jobId)}/${action}`, jobSchema, {});
  }

  private assertSecureStorage(): void {
    if (!this.encryption.isEncryptionAvailable() || this.encryption.getSelectedStorageBackend?.() === "basic_text") {
      throw new NasDownloadError("系统安全存储暂不可用，请解锁钥匙串后重试。");
    }
  }

  private async request<T>(
    path: string, schema: z.ZodType<T>, body?: unknown,
    { config, timeoutMs = this.timeoutMs, modernEndpoint = false }: { config?: SavedNasDownloadConfig; timeoutMs?: number; modernEndpoint?: boolean } = {},
  ): Promise<T> {
    const saved = config ?? this.storage.get();
    if (!saved?.serviceUrl) throw new NasDownloadError("请先配置 NAS 下载服务。");
    const serviceUrl = normalizeNasDownloadServiceUrl(saved.serviceUrl);
    if (!saved.encryptedToken) throw new NasDownloadError("请先填写 NAS 下载服务的 API 密钥。");
    this.assertSecureStorage();
    let token: string;
    try { token = this.encryption.decryptString(Buffer.from(saved.encryptedToken, "base64")); }
    catch { throw new NasDownloadError("无法读取保存的 NAS API 密钥，请重新填写。"); }
    if (!token || token.length > 4096 || !/^[\x21-\x7e]+$/.test(token)) {
      throw new NasDownloadError("保存的 NAS API 密钥无效，请重新填写。");
    }
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const json = body === undefined ? undefined : JSON.stringify(body);
      if (json && Buffer.byteLength(json) > maxRequestBytes) {
        throw new NasDownloadError("下载请求超过 1 MiB，请改选父目录或减少所选项。");
      }
      const response = await this.fetchImpl(`${serviceUrl}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: json,
        redirect: "error",
        signal,
      });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new NasDownloadError("NAS 下载服务返回了重定向，请填写最终服务地址。");
      }
      if (!response.ok) {
        if (response.status === 400 && (path === "/api/preview" || path === "/api/jobs")) {
          const detail = await readBoundedJson(response).catch(() => null);
          if (detail && typeof detail === "object" && "code" in detail && detail.code === "manifest_limit") {
            throw new NasDownloadError(manifestLimitMessage);
          }
        } else {
          await response.body?.cancel();
        }
        if ([401, 403].includes(response.status)) throw new NasDownloadError("NAS API 密钥无效或权限不足，请检查配置。");
        if (modernEndpoint && [404, 405, 501].includes(response.status)) throw new NasDownloadError("NAS 下载服务版本不支持仓检或文件预览，请升级下载服务；不会退回整部下载。");
        if (response.status === 409) throw new NasDownloadError("已有任务或下载范围发生冲突，请刷新任务并确认已有范围后重试。");
        if (path === "/api/inventory" && [408, 502, 503, 504].includes(response.status) && !response.headers.has("Retry-After")) {
          throw new TransientInventoryError(`NAS 库存检查暂时不可用（HTTP ${response.status}），请稍后重试。`);
        }
        throw new NasDownloadError(`NAS 下载服务请求失败（HTTP ${response.status}）。`);
      }
      const payload = await readBoundedJson(response);
      if (path === "/api/preview" && payload && typeof payload === "object" && "entries" in payload
        && Array.isArray(payload.entries) && payload.entries.length > maxManifestEntries) {
        throw new NasDownloadError(manifestLimitMessage);
      }
      const result = schema.safeParse(payload);
      if (!result.success) throw new NasDownloadError("NAS 下载服务响应格式不兼容，请检查服务版本。");
      // Only schema-defined fields cross IPC; redact sensitive diagnostics defensively.
      return sanitizeDiagnostics(result.data, token);
    } catch (error) {
      if (error instanceof NasDownloadError) throw error;
      if (path === "/api/jobs" && body === undefined) {
        const cause = error instanceof Error ? error.cause ?? error : error;
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
        if (code === "ECONNREFUSED") throw new NasDownloadError("NAS 拒绝连接，请检查下载服务和端口。");
        if (isPrivateHttpHost(new URL(serviceUrl).hostname)) {
          throw new NasDownloadError("无法访问 NAS 私网地址，请连接对应的局域网或 VPN，或切换下载服务。");
        }
        if (signal.aborted) throw new NasDownloadError("读取任务超时，请检查下载服务和网络。");
      }
      if (path === "/api/inventory") {
        if (signal.aborted) throw new TransientInventoryError("NAS 库存检查超时，请稍后重试。");
        const cause = error instanceof Error ? error.cause ?? error : error;
        const code = cause && typeof cause === "object" && "code" in cause ? cause.code : null;
        if (code === "ECONNREFUSED") {
          throw new TransientInventoryError("NAS 拒绝连接，请确认下载服务正在运行并检查端口。");
        }
        if (process.platform === "darwin" && isPrivateHttpHost(new URL(serviceUrl).hostname)
          && (code === "EHOSTUNREACH" || code === "EACCES" || code === "EPERM")) {
          const message = "无法访问 NAS，请检查局域网连接和系统设置中 Kuma Player 的“本地网络”权限。";
          throw code === "EHOSTUNREACH" ? new TransientInventoryError(message) : new NasDownloadError(message);
        }
        if (typeof code === "string" && transientNetworkCodes.has(code)) {
          throw new TransientInventoryError("连接 NAS 下载服务失败，请检查网络和服务状态后重试。");
        }
      }
      if (signal.aborted) throw new NasDownloadError("NAS 下载服务请求超时，请检查连接；提交任务后可刷新列表确认结果。");
      throw new NasDownloadError("无法连接 NAS 下载服务，请检查地址、证书和网络。");
    }
  }
}

function requireWorkId(input: unknown): string {
  const workId = normalizeNasWorkId(input);
  if (!workId) throw new NasDownloadError("请输入有效的 RJ 作品编号。");
  return workId;
}

function normalizeSource(input: NasDownloadSource): NasDownloadSource {
  const workId = requireWorkId(input?.workId);
  if (typeof input?.sourceUrl !== "string") throw new NasDownloadError("ASMR.ONE 下载来源无效。");
  let sourceUrl: string;
  try { sourceUrl = normalizeAsmrServerUrl(input.sourceUrl); }
  catch { throw new NasDownloadError("ASMR.ONE 下载来源无效。"); }
  if (!isAsmrServerUrl(sourceUrl)) throw new NasDownloadError("下载来源必须是已知的 ASMR.ONE API 地址。");
  return { workId, sourceUrl };
}

async function readBoundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new NasDownloadError("NAS 下载服务返回了空响应。");
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxResponseBytes) throw new NasDownloadError("NAS 下载服务响应过大，超过 8 MiB 限制。");
      chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new NasDownloadError("NAS 下载服务未返回有效 JSON，请检查服务地址。"); }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function sanitizeDiagnostics<T>(value: T, token: string): T {
  if (Array.isArray(value)) return value.map((item) => sanitizeDiagnostics(item, token)) as T;
  if (!value || typeof value !== "object") return value;
  const result = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, sanitizeDiagnostics(child, token)])) as Record<string, unknown>;
  for (const key of ["error", "message"]) {
    if (typeof result[key] !== "string") continue;
    result[key] = (result[key] as string).replaceAll(token, "[已隐藏]")
      .replace(/Bearer\s+[^\s"'<>]+/gi, "Bearer [已隐藏]")
      .replace(/(?:https?|socks5h?):\/\/[^\s"'<>]+/gi, (raw) => {
        try { const url = new URL(raw); url.username = ""; url.password = ""; url.search = ""; url.hash = ""; return url.toString(); }
        catch { return "[地址已隐藏]"; }
      });
  }
  return result as T;
}
