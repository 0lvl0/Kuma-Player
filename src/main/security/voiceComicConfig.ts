import { isIP } from "node:net";
import { isPrivateHttpHost } from "../../shared/serviceAddress.js";

/** Unencrypted HTTP is intended for user-selected LAN, loopback and private VPN services. */
function isLocalHost(hostname: string): boolean {
  if (isPrivateHttpHost(hostname)) return true;
  if (hostname.startsWith("[")) return /^\[fe[89ab][\da-f]:/i.test(hostname);
  if (isIP(hostname) === 4) return hostname.startsWith("169.254.");
  return /^[a-z0-9-]+$/i.test(hostname) || /\.(?:localhost|local|lan|home\.arpa)$/i.test(hostname);
}

export function normalizeVoiceComicServiceUrl(input: string): string {
  try {
    const value = input.trim();
    if (value.length > 2048 || /[\s\\?#\u0000-\u001f]/.test(value) || !/^https?:\/\//i.test(value)) throw new Error();
    const url = new URL(value);
    if (!url.hostname || url.username || url.password || (url.protocol === "http:" && !isLocalHost(url.hostname))) throw new Error();
    return url.href.replace(/\/+$/, "");
  } catch {
    throw new Error("请填写 HTTPS 服务地址，或局域网 HTTP 地址。地址不能包含账户、密码、查询参数或片段。");
  }
}
