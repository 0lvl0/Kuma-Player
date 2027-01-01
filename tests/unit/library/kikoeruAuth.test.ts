// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  KikoeruAuth, createAuthorizedKikoeruFetch, isKikoeruApiUrl, loginKikoeru,
  type KikoeruSessionStorage, type SavedKikoeruSession,
} from "../../../src/main/library/kikoeruAuth";
import { fetchKikoeruTracks, fetchKikoeruWork, fetchKikoeruWorksPage, probeKikoeru } from "../../../src/main/library/kikoeruClient";
import { KikoeruRequestHeaders } from "../../../src/main/security/kikoeruRequestHeaders";

const serverUrl = "https://kikoeru.example.test";
const credentials = { username: "listener", password: "test-password" };
const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
  decryptString: (value: Buffer) => value.toString().replace(/^encrypted:/, ""),
};

function memoryStorage() {
  const rows = new Map<string, SavedKikoeruSession>();
  const storage: KikoeruSessionStorage = {
    list: () => [...rows.values()],
    save: (row) => { rows.set(row.serverUrl, row); },
  };
  return { rows, storage };
}

const worksPage = { works: [], pagination: { currentPage: 1, pageSize: 1, totalCount: 0 } };
function json(value: unknown, status = 200) {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

function savedLogin(url = serverUrl): SavedKikoeruSession {
  return {
    serverUrl: url,
    username: credentials.username,
    encryptedToken: encryption.encryptString("expired.token").toString("base64"),
    encryptedPassword: encryption.encryptString(credentials.password).toString("base64"),
  };
}

function requestToken(input: RequestInfo | URL, init?: RequestInit): string | null {
  return new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("Authorization");
}

function jwt(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

describe("Kikoeru authentication", () => {
  it("refuses cleartext login and saved authorizations for public servers", async () => {
    const base = "http://library.example.test:8888";
    const { storage } = memoryStorage();
    storage.save(savedLogin(base));
    const server = vi.fn<typeof fetch>().mockResolvedValue(json({ token: "test" }));
    const auth = new KikoeruAuth(storage, encryption, server);
    await expect(loginKikoeru(base, credentials, server)).rejects.toThrow("HTTPS");
    expect(auth.tokenForRequest(`${base}/api/works`)).toBeUndefined();
    expect(server).not.toHaveBeenCalled();
  });

  it.each([
    { address: "192.168.2.24:8080", base: "http://192.168.2.24:8080", signIn: false },
    { address: "https://library.example.test/audio/kikoeru/works/", base: "https://library.example.test/audio/kikoeru", signIn: true },
  ])("loads a stock directory, cover and track tree through $address", async ({ address, base, signIn }) => {
    const { storage } = memoryStorage();
    const work = { id: 123456, title: "Rain", circle: { id: 1, name: "Studio" }, nsfw: false };
    const responsePage = { works: [work], pagination: { currentPage: 1, pageSize: 12, totalCount: 13 } };
    const server = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const route = url.href.split("?")[0];
      expect(url.origin).toBe(new URL(base).origin);
      expect(url.searchParams.has("token")).toBe(false);
      if (route === `${base}/api/health`) return new Response("OK");
      if (route === `${base}/api/auth/me`) {
        expect(init?.method).toBe("POST");
        expect(JSON.parse(String(init?.body))).toEqual({ name: credentials.username, password: credentials.password });
        return json({ token: "fixture.session" });
      }
      if (signIn && requestToken(input, init) !== "Bearer fixture.session") return json({}, 401);
      if (!signIn) expect(requestToken(input, init)).toBeNull();
      if (route === `${base}/api/version`) return json({ current: "0.6.2" });
      if (route === `${base}/api/works` || route === `${base}/api/search/Rain`) return json(responsePage);
      if (route === `${base}/api/work/123456`) return json(work);
      if (route === `${base}/api/tracks/123456`) return json([
        { type: "folder", title: "Booklet", children: [
          { type: "image", title: "page.jpg", hash: "123456/0", mediaStreamUrl: "/api/media/stream/123456/0" },
        ] },
        { type: "audio", title: "sound.wav", hash: "123456/1", mediaStreamUrl: "api/media/stream/123456/1" },
      ]);
      if ([`${base}/api/media/stream/123456/0`, `${base}/api/cover/123456`].includes(route)) {
        return new Response(Uint8Array.of(0xff, 0xd8, 0xff, 0xd9), { headers: { "Content-Type": "image/jpeg" } });
      }
      if (route === `${base}/api/media/stream/123456/1`) return new Response("RIFF", { status: 206 });
      return json({}, 404);
    });
    const auth = new KikoeruAuth(storage, encryption, server);
    const options = { fetchImpl: auth.fetch };
    expect((await probeKikoeru(address, options)).online).toBe(true);
    if (signIn) await expect(auth.prepareConnection(address)).rejects.toThrow("401");
    (await auth.prepareConnection(address, signIn ? credentials : undefined)).commit();
    const page = await fetchKikoeruWorksPage(address, { page: 1, pageSize: 50, query: "Rain" }, options);
    expect(page).toMatchObject({ pageSize: 12, totalPages: 2, items: [{ title: "Rain" }] });
    const detail = await fetchKikoeruWork(address, 123456, options);
    const tracks = await fetchKikoeruTracks(address, 123456, "test", options);
    expect(tracks).toMatchObject({ audioCount: 1, imageCount: 1, mediaFiles: [
      { relativePath: "Booklet/page.jpg", url: `${base}/api/media/stream/123456/0` },
      { relativePath: "sound.wav", url: `${base}/api/media/stream/123456/1` },
    ] });
    for (const url of [detail.coverPath!, tracks.mediaFiles[0].url]) {
      expect(Array.from(new Uint8Array(await (await auth.fetch(url)).arrayBuffer()))).toEqual([255, 216, 255, 217]);
    }
    expect((await auth.fetch(tracks.mediaFiles[1].url, { headers: { Range: "bytes=0-3" } })).status).toBe(206);
    if (signIn) {
      expect(auth.tokenForRequest(`${new URL(base).origin}/api/works`)).toBeUndefined();
      expect(auth.tokenForRequest("https://other.example.test/audio/kikoeru/api/works")).toBeUndefined();
    }
  });

  it("keeps ASMR API credentials away from CDN and other API mirrors", async () => {
    const api = "https://api.asmr-200.com";
    const cdn = "https://raw.kiko-play-niptan.one/track.srt";
    const mirror = "https://api.asmr-300.com/api/media/stream/hash";
    const { storage } = memoryStorage();
    storage.save({ serverUrl: api, username: "listener", encryptedToken: encryption.encryptString("session.token").toString("base64") });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response("subtitle"));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    await auth.fetch(`${api}/api/works`);
    await auth.fetch(cdn);
    await auth.fetch(mirror);
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer session.token");
    for (const call of fetchImpl.mock.calls.slice(1)) {
      expect(new Headers(call[1]?.headers).has("Authorization")).toBe(false);
    }
    const headers = new KikoeruRequestHeaders((url) => auth.tokenForRequest(url));
    const initial = headers.authorize(1, `${api}/api/media/stream/hash`, true, {});
    headers.redirect(1, `${api}/api/media/stream/hash`, cdn);
    expect(headers.authorize(1, cdn, true, initial)).toEqual({});
    expect(headers.authorize(2, mirror, true, {})).toEqual({});
  });

  it.each([[serverUrl, 10_000], ["https://api.asmr-200.com", 25_000]] as const)("uses the deployed login protocol and request budget for %s", async (baseUrl, deadlineMs) => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({ token: "signed.session.token" }));
      await expect(loginKikoeru(`${baseUrl}/works`, credentials, fetchImpl)).resolves.toBe("signed.session.token");
      const [url, options] = fetchImpl.mock.calls[0];
      expect(url).toBe(`${baseUrl}/api/auth/me`);
      expect(options).toMatchObject({ method: "POST", redirect: "error" });
      expect(JSON.parse(String(options?.body))).toEqual({ name: "listener", password: "test-password" });
      expect(String(url)).not.toContain(credentials.password);
      expect(timeout).toHaveBeenCalledWith(deadlineMs);
    } finally {
      timeout.mockRestore();
    }
  });

  it("prepares credentials without changing storage, then restores the encrypted session after restart", async () => {
    const { rows, storage } = memoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ token: "new.session.token" }))
      .mockResolvedValueOnce(json(worksPage));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const prepared = await auth.prepareConnection(`${serverUrl}/works`, credentials);
    expect(rows.size).toBe(0);
    expect(new Headers(fetchImpl.mock.calls[1][1]?.headers).get("Authorization")).toBe("Bearer new.session.token");
    prepared.commit();
    expect(JSON.stringify(storage.list())).not.toContain(credentials.password);
    expect(JSON.stringify(storage.list())).not.toContain("new.session.token");
    const restarted = new KikoeruAuth(storage, encryption, fetchImpl);
    expect(restarted.accounts()).toEqual([{ serverUrl, username: "listener", hasSavedPassword: true }]);
    expect(Object.keys(restarted.accounts()[0])).toEqual(["serverUrl", "username", "hasSavedPassword"]);
    expect(restarted.tokenForRequest(`${serverUrl}/api/media/stream/hash`)).toBe("new.session.token");
    expect(restarted.tokenForRequest("https://different.example.test/api/media/stream/hash")).toBeUndefined();
    expect(restarted.tokenForRequest(`${serverUrl}/other/path`)).toBeUndefined();
  });

  it.each([401, 403])("automatically logs in after restart on HTTP %s and keeps the new token", async (status) => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/me")) return json({ token: "renewed.token" });
      return requestToken(input, init) === "Bearer renewed.token" ? json(worksPage) : json({}, status);
    });
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    expect((await auth.fetch(`${serverUrl}/api/works`)).ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ name: "listener", password: credentials.password });
    expect(new KikoeruAuth(storage, encryption).tokenForRequest(`${serverUrl}/api/works`)).toBe("renewed.token");
    expect(JSON.stringify(storage.list())).not.toContain(credentials.password);
  });

  it.each(["expired JWT", "missing token"])("renews a %s before a native media request", async (scenario) => {
    const { storage } = memoryStorage();
    const token = scenario === "expired JWT" ? jwt({ exp: 1 }) : "";
    storage.save({ ...savedLogin(), encryptedToken: encryption.encryptString(token).toString("base64") });
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ token: "renewed.token" }))
      .mockResolvedValueOnce(json(worksPage));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const mediaUrl = `${serverUrl}/api/media/stream/hash`;
    await expect(auth.ensureFreshSessionForRequest(mediaUrl)).resolves.toBeUndefined();
    expect(auth.tokenForRequest(mediaUrl)).toBe("renewed.token");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    jwt({ exp: 4_102_444_800 }), jwt({ name: "listener" }), jwt({ exp: "1" }), "opaque-token", "bad.invalid.token",
  ])("does not preflight a nonexpired or opaque media token (%s)", async (token) => {
    const { storage } = memoryStorage();
    storage.save({ ...savedLogin(), encryptedToken: encryption.encryptString(token).toString("base64") });
    const fetchImpl = vi.fn<typeof fetch>();
    await new KikoeruAuth(storage, encryption, fetchImpl).ensureFreshSessionForRequest(`${serverUrl}/api/media/stream/hash`);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("never renews native requests for other API mirrors, CDN, non-API paths or missing passwords", async () => {
    const { storage } = memoryStorage();
    const expiredToken = encryption.encryptString(jwt({ exp: 1 })).toString("base64");
    storage.save({ ...savedLogin("https://api.asmr-200.com"), encryptedToken: expiredToken });
    storage.save({ serverUrl, username: "legacy-user", encryptedToken: expiredToken });
    const fetchImpl = vi.fn<typeof fetch>();
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    await Promise.all([
      "https://api.asmr-300.com/api/media/stream/hash",
      "https://raw.kiko-play-niptan.one/audio.wav",
      "https://api.asmr-200.com/public/cover.jpg",
      `${serverUrl}/api/media/stream/hash`,
    ].map((url) => auth.ensureFreshSessionForRequest(url)));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("shares native media renewal with API recovery and other media requests", async () => {
    const { storage } = memoryStorage();
    const token = jwt({ exp: 1 });
    storage.save({ ...savedLogin(), encryptedToken: encryption.encryptString(token).toString("base64") });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/me")) return json({ token: "renewed.token" });
      return requestToken(input, init) === "Bearer renewed.token" ? json(worksPage) : json({}, 401);
    });
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const [response] = await Promise.all([
      auth.fetch(`${serverUrl}/api/works`),
      auth.ensureFreshSessionForRequest(`${serverUrl}/api/media/stream/one`),
      auth.ensureFreshSessionForRequest(`${serverUrl}/api/media/stream/two`),
    ]);
    expect(response.ok).toBe(true);
    expect(fetchImpl.mock.calls.filter(([input]) => String(input).endsWith("/api/auth/me"))).toHaveLength(1);
  });

  it("prepares automatic login when switching back without persisting before commit", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(json({ token: "renewed.token" }))
      .mockResolvedValueOnce(json(worksPage));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const prepared = await auth.prepareConnection(serverUrl);
    expect(storage.list()).toEqual(before);
    prepared.commit();
    expect(auth.tokenForRequest(`${serverUrl}/api/works`)).toBe("renewed.token");
  });

  it("coalesces concurrent expired requests into one login", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/me")) return json({ token: "renewed.token" });
      return requestToken(input, init) === "Bearer renewed.token" ? json(worksPage) : json({}, 401);
    });
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const responses = await Promise.all(Array.from({ length: 5 }, () => auth.fetch(`${serverUrl}/api/works`)));
    expect(responses.every((response) => response.ok)).toBe(true);
    expect(fetchImpl.mock.calls.filter(([input]) => String(input).endsWith("/api/auth/me"))).toHaveLength(1);
  });

  it("reuses a concurrent renewal when an older request fails late", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    let finishLate!: (response: Response) => void;
    const late = new Promise<Response>((resolve) => { finishLate = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/me")) return json({ token: "renewed.token" });
      if (requestToken(input, init) === "Bearer renewed.token") return json(worksPage);
      return String(input).endsWith("/late") ? late : json({}, 401);
    });
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const lateRequest = auth.fetch(`${serverUrl}/api/late`);
    await auth.fetch(`${serverUrl}/api/works`);
    finishLate(json({}, 401));
    expect((await lateRequest).ok).toBe(true);
    expect(fetchImpl.mock.calls.filter(([input]) => String(input).endsWith("/api/auth/me"))).toHaveLength(1);
  });

  it.each(["login", "access"])("preserves saved credentials when automatic %s fails", async (failure) => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({}, 401))
      .mockResolvedValueOnce(failure === "login" ? json({}, 401) : json({ token: "denied.token" }))
      .mockResolvedValueOnce(json({}, 403));
    await expect(new KikoeruAuth(storage, encryption, fetchImpl).fetch(`${serverUrl}/api/works`)).rejects.toThrow();
    expect(storage.list()).toEqual(before);
    expect(fetchImpl.mock.calls.filter(([input]) => String(input).endsWith("/api/auth/me"))).toHaveLength(1);
  });

  it("does not loop when a request is still forbidden after a valid renewal", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      if (String(input).endsWith("/api/auth/me")) return json({ token: "renewed.token" });
      return String(input).includes("/api/works?") ? json(worksPage) : json({}, 403);
    });
    const response = await new KikoeruAuth(storage, encryption, fetchImpl).fetch(`${serverUrl}/api/restricted`);
    expect(response.status).toBe(403);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it("keeps legacy sessions usable without inventing a saved password", async () => {
    const { storage } = memoryStorage();
    const { encryptedPassword: _, ...legacy } = savedLogin();
    storage.save(legacy);
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({}, 401));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    expect((await auth.fetch(`${serverUrl}/api/works`)).status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(auth.accounts()).toEqual([{ serverUrl, username: "listener", hasSavedPassword: false }]);
  });

  it("never sends saved credentials or renews on another API origin or CDN", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin("https://api.asmr-200.com"));
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json({}, 401));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    await auth.fetch("https://api.asmr-300.com/api/works");
    await auth.fetch("https://raw.kiko-play-niptan.one/audio.wav");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls.every(([input, init]) => !requestToken(input, init) && !init?.body)).toBe(true);
  });

  it("keeps Request method, body and signal and does not replay writes", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const controller = new AbortController();
    const request = new Request(`${serverUrl}/api/playlists`, { method: "POST", body: "test-body", signal: controller.signal });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({}, 401));
    expect((await new KikoeruAuth(storage, encryption, fetchImpl).fetch(request)).status).toBe(401);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const sent = fetchImpl.mock.calls[0][0] as Request;
    expect(sent.method).toBe("POST");
    expect(await sent.text()).toBe("test-body");
    controller.abort();
    expect(sent.signal.aborted).toBe(true);
  });

  it("does not overwrite a newer account change during automatic login", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    const newer = { ...savedLogin(), username: "new-listener", encryptedToken: encryption.encryptString("manual.token").toString("base64") };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/me")) {
        storage.save(newer);
        return json({ token: "renewed.token" });
      }
      return requestToken(input, init) === "Bearer expired.token" ? json({}, 401) : json(worksPage);
    });
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    expect((await auth.fetch(`${serverUrl}/api/works`)).ok).toBe(true);
    expect(storage.list()).toEqual([newer]);
    expect(requestToken(...fetchImpl.mock.calls.at(-1)!)).toBe("Bearer manual.token");
  });

  it("does not share an in-flight login with a different account on the same server", async () => {
    const { storage } = memoryStorage();
    storage.save(savedLogin());
    let releaseOldLogin!: (response: Response) => void;
    let oldLoginStarted!: () => void;
    const started = new Promise<void>((resolve) => { oldLoginStarted = resolve; });
    const oldLogin = new Promise<Response>((resolve) => { releaseOldLogin = resolve; });
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (String(input).endsWith("/api/auth/me")) {
        if (JSON.parse(String(init?.body)).name === "listener") {
          oldLoginStarted();
          return oldLogin;
        }
        return json({ token: "new-account.renewed" });
      }
      return requestToken(input, init)?.includes("expired") ? json({}, 401) : json(worksPage);
    });
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const oldRequest = auth.fetch(`${serverUrl}/api/works`);
    await started;
    storage.save({ ...savedLogin(), username: "new-listener", encryptedToken: encryption.encryptString("new-account.expired").toString("base64") });
    expect((await auth.fetch(`${serverUrl}/api/works`)).ok).toBe(true);
    releaseOldLogin(json({ token: "old-account.renewed" }));
    expect((await oldRequest).ok).toBe(true);
    expect(storage.list()[0].username).toBe("new-listener");
    expect(auth.tokenForRequest(`${serverUrl}/api/works`)).toBe("new-account.renewed");
  });

  it.each([401, 403, 422])("does not replace a saved session when login returns %s", async (status) => {
    const { storage } = memoryStorage();
    storage.save({ serverUrl, username: "existing", encryptedToken: encryption.encryptString("old.token").toString("base64") });
    const before = storage.list();
    const auth = new KikoeruAuth(storage, encryption, vi.fn<typeof fetch>().mockResolvedValue(json({}, status)));
    await expect(auth.prepareConnection(serverUrl, credentials)).rejects.toThrow("用户名或密码错误");
    expect(storage.list()).toEqual(before);
  });

  it("does not save a new login when the account cannot read works", async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json({ token: "new.token" }))
      .mockResolvedValueOnce(json({}, 403));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    await expect(auth.prepareConnection(serverUrl, credentials)).rejects.toThrow("HTTP 403");
    expect(storage.list()).toEqual([]);
  });

  it("requires authorization even when the health endpoint is public", async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json({}, 401));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    await expect(auth.prepareConnection(serverUrl)).rejects.toThrow("HTTP 401");
    expect(storage.list()).toEqual([]);
    expect(String(fetchImpl.mock.calls[0][0])).toContain("/api/works?");
  });

  it("does not send a password when secure storage is unavailable", async () => {
    const { storage } = memoryStorage();
    const fetchImpl = vi.fn<typeof fetch>();
    const auth = new KikoeruAuth(storage, { ...encryption, getSelectedStorageBackend: () => "basic_text" }, fetchImpl);
    await expect(auth.prepareConnection(serverUrl, credentials)).rejects.toThrow("安全存储");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps token out of mapped media and subtitle paths", async () => {
    const { storage } = memoryStorage();
    storage.save({ serverUrl, username: "listener", encryptedToken: encryption.encryptString("session.token").toString("base64") });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json([
      { type: "audio", title: "track.wav", hash: "audio-hash", mediaStreamUrl: "/api/media/stream/audio-hash" },
      { type: "text", title: "track.srt", hash: "subtitle-hash", mediaStreamUrl: "/api/media/stream/subtitle-hash" },
    ]));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const tracks = await fetchKikoeruTracks(serverUrl, 42, "root-7", { fetchImpl: auth.fetch });
    expect(tracks.mediaFiles).toHaveLength(1);
    expect(tracks.subtitleFiles).toHaveLength(1);
    expect(tracks.mediaFiles[0].path).toBe(`${serverUrl}/api/media/stream/audio-hash`);
    expect(JSON.stringify(tracks)).not.toContain("session.token");
    expect(new Headers(fetchImpl.mock.calls[0][1]?.headers).get("Authorization")).toBe("Bearer session.token");
  });

  it("rejects cross-origin authenticated redirects before sending another request", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, {
      status: 302, headers: { Location: "https://different.example.test/api/works" },
    }));
    const fetchWithAuth = createAuthorizedKikoeruFetch((url) => isKikoeruApiUrl(serverUrl, url) ? "session.token" : undefined, fetchImpl);
    await expect(fetchWithAuth(`${serverUrl}/api/works`)).rejects.toThrow("未授权地址");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("limits renderer headers to trusted API requests and strips them after cross-origin redirects", () => {
    const headers = new KikoeruRequestHeaders((url) => isKikoeruApiUrl(serverUrl, url) ? "session.token" : undefined);
    const mediaUrl = `${serverUrl}/api/media/stream/hash`;
    expect(headers.authorize(1, mediaUrl, false, {})).toEqual({});
    expect(headers.authorize(2, `${serverUrl}/public/logo.png`, true, {})).toEqual({});
    const initial = headers.authorize(3, mediaUrl, true, { Range: "bytes=0-1023" });
    expect(initial).toEqual({ Range: "bytes=0-1023", Authorization: "Bearer session.token" });
    headers.redirect(3, mediaUrl, "https://different.example.test/api/media/stream/hash");
    expect(headers.authorize(3, "https://different.example.test/api/media/stream/hash", true, initial)).toEqual({ Range: "bytes=0-1023" });
    expect(headers.authorize(3, mediaUrl, true, initial)).toEqual({ Range: "bytes=0-1023" });
    headers.complete(3);
    expect(headers.authorize(3, mediaUrl, true, {})).toHaveProperty("Authorization", "Bearer session.token");
  });
});
