import type { NasDownloadStatus } from "../../shared/nasDownload";
import { isPrivateHttpHost } from "../../shared/serviceAddress";

type Service = "NAS" | "音声漫画";
const ports = { NAS: 8092, 音声漫画: 8080 };

function lanIp(host: string) {
  return isPrivateHttpHost(host) && !host.startsWith("127.") && host !== "[::1]";
}

// Do not pass unexpanded input to older host:port parsers. They can
// interpret a partial address such as 10.1 as a different, complete IP.
export function hasHttpScheme(address: string) {
  return /^https?:\/\//i.test(address);
}

// Expand only a user-entered address. Saved connections and explicit URLs
// still go through the service's normal transport and credential checks.
export function serviceAddress(input: string, service: Service | "Kikoeru" | "ASMR.ONE") {
  const raw = input.trim();
  if (!raw || raw.includes("://") || /[\\?#\r\n\t]/.test(raw)) return raw;
  const authority = raw.split("/", 1)[0];
  const match = /^(\[[\da-f:.]+\]|[^:@\[\]\s]+)(?::(\d{1,5}))?$/i.exec(authority);
  if (!match || Number(match[2]) === 0) return raw;
  let host: string;
  try { host = new URL(`https://${raw}`).hostname; } catch { return raw; }
  // URL accepts abbreviated and octal IPv4. Never guess an incomplete address.
  if (/^[\d.]+$/.test(host) && host !== match[1]) return raw;
  if ((service === "NAS" || service === "音声漫画") && lanIp(host) && !match[2] && raw.replace(/\/+$/, "") === authority) {
    return `http://${host}:${ports[service]}`;
  }
  const secure = service === "ASMR.ONE" || !isPrivateHttpHost(host) || Number(match[2]) === 443;
  return `${secure ? "https" : "http"}://${raw.replaceAll(" ", "%20")}`;
}

function suggestedHost(kikoeru?: string) {
  if (!kikoeru) return "";
  try {
    const url = new URL(kikoeru);
    return url.protocol === "http:" && lanIp(url.hostname) ? url.hostname : "";
  } catch { return ""; }
}

export function ServiceAddress({ service, value, onChange, kikoeru, disabled, autoFocus, allowClear, compact }: {
  service: Service;
  value: string;
  onChange: (value: string) => void;
  kikoeru?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  allowClear?: boolean;
  compact?: boolean;
}) {
  const url = serviceAddress(value, service);
  const host = !value && suggestedHost(kikoeru);
  return <div className="settings-section">
    <label>
      <span>{compact ? "服务地址" : service === "NAS" ? "下载服务地址" : "远程音声漫画服务地址"}</span>
      <input name="serviceUrl" type="text" inputMode="url" value={value} maxLength={2048} autoFocus={autoFocus}
        placeholder={compact ? `192.168.1.10:${ports[service]}` : `192.168.1.10:${ports[service]} 或 media.example.com`}
        disabled={disabled} autoCapitalize="none" autoComplete="off" spellCheck={false}
        required={!allowClear} onChange={event => onChange(event.target.value)}
        onBlur={() => { if (value !== url) onChange(url); }} />
    </label>
    {host && <button type="button" className="settings-secondary-button" disabled={disabled}
      onClick={() => onChange(serviceAddress(host, service))}>使用同一台主机 · {host}:{ports[service]}</button>}
    {(!compact || url !== value.trim()) && <span className="settings-field-hint" aria-live="polite">
      {url !== value.trim() ? `将连接 ${url}` : `域名默认使用 HTTPS。只填局域网 IP 时使用 HTTP 和端口 ${ports[service]}。`}
    </span>}
  </div>;
}

export function ServiceHelp({ service }: { service: Service | "Kikoeru" }) {
  return <details className="settings-field-hint">
    <summary style={{ cursor: "pointer", color: "var(--fs-accent)" }}>
      {service === "Kikoeru" ? "在哪里找到服务器地址？" : service === "NAS" ? "在哪里找到地址和令牌？" : "在哪里找到地址和密钥？"}
    </summary>
    {service === "Kikoeru" ? "在浏览器中打开自建 Kikoeru 首页，复制地址栏中的服务地址。直连 Docker 时请填写映射左侧的宿主机端口，例如 12345:8888 中的 12345。首次建库需要管理员在服务端扫描音声目录。"
      : service === "NAS" ? "请向管理员索取独立下载服务的地址和 API 令牌。自行部署时，在下载服务中配置作品目录和 Kikoeru 扫描账号。Docker 模板的令牌在 deploy/nas-download/private/downloader/api-token。"
      : "请向管理员索取远程音声漫画的服务地址和访问密钥。本机服务启动后会显示地址和密钥文件位置。使用 Docker 模板时，密钥文件在容器内的 /data/api-token。"}
  </details>;
}

export function nasNextStep(status: NasDownloadStatus) {
  if (status.native) return "现在可以打开 ASMR.ONE 作品详情，选择「下载 → 保存到资源库」。";
  if (!status.libraryWritable) return "请检查下载服务对作品目录的写入权限。";
  if (status.freeBytes === 0) return "请检查作品目录所在磁盘的剩余空间。";
  if (status.proxyConfigured && !status.proxyOnline) return "请检查下载服务的代理地址和网络。";
  if (!status.sourceOnline) return "请检查下载服务能否访问 ASMR.ONE。";
  if (!status.kikoeruOnline) return "请检查下载服务中的 Kikoeru 地址和扫描账号。";
  return "现在可以打开 ASMR.ONE 作品详情，选择「下载 → 保存到资源库」。";
}
