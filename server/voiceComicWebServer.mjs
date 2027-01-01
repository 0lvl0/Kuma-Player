import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { isIPv4 } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream";
import { pathToFileURL } from "node:url";

const apiPrefix = "/__voice-comic-test";
const sessionSeconds = 30 * 24 * 60 * 60;
const formLimit = 2048;
const documentPolicy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:", "media-src 'self'", "connect-src 'self'",
  "manifest-src 'self'", "font-src 'self'", "worker-src 'self'", "form-action 'self'",
  "base-uri 'none'", "frame-ancestors 'none'",
].join("; ");

const staticTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function readSecret(env, key, pattern) {
  if (!env[key]) throw new Error(`必须设置 ${key}`);
  let value;
  try {
    value = readFileSync(env[key], "utf8").replace(/[\r\n]+$/, "");
  } catch {
    throw new Error(`无法读取 ${key}`);
  }
  if (!pattern.test(value)) throw new Error(`${key} 内容格式不正确`);
  return value;
}

function normalizeIpv4(address = "") {
  return address.replace(/^::ffff:/i, "");
}

function isTailnetIp(address) {
  const ipv4 = normalizeIpv4(address);
  if (!isIPv4(ipv4)) return false;
  const [first, second] = ipv4.split(".").map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

function ipv4Number(address) {
  return address.split(".").reduce((total, octet) => total * 256 + Number(octet), 0);
}

const privateIpv4Ranges = [
  ["10.0.0.0", "10.255.255.255"],
  ["172.16.0.0", "172.31.255.255"],
  ["192.168.0.0", "192.168.255.255"],
].map(([start, end]) => ({ first: ipv4Number(start), last: ipv4Number(end) }));

function parseLanSubnet(cidr) {
  const match = /^([0-9.]+)\/(0|[1-9][0-9]?)$/.exec(cidr);
  if (!match || !isIPv4(match[1]) || Number(match[2]) > 32) {
    throw new Error("VOICE_COMIC_WEB_LAN_CIDR 须使用 IPv4 网段格式，例如 192.168.1.0/24");
  }
  const first = ipv4Number(match[1]);
  const size = 2 ** (32 - Number(match[2]));
  const last = first + size - 1;
  if (first % size !== 0 || !privateIpv4Ranges.some((range) => first >= range.first && last <= range.last)) {
    throw new Error("VOICE_COMIC_WEB_LAN_CIDR 须为有效的 RFC1918 私有 IPv4 网段");
  }
  return { first, last };
}

function isInsideSubnet(address, { first, last }) {
  if (!isIPv4(address)) return false;
  const value = ipv4Number(address);
  return value >= first && value <= last;
}

function isLanConnection(request, config) {
  if (!config.lanPublicAddress && normalizeIpv4(request.socket.localAddress) !== config.host) return false;
  if (!isInsideSubnet(normalizeIpv4(request.socket.remoteAddress), config.lanSubnet)) return false;
  const address = config.lanPublicAddress ?? config.host;
  const host = request.headers.host;
  return host === `${address}:${config.port}` || (config.port === 80 && host === address);
}

export function readVoiceComicWebConfig(env = process.env) {
  let upstream;
  try {
    upstream = new URL(env.VOICE_COMIC_WEB_UPSTREAM_URL);
  } catch {
    throw new Error("必须设置有效的 VOICE_COMIC_WEB_UPSTREAM_URL");
  }
  if (!["http:", "https:"].includes(upstream.protocol) || upstream.pathname !== "/"
    || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error("VOICE_COMIC_WEB_UPSTREAM_URL 须为 HTTP(S) 根地址");
  }
  const username = env.VOICE_COMIC_WEB_USERNAME ?? "";
  if (username !== username.trim() || !/^[a-zA-Z0-9._-]{1,64}$/.test(username)) {
    throw new Error("VOICE_COMIC_WEB_USERNAME 格式不正确");
  }
  const password = readSecret(env, "VOICE_COMIC_WEB_PASSWORD_FILE", /^[!-~]{16,256}$/);
  const token = readSecret(env, "VOICE_COMIC_WEB_NAS_TOKEN_FILE", /^[A-Za-z0-9_-]{32,256}$/);
  if (password === token) throw new Error("网页密码和 NAS 访问密钥须分别设置");

  const host = env.VOICE_COMIC_WEB_HOST ?? "127.0.0.1";
  const port = Number(env.VOICE_COMIC_WEB_PORT ?? 8081);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("VOICE_COMIC_WEB_PORT 超出范围");
  const allowInsecureLocal = env.VOICE_COMIC_WEB_ALLOW_INSECURE_LOCAL === "1";
  const allowTailnetHttp = env.VOICE_COMIC_WEB_ALLOW_TAILNET_HTTP === "1";
  const lanCidr = env.VOICE_COMIC_WEB_LAN_CIDR?.trim() ?? "";
  const lanPublicAddress = env.VOICE_COMIC_WEB_LAN_PUBLIC_ADDRESS?.trim() || null;
  if ([allowInsecureLocal, allowTailnetHttp, lanCidr].filter(Boolean).length > 1) {
    throw new Error("本机、Tailscale 和局域网 HTTP 模式只能启用一种");
  }
  if (lanPublicAddress && (!lanCidr || host !== "0.0.0.0")) {
    throw new Error("VOICE_COMIC_WEB_LAN_PUBLIC_ADDRESS 仅用于监听 0.0.0.0 的局域网端口映射");
  }
  const lanSubnet = lanCidr ? parseLanSubnet(lanCidr) : null;
  if (lanSubnet && !isInsideSubnet(lanPublicAddress ?? host, lanSubnet)) {
    throw new Error(lanPublicAddress
      ? "VOICE_COMIC_WEB_LAN_PUBLIC_ADDRESS 须为指定网段内的具体 IPv4 地址"
      : "局域网 HTTP 模式须监听指定网段内的具体 IPv4 地址");
  }
  if (allowInsecureLocal && !["127.0.0.1", "::1"].includes(host)) {
    throw new Error("本机 HTTP 模式只允许监听回环地址");
  }
  if (allowTailnetHttp && (!isIPv4(host) || !isTailnetIp(host))) {
    throw new Error("Tailscale HTTP 模式只允许监听单个 Tailscale IPv4 地址");
  }
  return {
    upstream, username, password, token, host, port, allowInsecureLocal, allowTailnetHttp, lanSubnet, lanPublicAddress,
    distDir: path.resolve(env.VOICE_COMIC_WEB_DIST ?? "dist-voice-comic-web"),
  };
}

function createSessions(username, password, insecureHttp) {
  const name = insecureHttp ? "kuma_voice_comic_http" : "__Host-kuma_voice_comic";
  const comparisonKey = randomBytes(32);
  const digest = (value) => createHmac("sha256", comparisonKey).update(value).digest();
  const loginDigest = digest(`${username}\0${password}`);
  const signingKey = scryptSync(password, randomBytes(16), 32);
  const sign = (body) => createHmac("sha256", signingKey).update(body).digest("base64url");
  const now = () => Math.floor(Date.now() / 1000);
  const attributes = `HttpOnly; SameSite=Lax${insecureHttp ? "" : "; Secure"}`;
  // Read-only container. A restart must never resurrect a signed-out session.
  const active = new Map();
  const failures = new Map();
  function sessionId(request) {
    const cookie = request.headers.cookie?.split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
    const match = /^(\d{1,12})\.([A-Za-z0-9_-]{24})\.([A-Za-z0-9_-]{43})$/.exec(cookie ?? "");
    if (!match || !active.has(match[2])) return null;
    const expires = Number(match[1]);
    if (expires <= now() || active.get(match[2]) !== expires) return null;
    return timingSafeEqual(Buffer.from(match[3]), Buffer.from(sign(`${match[1]}.${match[2]}`))) ? match[2] : null;
  }
  return {
    login(peer, usernameInput, passwordInput) {
      // Use the socket peer, never a client-supplied forwarding header.
      const current = now();
      const bucket = failures.get(peer);
      if (bucket && bucket.until > current && bucket.count >= 8) return 429;
      if (!usernameInput.includes("\0") && !passwordInput.includes("\0")
        && timingSafeEqual(loginDigest, digest(`${usernameInput}\0${passwordInput}`))) {
        failures.delete(peer);
        return 200;
      }
      if (bucket && bucket.until > current) bucket.count++;
      else {
        if (failures.size >= 1024) failures.delete(failures.keys().next().value);
        failures.set(peer, { count: 1, until: current + 60 });
      }
      return 401;
    },
    issue() {
      if (active.size >= 512) active.delete(active.keys().next().value);
      const id = randomBytes(18).toString("base64url");
      const expires = now() + sessionSeconds;
      active.set(id, expires);
      const body = `${expires}.${id}`;
      return `${name}=${body}.${sign(body)}; Path=/; Max-Age=${sessionSeconds}; ${attributes}`;
    },
    verify(request) {
      return sessionId(request) !== null;
    },
    logout(request) {
      active.delete(sessionId(request));
      return `${name}=; Path=/; Max-Age=0; ${attributes}`;
    },
  };
}

function loginHtml(status = 200) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#101317"><title>登录 · Kuma 音声漫画</title>
<meta name="apple-mobile-web-app-title" content="音声漫画"><meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="icon" type="image/png" href="/icons/icon-192.png">
<style>
:root{color-scheme:dark;font-family:system-ui,sans-serif;background:#101317;color:#f3f5f7}
body{margin:0;min-height:100svh;box-sizing:border-box;display:grid;place-items:center;padding:24px}
main{width:min(100%,360px);box-sizing:border-box;border:1px solid #ffffff20;background:#191e24;border-radius:18px;padding:28px}
h1{font-size:1.55rem;margin:0 0 24px}form,label{display:grid;gap:8px}form{gap:16px}
input,button{font:inherit;border-radius:9px;padding:11px 12px;min-height:44px;box-sizing:border-box}
input{width:100%;background:#101317;border:1px solid #ffffff30;color:inherit}
button{background:#90b9fa;border:0;color:#132a48;font-weight:650;cursor:pointer}
[role=alert]{margin:0;color:#ffb5b5}
</style></head>
<body><main><h1>Kuma 音声漫画</h1>
<form method="post" action="/login">
<label>用户名<input name="username" autocomplete="username" maxlength="64" required></label>
<label>密码<input name="password" type="password" autocomplete="current-password" maxlength="256" required></label>
${status === 429 ? '<p role="alert">登录尝试过多，请在 1 分钟后重试。</p>'
    : status === 401 ? '<p role="alert">用户名或密码有误，请重试。</p>' : ""}
<button type="submit">登录</button>
</form></main></body></html>`;
}

function send(response, status, type, body = "", headers = {}) {
  response.writeHead(status, {
    "content-type": type, "content-length": Buffer.byteLength(body), ...headers,
  });
  response.end(body);
}

function sendJson(response, status, value) {
  send(response, status, "application/json; charset=utf-8", JSON.stringify(value));
}

function redirect(response, location, headers = {}) {
  response.writeHead(303, { location, "content-length": 0, ...headers });
  response.end();
}

function sameOriginForm(request, insecureHttp) {
  const source = request.headers.origin ?? request.headers.referer;
  if (!source || !request.headers.host || request.headers["sec-fetch-site"] === "cross-site") return false;
  try {
    const expected = new URL(`${insecureHttp ? "http" : "https"}://${request.headers.host}`);
    return new URL(source).origin === expected.origin;
  } catch {
    return false;
  }
}

async function login(request, response, sessions, insecureHttp) {
  if (!sameOriginForm(request, insecureHttp)) {
    sendJson(response, 403, { error: "origin_rejected" });
    return;
  }
  if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") {
    sendJson(response, 415, { error: "invalid_form" });
    return;
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > formLimit) {
      request.resume();
      sendJson(response, 413, { error: "form_too_large" });
      return;
    }
    chunks.push(chunk);
  }
  const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
  const status = sessions.login(normalizeIpv4(request.socket.remoteAddress), form.get("username") ?? "", form.get("password") ?? "");
  if (status === 429) {
    send(response, 429, staticTypes[".html"], loginHtml(status), { "retry-after": "60" });
    return;
  }
  if (status === 401) {
    send(response, 401, staticTypes[".html"], loginHtml(status));
    return;
  }
  redirect(response, "/", { "set-cookie": sessions.issue() });
}

function isPublicStatic(pathname) {
  return ["/manifest.webmanifest", "/favicon.ico", "/apple-touch-icon.png", "/icon.svg"].includes(pathname)
    || /^\/icons\/[A-Za-z0-9_-]+\.(?:png|svg)$/.test(pathname);
}

function staticPath(pathname) {
  if (pathname === "/") return "/index.html";
  if (["/index.html", "/sw.js"].includes(pathname) || isPublicStatic(pathname)
    || /^\/assets\/[A-Za-z0-9_-]+\.(?:js|css|png|svg|woff2)$/.test(pathname)) return pathname;
  return null;
}

async function serveStatic(response, method, root, file) {
  let body;
  try {
    const resolved = await realpath(path.join(root, file));
    if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error();
    body = await readFile(resolved);
  } catch {
    sendJson(response, 404, { error: "not_found" });
    return;
  }
  send(response, 200, staticTypes[path.extname(file)], method === "HEAD" ? "" : body, { "content-length": body.length });
}

function apiRoute(pathname) {
  if (!pathname.startsWith(`${apiPrefix}/`)) return null;
  const route = pathname.slice(apiPrefix.length);
  if (["/api/library/summary", "/api/works"].includes(route)
    || /^\/api\/(?:assets|media)\/(?:[A-Za-z0-9_-]+|voice-comic-file%3A[0-9a-f]{64})$/.test(route)
    || /^\/api\/voice-comic\/covers\/(?:RJ|BJ|VJ)\d{6,9}$/.test(route)) return route;
  return null;
}

function contentTypeForProxy(type) {
  if (typeof type === "string" && /^(?:application\/(?:json|octet-stream)|image\/(?:jpeg|png|webp|gif)|(?:audio|video)\/[a-zA-Z0-9.+-]+)(?:\s*;.*)?$/.test(type)) {
    return type;
  }
  return "application/octet-stream";
}

function proxy(request, response, config, route, url, method = request.method) {
  const headers = { authorization: `Bearer ${config.token}`, "accept-encoding": "identity" };
  const file = /^\/api\/(?:assets|media)\//.test(route);
  if (request.headers.range && file) headers.range = request.headers.range;
  const versioned = file && /^\?v=[0-9a-f]{24}$/.test(url.search);
  const target = new URL(`${route}${route === "/api/works" || versioned ? url.search : ""}`, config.upstream);
  const transport = target.protocol === "https:" ? https : http;
  const nasTimeout = 30_000;
  const upstream = transport.request(target, { method, headers }, (result) => {
    clearTimeout(responseTimeout);
    const status = result.statusCode ?? 502;
    // Earlier NAS backends served GET only. Close their response before fallback.
    if (method === "HEAD" && (status === 404 || status === 405) && !response.destroyed) {
      result.destroy();
      proxy(request, response, config, route, url, "GET");
      return;
    }
    if (![200, 206, 416].includes(status)) {
      result.destroy();
      sendJson(response, status === 404 ? 404 : 502, { error: status === 404 ? "not_found" : "library_unavailable" });
      return;
    }
    const forwarded = {
      "content-type": contentTypeForProxy(result.headers["content-type"]),
      "content-security-policy": "default-src 'none'; sandbox",
    };
    for (const name of ["content-length", "content-range", "accept-ranges", "content-encoding"]) {
      if (result.headers[name] !== undefined) forwarded[name] = result.headers[name];
    }
    response.writeHead(status, forwarded);
    if (request.method === "HEAD") {
      response.end();
      result.destroy();
    } else {
      if (file) {
        // A player may stop reading while paused. Bound that wait separately
        // from an unresponsive NAS, and restore the deadline as soon as it drains.
        result.on("pause", () => upstream.setTimeout(5 * 60_000));
        result.on("resume", () => upstream.setTimeout(nasTimeout));
      }
      pipeline(result, response, () => {});
    }
  });
  const onTimeout = () => upstream.destroy(new Error("NAS timeout"));
  const responseTimeout = setTimeout(onTimeout, nasTimeout);
  upstream.setTimeout(nasTimeout, onTimeout);
  upstream.on("error", () => {
    clearTimeout(responseTimeout);
    if (!response.headersSent && !response.destroyed) sendJson(response, 502, { error: "library_unavailable" });
    else response.destroy();
  });
  response.on("close", () => {
    clearTimeout(responseTimeout);
    if (!response.writableFinished) upstream.destroy();
  });
  upstream.end();
}

export function createVoiceComicWebServer(config) {
  const root = realpathSync(config.distDir);
  if (!statSync(path.join(root, "index.html")).isFile()) throw new Error("找不到网页 App 的入口文件");
  const insecureHttp = config.allowInsecureLocal || config.allowTailnetHttp || Boolean(config.lanSubnet);
  const sessions = createSessions(config.username, config.password, insecureHttp);
  return http.createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, async (request, response) => {
    response.setHeader("cache-control", "private, no-store");
    response.setHeader("content-security-policy", documentPolicy);
    response.setHeader("x-content-type-options", "nosniff");
    response.setHeader("cross-origin-resource-policy", "same-origin");
    response.setHeader("referrer-policy", "same-origin");
    try {
      if (config.lanSubnet && !isLanConnection(request, config)) {
        sendJson(response, 403, { error: "lan_required" });
        return;
      }
      if (config.allowTailnetHttp && (request.socket.localAddress !== config.host || !isTailnetIp(request.socket.remoteAddress))) {
        sendJson(response, 403, { error: "tailnet_required" });
        return;
      }
      if (!request.url?.startsWith("/") || request.url.startsWith("//") || request.url.includes("\\")) {
        sendJson(response, 400, { error: "bad_request" });
        return;
      }
      const url = new URL(request.url, "http://localhost");
      const pathname = url.pathname;
      if (pathname !== request.url.split("?", 1)[0]) {
        sendJson(response, 400, { error: "bad_request" });
        return;
      }
      const read = request.method === "GET" || request.method === "HEAD";
      if (read && pathname === "/health") {
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && pathname === "/login") {
        await login(request, response, sessions, insecureHttp);
        return;
      }
      if (request.method === "POST" && pathname === "/logout") {
        if (!sameOriginForm(request, insecureHttp)) sendJson(response, 403, { error: "origin_rejected" });
        else redirect(response, "/login", { "set-cookie": sessions.logout(request) });
        return;
      }
      if (!read) {
        sendJson(response, 405, { error: "method_not_allowed" });
        return;
      }

      const signedIn = sessions.verify(request);
      if (pathname === "/login") {
        if (signedIn) redirect(response, "/");
        else send(response, 200, staticTypes[".html"], loginHtml());
        return;
      }
      if (!signedIn && ["/", "/index.html"].includes(pathname)) {
        redirect(response, "/login");
        return;
      }
      const file = staticPath(pathname);
      if (file && (signedIn || isPublicStatic(pathname))) {
        await serveStatic(response, request.method, root, file);
        return;
      }
      if (!signedIn) {
        sendJson(response, 401, { error: "unauthorized" });
        return;
      }
      const route = apiRoute(pathname);
      if (!route) {
        sendJson(response, 404, { error: "not_found" });
        return;
      }
      if (request.headers["sec-fetch-site"] === "cross-site") {
        sendJson(response, 403, { error: "origin_rejected" });
        return;
      }
      proxy(request, response, config, route, url);
    } catch {
      if (!response.headersSent && !response.destroyed) sendJson(response, 500, { error: "service_unavailable" });
      else response.destroy();
    }
  });
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  try {
    const config = readVoiceComicWebConfig();
    const server = createVoiceComicWebServer(config);
    server.listen(config.port, config.host, () => {
      console.log(`音声漫画网页 App 已监听 ${config.host}:${config.port}`);
    });
  } catch (error) {
    console.error(`无法启动音声漫画网页 App：${error.message}`);
    process.exitCode = 1;
  }
}
