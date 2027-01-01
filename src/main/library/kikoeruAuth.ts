import type { KikoeruCredentials, PreparedKikoeruConnection } from "../ipc/kikoeruHandlers.js";
import { KikoeruIpcError, normalizeKikoeruServerUrl } from "../ipc/kikoeruHandlers.js";
import { ASMR_API_TIMEOUT_MS, fetchKikoeruWorksPage, KikoeruClientError } from "./kikoeruClient.js";
import { allowsKikoeruTransport, isAsmrServerUrl } from "../../shared/kikoeruProvider.js";

export interface SavedKikoeruSession {
  serverUrl: string;
  username: string;
  encryptedToken: string;
  encryptedPassword?: string | null;
}

export interface KikoeruSessionStorage {
  list(): SavedKikoeruSession[];
  save(session: SavedKikoeruSession): void;
}

export interface KikoeruSecretEncryption {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
  getSelectedStorageBackend?(): string;
}

/** A login is prepared before any library change, and persisted in its transaction. */
export class KikoeruAuth {
  private readonly renewals = new Map<string, { session: SavedKikoeruSession; promise: Promise<SavedKikoeruSession> }>();

  constructor(
    private readonly storage: KikoeruSessionStorage,
    private readonly encryption: KikoeruSecretEncryption,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  tokenForRequest(url: string): string | undefined {
    return this.decrypt(this.sessionForRequest(url)?.encryptedToken);
  }

  /** Native media requests bypass fetch; renew an expired JWT before injecting its header. */
  async ensureFreshSessionForRequest(url: string): Promise<void> {
    const saved = this.sessionForRequest(url);
    if (!saved || !this.decrypt(saved.encryptedPassword)) return;
    const token = this.decrypt(saved.encryptedToken);
    if (token && !isExpiredJwt(token)) return;
    const renewed = await this.renewSession(saved);
    this.commitIfUnchanged(saved, renewed);
  }

  accounts(): Array<{ serverUrl: string; username: string; hasSavedPassword: boolean }> {
    return this.storage.list().map((session) => ({
      serverUrl: session.serverUrl,
      username: session.username,
      hasSavedPassword: Boolean(this.decrypt(session.encryptedPassword)),
    }));
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const saved = this.sessionForRequest(url);
    const authorizedFetch = createAuthorizedKikoeruFetch((requestUrl) => this.tokenForRequest(requestUrl), this.fetchImpl);
    const response = await authorizedFetch(input, init);
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    // Only replay reads, and never renew a different origin or a standalone CDN request.
    if (![401, 403].includes(response.status) || !["GET", "HEAD"].includes(method)
      || !saved || !this.decrypt(saved.encryptedPassword)) return response;
    await response.body?.cancel();
    const renewed = await this.renewSession(saved);
    this.commitIfUnchanged(saved, renewed);
    return authorizedFetch(input, init);
  };

  async prepareConnection(serverUrl: string, credentials?: KikoeruCredentials, asmrAccountSourceUrl?: string): Promise<PreparedKikoeruConnection> {
    const normalizedUrl = normalizeKikoeruServerUrl(serverUrl);
    const sessions = this.storage.list();
    const mirrorAccount = isAsmrServerUrl(normalizedUrl) && asmrAccountSourceUrl && isAsmrServerUrl(asmrAccountSourceUrl)
      ? sessions.find((candidate) => candidate.serverUrl === asmrAccountSourceUrl) : undefined;
    const saved = mirrorAccount ?? sessions.find((candidate) => candidate.serverUrl === normalizedUrl);
    const changingMirror = saved && saved.serverUrl !== normalizedUrl;
    let session: SavedKikoeruSession | undefined;
    let token = this.decrypt(saved?.encryptedToken);
    if (credentials) {
      if (!this.hasSecureEncryption()) {
        throw new KikoeruIpcError("incompatible", "系统安全存储暂不可用，无法保存 Kikoeru 登录。请解锁系统钥匙串后重试。");
      }
      token = await loginKikoeru(normalizedUrl, credentials, this.fetchImpl);
      session = {
        serverUrl: normalizedUrl,
        username: credentials.username,
        encryptedToken: this.encryption.encryptString(token).toString("base64"),
        encryptedPassword: this.encryption.encryptString(credentials.password).toString("base64"),
      };
    } else if (changingMirror) {
      // ASMR's official mirrors share account identity. Borrow credentials only
      // for the explicitly selected API, then verify identity before saving it.
      const authenticated = token && await this.verifyMirrorAccount(normalizedUrl, token, saved.username);
      if (!authenticated) {
        const password = this.decrypt(saved.encryptedPassword);
        if (!password) throw new KikoeruIpcError("auth_required", "此 ASMR.ONE 节点需要重新登录，请填写已保存账号的密码。");
        token = await loginKikoeru(normalizedUrl, { username: saved.username, password }, this.fetchImpl);
        if (!await this.verifyMirrorAccount(normalizedUrl, token, saved.username)) {
          throw new KikoeruIpcError("auth_required", "ASMR.ONE 节点未能确认当前账号，请重新登录。");
        }
      }
      session = { ...saved, serverUrl: normalizedUrl, encryptedToken: this.encryption.encryptString(token!).toString("base64") };
    }
    // /api/health is public. A readable works page is the actual access check.
    try {
      await this.verifyWorks(normalizedUrl, token);
    } catch (error) {
      if (credentials || changingMirror || !saved || !this.decrypt(saved.encryptedPassword)
        || !(error instanceof KikoeruClientError) || ![401, 403].includes(error.status ?? 0)) throw error;
      session = await this.renewSession(saved);
    }
    return { commit: () => {
      if (session) {
        if (credentials || changingMirror) this.storage.save(session);
        else if (saved) this.commitIfUnchanged(saved, session);
      }
    } };
  }

  private async verifyMirrorAccount(serverUrl: string, token: string, username: string): Promise<boolean> {
    const response = await this.fetchImpl(`${serverUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "error", signal: AbortSignal.timeout(ASMR_API_TIMEOUT_MS),
    });
    if ([401, 403].includes(response.status)) { await response.body?.cancel(); return false; }
    if (!response.ok) {
      await response.body?.cancel();
      throw new KikoeruIpcError("offline", "ASMR.ONE 节点暂时无法验证账号。");
    }
    const data = await response.json() as { user?: { loggedIn?: unknown; name?: unknown } } | null;
    return data?.user?.loggedIn === true && data.user.name === username;
  }

  private async verifyWorks(serverUrl: string, token?: string): Promise<void> {
    const authorizedFetch = createAuthorizedKikoeruFetch(
      (url) => isKikoeruApiUrl(serverUrl, url) ? token : undefined,
      this.fetchImpl,
    );
    await fetchKikoeruWorksPage(serverUrl, { page: 1, pageSize: 1 }, { fetchImpl: authorizedFetch });
  }

  private async renewSession(saved: SavedKikoeruSession): Promise<SavedKikoeruSession> {
    const current = this.storage.list().find((candidate) => candidate.serverUrl === saved.serverUrl);
    // Another request may have renewed this session while the failed request was in flight.
    if (current && !sameSession(current, saved)) return current;
    const pending = this.renewals.get(saved.serverUrl);
    if (pending && sameSession(pending.session, saved)) return pending.promise;
    const renewal = (async () => {
      const password = this.decrypt(saved.encryptedPassword);
      if (!password) throw new KikoeruIpcError("auth_required", "保存的登录信息暂不可用，请在服务器设置中重新登录。");
      const token = await loginKikoeru(saved.serverUrl, { username: saved.username, password }, this.fetchImpl);
      await this.verifyWorks(saved.serverUrl, token);
      return { ...saved, encryptedToken: this.encryption.encryptString(token).toString("base64") };
    })();
    this.renewals.set(saved.serverUrl, { session: saved, promise: renewal });
    try {
      return await renewal;
    } finally {
      if (this.renewals.get(saved.serverUrl)?.promise === renewal) this.renewals.delete(saved.serverUrl);
    }
  }

  private commitIfUnchanged(previous: SavedKikoeruSession, renewed: SavedKikoeruSession): void {
    const current = this.storage.list().find((candidate) => candidate.serverUrl === previous.serverUrl);
    // An automatic renewal must never overwrite a newer manual account change.
    if (current && sameSession(current, previous)) this.storage.save(renewed);
  }

  private sessionForRequest(url: string): SavedKikoeruSession | undefined {
    return this.storage.list().find((candidate) => isKikoeruApiUrl(candidate.serverUrl, url));
  }

  private decrypt(value: string | null | undefined): string | undefined {
    if (!value || !this.hasSecureEncryption()) return undefined;
    try {
      return this.encryption.decryptString(Buffer.from(value, "base64"));
    } catch {
      // A session copied from another machine cannot be decrypted; ask to log in again.
      return undefined;
    }
  }

  private hasSecureEncryption(): boolean {
    return this.encryption.isEncryptionAvailable()
      && this.encryption.getSelectedStorageBackend?.() !== "basic_text";
  }
}

function sameSession(left: SavedKikoeruSession, right: SavedKikoeruSession): boolean {
  return left.username === right.username && left.encryptedToken === right.encryptedToken
    && left.encryptedPassword === right.encryptedPassword;
}

function isExpiredJwt(token: string): boolean {
  const segments = token.split(".");
  if (segments.length !== 3) return false;
  try {
    // This is an expiry hint only; the server still verifies the signature and access rights.
    const payload: unknown = JSON.parse(Buffer.from(segments[1], "base64url").toString("utf8"));
    const exp = payload && typeof payload === "object" && "exp" in payload ? payload.exp : undefined;
    return typeof exp === "number" && Number.isFinite(exp) && exp <= Date.now() / 1_000;
  } catch {
    return false;
  }
}

export async function loginKikoeru(
  serverUrl: string,
  credentials: KikoeruCredentials,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const baseUrl = normalizeKikoeruServerUrl(serverUrl);
  // The deployed Kikoeru frontend uses POST /api/auth/me with name/password.
  const response = await fetchImpl(`${baseUrl}/api/auth/me`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ name: credentials.username, password: credentials.password }),
    redirect: "error",
    signal: AbortSignal.timeout(isAsmrServerUrl(baseUrl) ? ASMR_API_TIMEOUT_MS : 10_000),
  });
  if (response.status === 401 || response.status === 403 || response.status === 422) {
    throw new KikoeruIpcError("auth_required", "Kikoeru 用户名或密码错误，请重新输入。");
  }
  if (!response.ok) {
    throw new KikoeruIpcError(response.status >= 500 ? "offline" : "incompatible", `Kikoeru 登录失败：HTTP ${response.status}。`);
  }
  const data: unknown = await response.json();
  const token = data && typeof data === "object" && "token" in data ? data.token : null;
  if (typeof token !== "string" || !token || token.length > 32_768 || !/^[A-Za-z0-9._~-]+$/.test(token)) {
    throw new KikoeruIpcError("incompatible", "Kikoeru 登录响应中缺少有效的访问令牌。");
  }
  return token;
}

export function isKikoeruApiUrl(serverUrl: string, requestUrl: string): boolean {
  try {
    const server = new URL(serverUrl);
    const request = new URL(requestUrl);
    const prefix = `${server.pathname.replace(/\/$/, "")}/api/`;
    return allowsKikoeruTransport(request) && !request.username && !request.password && request.origin === server.origin
      && request.pathname.startsWith(prefix);
  } catch {
    return false;
  }
}

/** Keep credentials in headers; persistent media paths never contain a token. */
export function createAuthorizedKikoeruFetch(
  tokenForRequest: (url: string) => string | undefined,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    let url = input instanceof Request ? input.url : String(input);
    const originalOrigin = new URL(url).origin;
    const originalHeaders = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => originalHeaders.set(key, value));
    const authenticated = Boolean(tokenForRequest(url));
    if (!authenticated) return fetchImpl(input, init);
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const token = tokenForRequest(url);
      if (!token || new URL(url).origin !== originalOrigin) {
        throw new KikoeruIpcError("incompatible", "Kikoeru 请求重定向到了未授权地址。");
      }
      const headers = new Headers(originalHeaders);
      headers.set("Authorization", `Bearer ${token}`);
      // Preserve Request method/body/signal; cloning also leaves read requests reusable after renewal.
      const request = input instanceof Request ? new Request(url, input.clone()) : url;
      const response = await fetchImpl(request, { ...init, headers, redirect: "manual" });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      if (init?.redirect === "error" || (input instanceof Request && !init?.redirect && input.redirect === "error")) {
        await response.body?.cancel();
        throw new KikoeruIpcError("incompatible", "此资源不允许重定向。");
      }
      const location = response.headers.get("location");
      if (!location) return response;
      await response.body?.cancel();
      url = new URL(location, url).toString();
    }
    throw new KikoeruIpcError("incompatible", "Kikoeru 请求重定向次数过多。");
  };
}
