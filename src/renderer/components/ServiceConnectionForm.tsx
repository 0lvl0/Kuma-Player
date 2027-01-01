import { useState, type FormEvent, type ReactNode } from "react";
import { hasHttpScheme, ServiceAddress, serviceAddress, ServiceHelp } from "./ServiceAddress";
import { ServiceRoutes } from "./ServiceRoutes";
import { ConnectionPicker } from "./ConnectionPicker";

interface ServiceConnectionProps {
  service: "NAS" | "音声漫画";
  heading: ReactNode;
  settings: { serviceUrl: string; otherServiceUrls?: string[]; hasToken?: boolean };
  onSetup: (input: { serviceUrl: string; token?: string }) => Promise<void>;
  disabled?: boolean;
  kikoeru?: string;
  startAdding?: boolean;
  enableOnSave?: boolean;
  inactive?: boolean;
  onEdit?: () => void;
  onCancel?: () => void;
  children?: ReactNode;
}

function addressKey(value: string) {
  try { return new URL(value.trim()).href.replace(/\/+$/, ""); } catch { return ""; }
}

export function ServiceConnectionForm({ service, heading, settings, onSetup, disabled, onEdit, children, kikoeru,
  startAdding, enableOnSave, inactive, onCancel }: ServiceConnectionProps) {
  const [draft, setDraft] = useState<string | null>(startAdding && !settings.serviceUrl ? "" : null);
  const [address, setAddress] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const [failedUrl, setFailedUrl] = useState("");
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const nas = service === "NAS";
  const credential = nas ? "令牌" : "密钥";
  const comicDialog = !nas && !!onCancel;
  const name = nas ? "下载服务" : "远程音声漫画连接";
  const saveLabel = comicDialog ? (draft ? "保存并连接" : "连接服务")
    : enableOnSave ? "验证并启用" : nas ? "保存下载设置" : "保存并连接远程音声漫画";
  const busy = saving || disabled;
  const urls = [settings.serviceUrl, ...(settings.otherServiceUrls ?? [])].filter(Boolean);
  const resolved = serviceAddress(address, service);
  const sameAddress = Boolean(draft && addressKey(resolved) === draft);
  const reuseToken = sameAddress && (draft !== settings.serviceUrl || settings.hasToken !== false);
  const canRemove = nas && !inactive && draft && draft === settings.serviceUrl;

  function edit(url: string | null) {
    setDraft(url);
    setAddress(url ?? "");
    setError("");
    setFailedUrl("");
    setSaved(false);
    setConfirmRemoval(false);
    onEdit?.();
  }

  async function connect(serviceUrl: string, token?: string) {
    if (busy) return;
    setSaving(true);
    setError("");
    setSaved(false);
    setFailedUrl("");
    try {
      await onSetup({ serviceUrl, ...(token ? { token } : {}) });
      setDraft(null);
      setAddress("");
      setConfirmRemoval(false);
      setSaved(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : `连接失败，请检查地址和${credential}后重试。`);
      if (draft === null) setFailedUrl(serviceUrl);
    } finally {
      setSaving(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || draft === null || !address.trim() || confirmRemoval) return;
    setAddress(resolved);
    if (!hasHttpScheme(resolved)) {
      setError("请填写有效的服务地址。");
      return;
    }
    if (!sameAddress && urls.includes(addressKey(resolved))) {
      setError("该地址已保存，请从下拉菜单选择后编辑。");
      return;
    }
    const token = String(new FormData(event.currentTarget).get("token") ?? "").trim();
    if (!reuseToken && !token) {
      setError(nas ? "请填写新服务的 API 令牌。" : "请填写新服务的访问密钥。");
      return;
    }
    void connect(resolved, token);
  }

  return (
    <form className="settings-section" aria-label={nas ? "下载服务连接设置" : name}
      aria-busy={saving} data-inactive={inactive || undefined} onSubmit={handleSubmit}>
      {(!comicDialog || heading != null || draft === null) && <div className="settings-connection-row">
        {heading}
        {draft === null ? <ConnectionPicker name={name} current={settings.serviceUrl} disabled={Boolean(busy)}
          options={urls.map(url => ({ url }))} onEdit={edit} onSelect={url => void connect(url)}>
          {children}
        </ConnectionPicker> : !comicDialog && <span className="settings-field-hint">{draft ? "编辑连接" : "添加连接"}</span>}
      </div>}
      {draft === null && !inactive && settings.serviceUrl && <ServiceRoutes key={settings.serviceUrl} primary={settings.serviceUrl}
        service={nas ? "nas" : "comic"} disabled={busy} />}
      {draft !== null && <>
        <div className="settings-field-grid">
          <ServiceAddress service={service} value={address} autoFocus compact={comicDialog} disabled={busy || confirmRemoval}
            kikoeru={kikoeru} onChange={value => { setAddress(value); setError(""); }} />
          <label>
            <span>{nas ? "下载服务 API 令牌" : comicDialog ? "访问密钥" : "远程音声漫画访问密钥"}</span>
            <input key={resolved} name="token" type="password" maxLength={nas ? 4096 : 256}
              placeholder={reuseToken ? (nas ? "令牌已安全保存，留空可继续使用" : "留空沿用已保存的密钥")
                : nas ? "输入下载服务的 API 令牌" : "输入访问密钥"}
              disabled={busy || confirmRemoval} required={!reuseToken} autoComplete="off" onChange={() => setError("")} />
          </label>
        </div>
        {!comicDialog && <ServiceHelp service={service} />}
        {draft && !sameAddress && <p className="settings-field-hint">更换地址会另存为新连接，原{credential}不会发送到新地址。</p>}
        <div className="settings-card-footer">
          {confirmRemoval ? <>
            <span className="settings-field-hint">移除本机保存的地址和令牌？下载服务上的任务不受影响。</span>
            <button type="button" className="settings-secondary-button" disabled={busy}
              onClick={() => void connect("")}>确认移除</button>
          </> : <button type="submit" className="settings-save-button" disabled={busy || !address.trim()}>
            {saving ? "正在连接…" : saveLabel}
          </button>}
          <button type="button" className="settings-secondary-button" disabled={busy}
            onClick={() => confirmRemoval ? setConfirmRemoval(false) : comicDialog ? onCancel() : edit(null)}>取消</button>
          {canRemove && !confirmRemoval && <button type="button" className="settings-secondary-button settings-remove"
            disabled={busy} onClick={() => setConfirmRemoval(true)}>移除连接</button>}
        </div>
      </>}
      {saving && draft === null && <p className="settings-field-hint" role="status">正在切换连接…</p>}
      {error && <p className="settings-error" role="alert">{failedUrl && `无法切换到 ${failedUrl}。`}{error}</p>}
      {failedUrl && <button type="button" className="settings-secondary-button" onClick={() => edit(failedUrl)}>编辑未连上的配置</button>}
      {saved && <p className="settings-connection-feedback" role="status">{!nas ? "连接设置已保存。"
        : settings.serviceUrl ? "下载设置已保存。" : "已移除下载服务连接。"}</p>}
    </form>
  );
}
