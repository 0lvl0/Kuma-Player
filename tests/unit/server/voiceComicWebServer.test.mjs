import assert from "node:assert/strict";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { createVoiceComicWebServer, readVoiceComicWebConfig } from "../../../server/voiceComicWebServer.mjs";
import { requestHead } from "./requestHead.ts";

const api = "/__voice-comic-test";
const username = "fixture-user";
const password = randomBytes(18).toString("hex");
const token = randomBytes(32).toString("hex");
const media = Buffer.from("sample video byte range");
const legacyId = "voice-comic-file%3A" + "b".repeat(64);
const calls = [];
let root;
let configEnv;
let base;
let localBase;
let cookie;
let mediaWasClosed;
let resolveMediaClose;
const servers = [];

async function listen(server) {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

function respond(response, status, headers, body) {
  response.writeHead(status, headers);
  response.end(body);
}

function respondWithMedia(request, response) {
  const headers = { "content-type": "video/mp4", "accept-ranges": "bytes", "set-cookie": "upstream=private" };
  if (request.headers.range === "bytes=999-") {
    respond(response, 416, { ...headers, "content-range": `bytes */${media.length}` });
    return;
  }
  const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    const selected = media.subarray(start, end + 1);
    respond(response, 206, {
      ...headers, "content-range": `bytes ${start}-${end}/${media.length}`, "content-length": selected.length,
    }, selected);
    return;
  }
  respond(response, 200, { ...headers, "content-length": media.length }, media);
}

async function signIn(target, origin, submittedPassword = password) {
  return fetch(`${target}/login`, {
    method: "POST", redirect: "manual", headers: { Origin: origin },
    body: new URLSearchParams({ username, password: submittedPassword }),
  });
}

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "kuma-voice-comic-web-"));
  const distDir = path.join(root, "dist");
  await mkdir(path.join(distDir, "assets"), { recursive: true });
  await mkdir(path.join(distDir, "icons"));
  await Promise.all([
    writeFile(path.join(distDir, "index.html"), "<!doctype html><title>Kuma web fixture</title>"),
    writeFile(path.join(distDir, "manifest.webmanifest"), '{"name":"Kuma web fixture"}'),
    writeFile(path.join(distDir, "assets", "index-a1.js"), "console.log('fixture')"),
    writeFile(path.join(distDir, "icons", "apple-touch-icon.png"), "icon-fixture"),
    writeFile(path.join(root, "password"), `${password}\n`),
    writeFile(path.join(root, "token"), `${token}\r\n`),
  ]);
  const upstream = await listen(http.createServer((request, response) => {
    calls.push({ url: request.url, method: request.method, headers: request.headers });
    if (request.headers.authorization !== `Bearer ${token}`) {
      respond(response, 401, {}, "private auth failure");
      return;
    }
    if (request.url === "/api/media/redirect") {
      respond(response, 302, { location: "/sensitive", "set-cookie": "upstream=private" });
      return;
    }
    if (request.url === "/api/media/interrupted") {
      response.once("close", () => resolveMediaClose());
      response.writeHead(200, { "content-type": "video/mp4" });
      response.write(media);
      return;
    }
    if (request.url === "/api/media/sample" || request.url === `/api/media/sample?v=${"c".repeat(24)}`
      || request.url === `/api/media/${legacyId}?v=${"c".repeat(24)}` || request.url === `/api/assets/${legacyId}`) {
      respondWithMedia(request, response);
      return;
    }
    if (request.url === "/api/media/legacy" && request.method === "GET") {
      respondWithMedia(request, response);
      return;
    }
    if (request.url.startsWith("/api/works?")) {
      respond(response, 200, { "content-type": "application/json" }, '{"items":[],"nextCursor":null}');
      return;
    }
    respond(response, 404, {}, "private upstream path");
  }));
  configEnv = {
    VOICE_COMIC_WEB_USERNAME: username,
    VOICE_COMIC_WEB_DIST: distDir,
    VOICE_COMIC_WEB_UPSTREAM_URL: upstream,
    VOICE_COMIC_WEB_PASSWORD_FILE: path.join(root, "password"),
    VOICE_COMIC_WEB_NAS_TOKEN_FILE: path.join(root, "token"),
  };
  base = await listen(createVoiceComicWebServer(readVoiceComicWebConfig(configEnv)));
  localBase = await listen(createVoiceComicWebServer(readVoiceComicWebConfig({
    ...configEnv, VOICE_COMIC_WEB_ALLOW_INSECURE_LOCAL: "1",
  })));
  const authorized = await signIn(base, base.replace(/^http:/, "https:"));
  const signed = authorized.headers.get("set-cookie");
  assert.equal(authorized.status, 303);
  assert.equal(authorized.headers.get("location"), "/");
  assert.match(signed, /^__Host-kuma_voice_comic=.*; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/);
  cookie = signed.split(";", 1)[0];
});

after(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  })));
  if (root) await rm(root, { recursive: true, force: true });
});

test("shares installation assets while protecting the library, video and app scripts", async () => {
  const requests = ["/health", "/manifest.webmanifest", "/icons/apple-touch-icon.png", "/", "/login", "/assets/index-a1.js", `${api}/api/works`, `${api}/api/media/sample`];
  const replies = await Promise.all(requests.map((url) => fetch(`${base}${url}`, { redirect: "manual" })));
  assert.deepEqual(replies.map((reply) => reply.status), [200, 200, 200, 303, 200, 401, 401, 401]);
  assert.deepEqual(await replies[0].json(), { ok: true });
  assert.equal(replies[3].headers.get("location"), "/login");
  assert.match(await replies[4].text(), /autocomplete="current-password"/);
  assert.deepEqual(calls, []);
});

test("checks the origin and independent password and rejects a modified session", async () => {
  const secureOrigin = base.replace(/^http:/, "https:");
  const [foreign, plainHttp, wrongPassword, wrongCookie] = await Promise.all([
    signIn(base, "https://foreign.example"),
    signIn(base, base),
    signIn(base, secureOrigin, token),
    fetch(`${base}/`, { redirect: "manual", headers: { Cookie: `${cookie.slice(0, -1)}${cookie.endsWith("A") ? "B" : "A"}` } }),
  ]);
  assert.deepEqual([foreign.status, plainHttp.status, wrongPassword.status, wrongCookie.status], [403, 403, 401, 303]);
  assert.equal(wrongPassword.headers.get("set-cookie"), null);
  assert.equal(wrongCookie.headers.get("location"), "/login");
  const local = await signIn(localBase, localBase);
  assert.equal(local.status, 303);
  assert.match(local.headers.get("set-cookie"), /^kuma_voice_comic_http=/);
  assert.doesNotMatch(local.headers.get("set-cookie"), /; Secure/);

  const upload = await fetch(`${base}/login`, {
    method: "POST", headers: { Origin: secureOrigin },
    body: new URLSearchParams({ username, password: "x".repeat(3000) }),
  });
  assert.equal(upload.status, 413);
});

test("never serves files linked from outside the web build", async () => {
  const dist = path.join(root, "linked-build");
  const assets = path.join(dist, "assets");
  await mkdir(dist);
  await writeFile(path.join(dist, "index.html"), "fixture");
  if (process.platform === "win32") {
    // Directory junctions exercise realpath without the file symlink privilege.
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await writeFile(path.join(outside, "leak.js"), token);
    await symlink(outside, assets, "junction");
  } else {
    await mkdir(assets);
    await symlink(path.join(root, "token"), path.join(assets, "leak.js"));
  }
  const config = readVoiceComicWebConfig({ ...configEnv, VOICE_COMIC_WEB_DIST: dist });
  const target = await listen(createVoiceComicWebServer(config));
  const login = await signIn(target, target.replace(/^http:/, "https:"));
  const headers = { Cookie: login.headers.get("set-cookie").split(";", 1)[0] };
  const reply = await fetch(target + "/assets/leak.js", { headers });
  assert.equal(reply.status, 404);
  assert.doesNotMatch(await reply.text(), new RegExp(token));
});

test("rejects scan and unsupported paths", async () => {
  const index = await fetch(`${base}/`, { headers: { Cookie: cookie } });
  assert.match(await index.text(), /Kuma web fixture/);
  assert.match(index.headers.get("content-security-policy"), /media-src 'self'/);
  const checks = [
    { url: `${api}/api/admin/scan/status`, status: 404 },
    { url: `${api}/api/admin/scan`, method: "POST", status: 405 },
    { url: `${api}/api/media/a%2Fb`, status: 404 },
    { url: `${api}/api/works`, crossSite: true, status: 403 },
  ];
  for (const check of checks) {
    const reply = await fetch(`${base}${check.url}`, {
      method: check.method, headers: { Cookie: cookie, ...(check.crossSite ? { "Sec-Fetch-Site": "cross-site" } : {}) },
    });
    assert.equal(reply.status, check.status, check.url);
    assert.doesNotMatch(await reply.text(), new RegExp(token));
  }
  assert.deepEqual(calls, []);
});

test("streams ranges and HEAD, preserving Range status and leaving credentials on the server", async () => {
  const start = calls.length;
  const headers = range => ({ Cookie: cookie, Authorization: "Bearer browser_value", Range: range });
  const request = (suffix, range) => fetch(`${base}${api}${suffix}`, { redirect: "manual", headers: headers(range) });
  const [catalog, partial, head, outside] = await Promise.all([
    request("/api/works?limit=200&cursor=opaque%2Fcursor", "bytes=0-1"),
    request("/api/media/sample?token=wrong", "bytes=2-7"),
    requestHead(base + api + "/api/media/sample", headers("bytes=0-1")),
    request("/api/media/sample", "bytes=999-"),
  ]);
  assert.deepEqual(await catalog.json(), { items: [], nextCursor: null });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), `bytes 2-7/${media.length}`);
  assert.equal(partial.headers.get("accept-ranges"), "bytes");
  assert.equal(partial.headers.get("content-type"), "video/mp4");
  assert.equal(partial.headers.get("cache-control"), "private, no-store");
  assert.equal(partial.headers.get("set-cookie"), null);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), media.subarray(2, 8));
  assert.equal(head.status, 206);
  assert.equal(head.headers["content-length"], "2");
  assert.equal(head.bytes, 0);
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get("content-range"), `bytes */${media.length}`);
  const forwarded = calls.slice(start);
  assert.deepEqual(forwarded.map((call) => call.url).sort(), [
    "/api/media/sample", "/api/media/sample", "/api/media/sample", "/api/works?limit=200&cursor=opaque%2Fcursor",
  ]);
  assert.deepEqual(forwarded.map((call) => call.method).sort(), ["GET", "GET", "GET", "HEAD"]);
  assert.ok(forwarded.every((call) => call.headers.cookie === undefined
    && call.headers.authorization === `Bearer ${token}`));
  assert.equal(forwarded.find((call) => call.url.startsWith("/api/works")).headers.range, undefined);
});

test("allows a paused file stream to drain and restores the NAS timeout on resume", async (t) => {
  const request = http.request;
  const timeouts = [];
  t.mock.method(http, "request", (...args) => {
    const upstream = request(...args);
    if (upstream.path === "/api/media/sample") upstream.once("response", (stream) => {
      // Exercise the same pause/resume events as a full downstream socket,
      // without making the test depend on its buffer size or a 30 second wait.
      stream.pause();
      timeouts.push(upstream.socket.timeout);
      stream.once("resume", () => timeouts.push(upstream.socket.timeout));
      stream.resume();
    });
    return upstream;
  });
  const reply = await fetch(base + api + "/api/media/sample", { headers: { Cookie: cookie } });
  assert.deepEqual(Buffer.from(await reply.arrayBuffer()), media);
  assert.deepEqual(timeouts, [300_000, 30_000]);
});

test("only forwards an exact file revision without extra query parameters", async () => {
  const versioned = `/api/media/sample?v=${"c".repeat(24)}`;
  for (const suffix of ["", "&token=private"]) {
    const reply = await fetch(`${base}${api}${versioned}${suffix}`, { headers: { Cookie: cookie, Range: "bytes=2-7" } });
    assert.equal(reply.status, 206);
    assert.deepEqual(Buffer.from(await reply.arrayBuffer()), media.subarray(2, 8));
    assert.equal(calls.at(-1).url, suffix ? "/api/media/sample" : versioned);
  }
});

test("proxies the encoded colon in legacy comic file IDs without accepting arbitrary escapes", async () => {
  const read = route => fetch(base + api + route, { headers: { Cookie: cookie, Range: "bytes=0-1" } });
  for (const route of [`/api/media/${legacyId}?v=${"c".repeat(24)}`, `/api/assets/${legacyId}`]) {
    const reply = await read(route);
    assert.equal(reply.status, 206);
    assert.deepEqual(Buffer.from(await reply.arrayBuffer()), media.subarray(0, 2));
    assert.equal(calls.at(-1).url, route);
  }
  const start = calls.length;
  for (const id of [legacyId.slice(0, -1), legacyId.replace("%3A", "%253A"), "other%3A" + "b".repeat(64)]) {
    assert.equal((await read("/api/media/" + id)).status, 404);
  }
  assert.equal(calls.length, start);
});

test("supports HEAD against GET-only legacy servers without returning the body", async () => {
  const start = calls.length;
  const reply = await requestHead(base + api + "/api/media/legacy", { Cookie: cookie, Range: "bytes=0-1" });
  assert.equal(reply.status, 206);
  assert.equal(reply.headers["content-length"], "2");
  assert.equal(reply.bytes, 0);
  assert.deepEqual(calls.slice(start).map(call => call.method), ["HEAD", "GET"]);
});

test("same-origin logout revokes only the submitted session even if the cookie is replayed", async () => {
  const origin = base.replace(/^http:/, "https:");
  const other = (await signIn(base, origin)).headers.get("set-cookie").split(";", 1)[0];
  const logout = Origin => fetch(base + "/logout", { method: "POST", redirect: "manual", headers: { Origin, Cookie: other } });
  const read = Cookie => fetch(base + "/", { redirect: "manual", headers: { Cookie } });
  assert.equal((await logout("https://foreign.example")).status, 403);
  assert.equal((await read(other)).status, 200);
  const signedOut = await logout(origin);
  assert.equal(signedOut.status, 303);
  assert.equal(signedOut.headers.get("location"), "/login");
  assert.match(signedOut.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await read(other)).status, 303);
  assert.equal((await read(cookie)).status, 200);
});

test("throttles repeated login failures per socket peer without trusting forwarded addresses", async () => {
  const isolated = await listen(createVoiceComicWebServer(readVoiceComicWebConfig(configEnv)));
  const origin = isolated.replace(/^http:/, "https:");
  for (let index = 0; index < 8; index++) {
    assert.equal((await signIn(isolated, origin, "incorrect")).status, 401);
  }
  const reply = await fetch(isolated + "/login", { method: "POST", redirect: "manual",
    headers: { Origin: origin, "X-Forwarded-For": "192.0.2.1" }, body: new URLSearchParams({ username, password }) });
  assert.equal(reply.status, 429);
  assert.equal(reply.headers.get("retry-after"), "60");
  assert.match(await reply.text(), /登录尝试过多/);
  assert.equal((await fetch(isolated + "/health")).status, 200);
});

test("does not follow upstream redirects and releases the NAS stream on client cancellation", { timeout: 3000 }, async () => {
  const start = calls.length;
  const rejected = await fetch(`${base}${api}/api/media/redirect`, { headers: { Cookie: cookie } });
  assert.equal(rejected.status, 502);
  assert.equal(rejected.headers.get("location"), null);
  assert.equal(rejected.headers.get("set-cookie"), null);
  assert.deepEqual(calls.slice(start).map((call) => call.url), ["/api/media/redirect"]);

  mediaWasClosed = new Promise((resolve) => { resolveMediaClose = resolve; });
  await new Promise((resolve, reject) => {
    const request = http.get(`${base}${api}/api/media/interrupted`, { headers: { Cookie: cookie } }, (response) => {
      response.once("data", () => {
        request.destroy();
        resolve();
      });
    });
    request.once("error", reject);
  });
  await mediaWasClosed;
});

test("only permits HTTP cookies with an explicitly scoped listening address", () => {
  assert.throws(() => readVoiceComicWebConfig({
    ...configEnv, VOICE_COMIC_WEB_ALLOW_INSECURE_LOCAL: "1", VOICE_COMIC_WEB_HOST: "0.0.0.0",
  }), /回环/);
  for (const host of ["0.0.0.0", "192.168.1.1", "100.63.255.255", "100.128.0.0"]) {
    assert.throws(() => readVoiceComicWebConfig({
      ...configEnv, VOICE_COMIC_WEB_ALLOW_TAILNET_HTTP: "1", VOICE_COMIC_WEB_HOST: host,
    }), /Tailscale IPv4/);
  }
  const tailnet = readVoiceComicWebConfig({
    ...configEnv, VOICE_COMIC_WEB_ALLOW_TAILNET_HTTP: "1", VOICE_COMIC_WEB_HOST: "100.64.0.3",
  });
  assert.equal(tailnet.allowTailnetHttp, true);
  assert.equal(tailnet.host, "100.64.0.3");
  assert.throws(() => readVoiceComicWebConfig({ ...configEnv, VOICE_COMIC_WEB_PASSWORD_FILE: configEnv.VOICE_COMIC_WEB_NAS_TOKEN_FILE }), /分别设置/);
});

test("LAN HTTP requires one RFC1918 network containing the exact listening address", () => {
  const config = (cidr, host, extra = {}) => readVoiceComicWebConfig({
    ...configEnv, VOICE_COMIC_WEB_LAN_CIDR: cidr, VOICE_COMIC_WEB_HOST: host, ...extra,
  });
  assert.equal(config("", "127.0.0.1").lanSubnet, null);
  for (const [cidr, host] of [
    ["10.0.0.0/8", "10.99.3.40"],
    ["172.16.0.0/12", "172.31.4.120"],
    ["10.0.0.0/24", "10.0.0.14"],
  ]) {
    assert.ok(config(cidr, host).lanSubnet);
  }
  for (const cidr of ["100.64.0.0/10", "127.0.0.0/8", "192.168.0.0/15", "10.0.0.14/24", "10.0.0.0/33", "0.0.0.0/0"]) {
    assert.throws(() => config(cidr, "10.0.0.14"), /VOICE_COMIC_WEB_LAN_CIDR/, cidr);
  }
  for (const host of ["0.0.0.0", "127.0.0.1", "10.0.1.14", "localhost", "::ffff:10.0.0.14"]) {
    assert.throws(() => config("10.0.0.0/24", host), /须监听指定网段内/, host);
  }
  for (const mode of ["VOICE_COMIC_WEB_ALLOW_INSECURE_LOCAL", "VOICE_COMIC_WEB_ALLOW_TAILNET_HTTP"]) {
    assert.throws(() => config("10.0.0.0/24", "10.0.0.14", { [mode]: "1" }), /只能启用一种/);
  }
  const mapping = { VOICE_COMIC_WEB_LAN_PUBLIC_ADDRESS: "10.0.0.14" };
  assert.equal(config("10.0.0.0/24", "0.0.0.0", mapping).lanPublicAddress, mapping.VOICE_COMIC_WEB_LAN_PUBLIC_ADDRESS);
  assert.throws(() => config("", "0.0.0.0", mapping), /仅用于.*局域网端口映射/);
  assert.throws(() => config("10.0.0.0/24", "10.0.0.15", mapping), /仅用于.*局域网端口映射/);
  assert.throws(() => config("10.0.1.0/24", "0.0.0.0", mapping), /须为指定网段内/);
});

async function prepareLanGateway(config, bind = config.host) {
  const gateway = createVoiceComicWebServer(config);
  // Represent LAN socket addresses while running the integration test on loopback.
  gateway.prependListener("request", (request) => {
    Object.defineProperties(request.socket, {
      localAddress: { value: request.headers["x-fixture-bind"], configurable: true },
      remoteAddress: { value: request.headers["x-fixture-peer"], configurable: true },
    });
  });
  const local = await listen(gateway);
  const authority = `${config.lanPublicAddress ?? config.host}:${config.port}`;
  const origin = `http://${authority}`;

  function query(endpoint, options = {}) {
    const body = options.login ? new URLSearchParams({ username, password }).toString() : "";
    return new Promise((resolve, reject) => {
      const request = http.request(new URL(endpoint, local), {
        method: options.login ? "POST" : "GET",
        headers: {
          Host: options.host ?? authority,
          "X-Fixture-Bind": options.bind ?? bind,
          "X-Fixture-Peer": options.peer ?? "::ffff:10.0.0.78",
          "X-Forwarded-For": "10.0.0.78",
          ...options.headers,
          ...(options.login ? {
            "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body),
            Origin: options.origin ?? origin,
          } : {}),
        },
      }, (response) => {
        response.resume();
        response.once("end", () => resolve(response));
      });
      request.once("error", reject);
      request.end(body);
    });
  }
  return query;
}

test("LAN HTTP checks the socket peer and Host before allowing same-origin login", async () => {
  const config = readVoiceComicWebConfig({
    ...configEnv, VOICE_COMIC_WEB_LAN_CIDR: "10.0.0.0/24", VOICE_COMIC_WEB_HOST: "10.0.0.14",
  });
  const query = await prepareLanGateway(config);
  const [allowed, otherPeer, otherBind, otherHost, otherOrigin, signedIn] = await Promise.all([
    query("/health"),
    query("/health", { peer: "10.0.1.78" }),
    query("/health", { bind: "127.0.0.1" }),
    query("/health", { host: "alternate.example:8081" }),
    query("/login", { login: true, origin: "http://alternate.example:8081" }),
    query("/login", { login: true }),
  ]);
  assert.deepEqual([allowed, otherPeer, otherBind, otherHost, otherOrigin, signedIn].map((response) => response.statusCode),
    [200, 403, 403, 403, 403, 303]);
  assert.match(signedIn.headers["set-cookie"][0], /^kuma_voice_comic_http=.*; HttpOnly; SameSite=Lax$/);
});

test("LAN port mapping checks the published Host and retains Range for the LAN peer", async () => {
  const config = readVoiceComicWebConfig({
    ...configEnv, VOICE_COMIC_WEB_LAN_CIDR: "10.0.0.0/24",
    VOICE_COMIC_WEB_HOST: "0.0.0.0", VOICE_COMIC_WEB_LAN_PUBLIC_ADDRESS: "10.0.0.14",
  });
  const query = await prepareLanGateway(config, "172.20.0.2");
  const [signedIn, otherHost, bridgePeer] = await Promise.all([
    query("/login", { login: true }),
    query("/health", { host: "172.20.0.2:8081" }),
    query("/health", { peer: "172.20.0.1" }),
  ]);
  assert.deepEqual([signedIn.statusCode, otherHost.statusCode, bridgePeer.statusCode], [303, 403, 403]);
  const headers = { Cookie: signedIn.headers["set-cookie"][0].split(";", 1)[0], Range: "bytes=0-1" };
  const mediaResponse = await query(`${api}/api/media/sample`, { headers });
  assert.equal(mediaResponse.statusCode, 206);
  assert.equal(mediaResponse.headers["content-range"], `bytes 0-1/${media.length}`);
});
