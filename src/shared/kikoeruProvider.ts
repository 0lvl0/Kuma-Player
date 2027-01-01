import { asmrServers } from "./asmrServers.js";
import { isPrivateHttpHost } from "./serviceAddress.js";

const asmrApiHosts = new Set<string>(asmrServers.map(({ serverUrl }) => new URL(serverUrl).hostname));
const asmrMediaHosts = new Set([
  "raw.kiko-play-niptan.one",
  "fast.kiko-play-niptan.one",
  "large.kiko-play-niptan.one",
]);
const asmrWebsiteHosts = new Set([
  "asmr.one", "www.asmr.one",
  "asmr-100.com", "www.asmr-100.com",
  "asmr-200.com", "www.asmr-200.com",
  "asmr-300.com", "www.asmr-300.com",
]);

/** Identify saved accounts for editing, including old HTTP addresses. */
export function kikoeruAccountKey(value: string): string {
  const input = value.trim();
  const hostWithPort = /^(?:\[[0-9a-f:.]+\]|[a-z\d.-]+):\d+(?:\/|$)/i.test(input);
  const url = parseUrl(hostWithPort ? `http://${input}` : input);
  if (!url || !isHttpUrl(url)) throw new Error("请填写有效的 HTTP 或 HTTPS 服务地址。");
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("服务地址不能包含账号、密码、查询参数或锚点。");
  }
  if (asmrWebsiteHosts.has(url.hostname) || asmrApiHosts.has(url.hostname)) {
    return normalizeAsmrServerUrl(url.href);
  }
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/works$/, "");
  return url.href.replace(/\/$/, "");
}

export function allowsKikoeruTransport(url: URL): boolean {
  return url.protocol === "https:" || (url.protocol === "http:" && isPrivateHttpHost(url.hostname));
}

export const kikoeruTransportHint = "公网和域名地址请使用 HTTPS。Kikoeru 的 HTTP 地址只接受局域网、回环或 Tailscale 私网 IP。";

export function normalizeKikoeruBaseUrl(value: string): string {
  const base = kikoeruAccountKey(value);
  if (!allowsKikoeruTransport(new URL(base))) throw new Error(kikoeruTransportHint);
  return base;
}

/** Only known ASMR Online website addresses are translated into API roots. */
export function normalizeAsmrServerUrl(value: string): string {
  const url = parseUrl(value);
  if (!url || (!asmrWebsiteHosts.has(url.hostname) && !asmrApiHosts.has(url.hostname))) return value;
  if (!isHttpUrl(url) || url.username || url.password || url.port || url.search || url.hash
    || !/^\/(?:works\/?)?$/.test(url.pathname)) {
    throw new Error("ASMR.ONE 请填写网站或 API 根地址，不要包含账号、端口、查询参数或其他路径。");
  }
  return `https://${asmrApiHosts.has(url.hostname) ? url.hostname : "api.asmr-200.com"}`;
}

export function isAsmrServerUrl(value: string): boolean {
  const url = parseUrl(value);
  return Boolean(url && url.protocol === "https:" && !url.port && !url.username && !url.password
    && !url.search && !url.hash && url.pathname === "/" && asmrApiHosts.has(url.hostname));
}

/** Stored URLs remain usable by the server API and media cache. Only LAN image display needs the local protocol. */
export function kikoeruImageUrl(workId: string | null | undefined, source: string): string {
  const match = /^kikoeru:root-([1-9]\d*):([\w-]{1,128})$/.exec(workId ?? "");
  if (!match || !source.startsWith("http://")) return source;
  if (/^http:\/\/127\.0\.0\.1:\d+\/kuma\//.test(source)) return source;
  return `kikoeru-image://library/${match[1]}/${match[2]}?url=${encodeURIComponent(source)}`;
}

/** Resource permission is separate from authentication: CDN requests never inherit API credentials. */
export function isAllowedKikoeruResourceUrl(serverUrl: string, resourceUrl: string): boolean {
  const server = parseUrl(serverUrl);
  const resource = parseUrl(resourceUrl);
  if (!server || !resource || !allowsKikoeruTransport(server) || !isHttpUrl(resource)
    || server.username || server.password || resource.username || resource.password) return false;
  if (resource.origin === server.origin) return true;
  return isAsmrServerUrl(serverUrl) && resource.protocol === "https:" && !resource.port
    && (asmrApiHosts.has(resource.hostname) || asmrMediaHosts.has(resource.hostname));
}

function parseUrl(value: string): URL | null {
  try { return new URL(value); } catch { return null; }
}

function isHttpUrl(value: URL): boolean {
  return value.protocol === "http:" || value.protocol === "https:";
}
