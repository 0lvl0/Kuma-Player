import type { NasDownloadStatus } from "../../shared/nasDownload";

type Service = "NAS" | "音声漫画";
const ports = { NAS: 8092, 音声漫画: 8080 };

function lanIp(value: string) {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some(n => !/^(0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255)) return false;
  const [a, b] = parts.map(Number);
  return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 100 && b >= 64 && b <= 127);
}

// Only expand a literal LAN IP. Explicit URLs, including reverse proxy paths,
// go through the service's own validation without rewriting their protocol.
export function serviceAddress(input: string, service: Service) {
  const raw = input.trim();
  const match = /^([\d.]+)(?::([1-9]\d{0,4}))?$/.exec(raw);
  return match && lanIp(match[1]) ? `http://${match[1]}:${match[2] ?? ports[service]}` : raw;
}

function suggestedHost(kikoeru?: string) {
  if (!kikoeru) return "";
  try {
    const url = new URL(kikoeru);
    return url.protocol === "http:" && lanIp(url.hostname) ? url.hostname : "";
  } catch { return ""; }
}

export function ServiceAddress({ service, value, onChange, kikoeru, disabled, autoFocus, allowClear }: {
  service: Service;
  value: string;
  onChange: (value: string) => void;
  kikoeru?: string;
  disabled?: boolean;
  autoFocus?: boolean;
  allowClear?: boolean;
}) {
  const url = serviceAddress(value, service);
  const host = !value && suggestedHost(kikoeru);
  return <div className="settings-section">
    <label>
      <span>{service === "NAS" ? "NAS 下载服务地址" : "音声漫画服务地址"}</span>
      <input name="serviceUrl" type="text" inputMode="url" value={value} maxLength={2048} autoFocus={autoFocus}
        placeholder={`192.168.1.10:${ports[service]} 或 HTTPS 地址`}
        disabled={disabled} autoCapitalize="none" autoComplete="off" spellCheck={false}
        required={!allowClear} onChange={event => onChange(event.target.value)} />
    </label>
    {host && <button type="button" className="settings-secondary-button" disabled={disabled}
      onClick={() => onChange(serviceAddress(host, service))}>使用同一台 NAS · {host}:{ports[service]}</button>}
    {url !== value.trim() ? <span className="settings-field-hint" aria-live="polite">将连接 {url}</span>
      : !value && <span className="settings-field-hint">只填局域网 IP 时使用端口 {ports[service]}。其他端口请填 IP:端口。</span>}
  </div>;
}

export function ServiceHelp({ service }: { service: Service | "Kikoeru" }) {
  return <details className="settings-field-hint">
    <summary style={{ cursor: "pointer", color: "var(--fs-accent)" }}>
      {service === "Kikoeru" ? "在哪里找到服务器地址？" : "在哪里找到地址和密钥？"}
    </summary>
    {service === "Kikoeru" ? "在浏览器中打开自建 Kikoeru 首页，复制地址栏中的服务地址。首次建库需要管理员在服务端扫描音声目录。"
      : service === "NAS" ? "请向管理员索取下载服务地址和 API 令牌。自行部署时，先在 NAS 上配置下载目录和 Kikoeru 扫描账号。项目模板的令牌在 deploy/nas-download/private/downloader/api-token。"
      : "请向管理员索取漫画服务地址和访问密钥。自行部署时，先将漫画目录挂载到漫画服务。项目模板首次启动后会在容器内生成 /data/api-token。"}
  </details>;
}

export function nasNextStep(status: NasDownloadStatus) {
  if (!status.libraryWritable) return "请检查下载服务对作品目录的写入权限。";
  if (status.freeBytes === 0) return "请检查 NAS 的剩余空间。";
  if (status.proxyConfigured && !status.proxyOnline) return "请检查下载服务的代理地址和网络。";
  if (!status.sourceOnline) return "请检查 NAS 能否访问 ASMR.ONE。";
  if (!status.kikoeruOnline) return "请检查下载服务中的 Kikoeru 地址和扫描账号。";
  return "现在可以打开 ASMR.ONE 作品详情，选择「保存到 NAS」。";
}
