import { isIP } from "node:net";

/** Unencrypted HTTP is intended for user-selected LAN, loopback and private VPN services. */
function isLocalHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) === 6) return host === "::1" || /^(?:f[cd]|fe[89ab])/i.test(host);
  if (isIP(host) === 4) {
    const [first, second] = host.split(".").map(Number);
    return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
      || (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127)
      || (first === 169 && second === 254);
  }
  return /^[a-z0-9-]+$/i.test(host) || /\.(?:localhost|local|lan|home\.arpa)$/i.test(host);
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
