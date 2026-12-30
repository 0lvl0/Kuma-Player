// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  KikoeruAuth,
  type KikoeruSessionStorage,
  type SavedKikoeruSession,
} from "../../../src/main/library/kikoeruAuth";

const source = "https://api.asmr-200.com";
const target = "https://api.asmr-300.com";
const username = "mirror-listener";
const password = "synthetic-mirror-password";
const encryption = {
  isEncryptionAvailable: () => true,
  encryptString: (value: string) => Buffer.from(`encrypted:${value}`),
  decryptString: (value: Buffer) => value.toString().replace(/^encrypted:/, ""),
};
const encrypted = (value: string) => encryption.encryptString(value).toString("base64");
const works = { works: [], pagination: { currentPage: 1, pageSize: 1, totalCount: 0 } };
const identity = (name = username, loggedIn = true) => ({ user: { name, loggedIn } });
const json = (value: unknown, status = 200) => Response.json(value, { status });

function saved(serverUrl = source, withPassword = false): SavedKikoeruSession {
  return { serverUrl, username, encryptedToken: encrypted("source.token"),
    ...(withPassword ? { encryptedPassword: encrypted(password) } : {}) };
}

function setup(sessions: SavedKikoeruSession[]) {
  const rows = new Map(sessions.map((session) => [session.serverUrl, { ...session }]));
  const save = vi.fn((session: SavedKikoeruSession) => { rows.set(session.serverUrl, session); });
  const storage: KikoeruSessionStorage = { list: () => [...rows.values()], save };
  return { rows, storage, save };
}

function token(init?: RequestInit): string | null {
  return new Headers(init?.headers).get("Authorization");
}

describe("ASMR mirror account borrowing", () => {
  it("checks the selected mirror identity and works using the saved token before committing", async () => {
    const { rows, storage, save } = setup([saved()]);
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(identity()))
      .mockResolvedValueOnce(json(works));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);

    const prepared = await auth.prepareConnection(target, undefined, source);

    expect(fetchImpl.mock.calls.map(([url, init]) => [String(url), init?.method ?? "GET", token(init)])).toEqual([
      [`${target}/api/auth/me`, "GET", "Bearer source.token"],
      [`${target}/api/works?page=1&pageSize=1&subtitle=0`, "GET", "Bearer source.token"],
    ]);
    expect(fetchImpl.mock.calls[0][1]?.redirect).toBe("error");
    expect(save).not.toHaveBeenCalled();
    expect(storage.list()).toEqual(before);
    expect(auth.tokenForRequest(`${target}/api/works`)).toBeUndefined();

    prepared.commit();

    expect(rows.get(source)).toEqual(before[0]);
    expect(rows.get(target)).toEqual({ ...before[0], serverUrl: target });
    expect(new KikoeruAuth(storage, encryption).tokenForRequest(`${target}/api/works`)).toBe("source.token");
  });

  it.each([
    identity(username, false),
    identity("different-listener", true),
    { user: { name: username } },
    { user: { name: username, loggedIn: "true" } },
  ])("does not treat HTTP 200 as login when identity is unconfirmed (%j)", async (response) => {
    const previousTarget = { ...saved(target), username: "previous-target-account", encryptedToken: encrypted("previous.target.token") };
    const { storage, save } = setup([saved(), previousTarget]);
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(response));

    await expect(new KikoeruAuth(storage, encryption, fetchImpl)
      .prepareConnection(target, undefined, source)).rejects.toMatchObject({ code: "auth_required" });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(token(fetchImpl.mock.calls[0][1])).toBe("Bearer source.token");
    expect(save).not.toHaveBeenCalled();
    expect(storage.list()).toEqual(before);
  });

  it.each([200, 401, 403])("logs in on the selected mirror when the existing token is rejected (%s)", async (status) => {
    const { rows, storage, save } = setup([saved(source, true), { ...saved(target), username: "previous-account" }]);
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(json(identity(username, false), status))
      .mockResolvedValueOnce(json({ token: "target.new.token" }))
      .mockResolvedValueOnce(json(identity()))
      .mockResolvedValueOnce(json(works));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);

    const prepared = await auth.prepareConnection(target, undefined, source);

    expect(fetchImpl.mock.calls.every(([url]) => String(url).startsWith(`${target}/api/`))).toBe(true);
    expect(fetchImpl.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "POST", "GET", "GET"]);
    expect(JSON.parse(String(fetchImpl.mock.calls[1][1]?.body))).toEqual({ name: username, password });
    expect(fetchImpl.mock.calls[1][1]?.redirect).toBe("error");
    expect(token(fetchImpl.mock.calls[2][1])).toBe("Bearer target.new.token");
    expect(token(fetchImpl.mock.calls[3][1])).toBe("Bearer target.new.token");
    expect(save).not.toHaveBeenCalled();
    expect(storage.list()).toEqual(before);

    prepared.commit();

    expect(rows.get(source)).toEqual(before[0]);
    expect(rows.get(target)).toEqual({ ...saved(source, true), serverUrl: target, encryptedToken: encrypted("target.new.token") });
    expect(JSON.stringify(storage.list())).not.toContain(password);
  });

  it.each(["login rejected", "identity mismatch", "works unavailable", "identity unavailable"])(
    "preserves both sessions when mirror connection fails: %s", async (failure) => {
      const previousTarget = { ...saved(target), username: "target-user", encryptedToken: encrypted("target.old.token") };
      const { storage, save } = setup([saved(source, true), previousTarget]);
      const before = storage.list();
      const fetchImpl = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(json(identity(username, false), failure === "identity unavailable" ? 503 : 200))
        .mockResolvedValueOnce(json({ token: "target.new.token" }, failure === "login rejected" ? 401 : 200))
        .mockResolvedValueOnce(json(identity(failure === "identity mismatch" ? "wrong-user" : username)))
        .mockResolvedValueOnce(json({}, 503));

      await expect(new KikoeruAuth(storage, encryption, fetchImpl)
        .prepareConnection(target, undefined, source)).rejects.toThrow();

      expect(save).not.toHaveBeenCalled();
      expect(storage.list()).toEqual(before);
    },
  );

  it.each([
    ["https://private-nas.test", target],
    [source, "https://private-nas.test"],
    ["https://api.asmr-200.com.evil.test", target],
    [source, "https://api.asmr-300.com.evil.test"],
  ])("does not borrow credentials between unrelated origins: %s -> %s", async (from, to) => {
    const { storage, save } = setup([saved(from, true)]);
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(works));

    const prepared = await new KikoeruAuth(storage, encryption, fetchImpl).prepareConnection(to, undefined, from);
    prepared.commit();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(String(fetchImpl.mock.calls[0][0])).toContain(`${to}/api/works?`);
    expect(token(fetchImpl.mock.calls[0][1])).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(storage.list()).toEqual(before);
  });

  it("keeps routine requests origin-bound even though explicit mirror switching may borrow an account", async () => {
    const { storage } = setup([saved(source, true)]);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => json(works));
    const auth = new KikoeruAuth(storage, encryption, fetchImpl);
    const urls = [`${source}/api/works`, `${target}/api/works`, "https://raw.kiko-play-niptan.one/audio.wav", "https://private-nas.test/api/works"];

    for (const url of urls) await auth.fetch(url);

    expect(fetchImpl.mock.calls.map(([, init]) => token(init))).toEqual(["Bearer source.token", null, null, null]);
    expect(fetchImpl.mock.calls.every(([, init]) => !init?.body)).toBe(true);
  });

  it("does not follow identity-check redirects or send a saved password after one", async () => {
    const { storage, save } = setup([saved(source, true)]);
    const before = storage.list();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValue(new Response(null, { status: 302, headers: { Location: "https://unrelated.test/collect" } }));

    await expect(new KikoeruAuth(storage, encryption, fetchImpl)
      .prepareConnection(target, undefined, source)).rejects.toThrow();

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ redirect: "error" });
    expect(fetchImpl.mock.calls[0][1]?.body).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    expect(storage.list()).toEqual(before);
  });
});
