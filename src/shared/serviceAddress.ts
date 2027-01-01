/** Match the core's NAS and Kikoeru policy on a URL's canonical hostname. */
export function isPrivateHttpHost(hostname: string): boolean {
  // URL.hostname includes brackets. A ULA's first 16 bits are fc00–fdff,
  // so a shortened group such as [fd::1] (00fd) must not match.
  if (hostname.startsWith("[")) return hostname === "[::1]" || /^\[f[cd][\da-f]{2}:/i.test(hostname);
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some(n => !/^(0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255)) return false;
  const [first, second] = parts.map(Number);
  return first === 127 || first === 10 || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168) || (first === 100 && second >= 64 && second <= 127);
}
