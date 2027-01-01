import { useEffect, useRef, useState } from "react";
import type { RouteChange, RouteMode, RouteService, RouteStatus } from "../../shared/serviceRoutes";
import { normalizeKikoeruBaseUrl } from "../../shared/kikoeruProvider";
import { hasHttpScheme, serviceAddress } from "./ServiceAddress";

const names = { kikoeru: "Kikoeru", nas: "独立下载服务", comic: "音声漫画" } as const;
const add = "new";

function message(error: unknown) {
  return error instanceof Error ? error.message.replace(/^KIKOERU_ERROR:[^:]+:/, "") : "无法读取线路，请重试。";
}

// A route change must not run the normal connect flow. That would replace
// the library root, reset the reading cursor and detach the active player.
export function ServiceRoutes({ service, primary, disabled }: {
  service: RouteService;
  primary: string;
  disabled?: boolean;
}) {
  const api = window.dlsitePlayer?.routes;
  const [info, setInfo] = useState<RouteStatus>();
  const [error, setError] = useState("");
  const [connectionError, setConnectionError] = useState("");
  const [editing, setEditing] = useState(false);
  const [mode, setMode] = useState<RouteMode>("auto");
  const [choice, setChoice] = useState("");
  const [address, setAddress] = useState("");
  const resolved = serviceAddress(address, service === "nas" ? "NAS" : names[service]);
  const [pending, setPending] = useState<"save" | "check" | null>(null);
  const password = useRef<HTMLInputElement>(null);
  const revision = useRef(0);
  const busy = disabled || pending !== null;
  const name = service === "comic" ? "远程音声漫画" : names[service];

  useEffect(() => {
    if (!api || !primary) return;
    const read = async (check: boolean) => {
      const id = ++revision.current;
      try {
        const source = { service, primary };
        const next = await api.get(source);
        if (id !== revision.current) return;
        setInfo(next);
        if (next.active) setConnectionError("");
        if (check && next.alternate && !next.active && navigator.onLine) {
          const checked = await api.check(source);
          if (id === revision.current) { setInfo(checked); setConnectionError(""); }
        }
      } catch (cause) {
        if (id === revision.current) setConnectionError(message(cause));
      }
    };
    const stop = api.onChange(changed => {
      if (changed === service || changed === null) void read(changed === null && !document.hidden);
    });
    void read(true);
    return () => { revision.current++; stop(); };
  }, [api, primary, service]);

  if (!api || !primary) return null;

  const edit = () => {
    if (!info || busy) return;
    setError("");
    setMode(info.mode);
    setChoice(info.alternate || (info.choices.length ? "" : add));
    setAddress("");
    setEditing(true);
  };
  const check = async () => {
    const id = ++revision.current;
    setPending("check");
    setConnectionError("");
    try {
      const checked = await api.check({ service, primary });
      if (id === revision.current) setInfo(checked);
    } catch (cause) {
      if (id === revision.current) {
        setInfo(current => current && { ...current, active: null });
        setConnectionError(message(cause));
      }
    } finally { setPending(null); }
  };
  const save = async () => {
    if (!info || busy) return;
    setError("");
    setPending("save");
    try {
      const kikoeru = service === "kikoeru";
      if (choice === add && !hasHttpScheme(resolved)) throw new Error("请填写有效的备用地址。");
      const alternate = choice !== add ? choice : kikoeru ? normalizeKikoeruBaseUrl(resolved) : resolved;
      const change: RouteChange = { service, primary, alternate, mode: alternate ? mode : "auto" };
      if (choice === add && password.current) {
        const secret = password.current.value;
        if (!secret) throw new Error(kikoeru ? "请填写备用地址的密码。" : service === "nas" ? "请填写备用地址的 API 令牌。" : "请填写备用地址的密钥。");
        if (kikoeru) {
          change.username = info.username!;
          change.password = secret;
        } else change.token = secret;
      }
      const saved = await api.save(change);
      ++revision.current;
      setInfo(saved);
      setEditing(false);
      setAddress("");
      setConnectionError("");
      if (saved.alternate) await check();
    } catch (cause) {
      setError(message(cause));
    } finally { setPending(null); }
  };
  const options = new Set(info?.choices);
  if (info?.alternate) options.add(info.alternate);
  const automatic = info?.mode === "auto" && info.alternate;
  return <div className="settings-routes" role="group" aria-label={name + "线路"}>
    <div className="settings-route-summary">
      <div className="settings-field-hint" aria-live="polite">
        {info && <strong>{automatic ? "自动 · 局域网优先" : info.alternate ? "手动线路" : "单条线路"}</strong>}
        {pending === "check" ? "正在检测…" : connectionError ? "连接未确认" : info?.active
          ? (info.local ? "局域网" : "远程") + " · " + info.active
          : info ? (info.alternate ? "等待连接" : "尚未设置备用地址") : "正在读取线路…"}
      </div>
      {!editing && <>
        {(info?.alternate || connectionError) && <button type="button" className="settings-secondary-button"
          disabled={busy} onClick={() => void check()}>检测线路</button>}
        {info && <button type="button" className="settings-secondary-button" disabled={busy}
          onClick={edit}>{info.alternate ? "线路设置" : "添加备用线路"}</button>}
      </>}
    </div>
    {editing && info && <>
      <div className="settings-field-grid">
        <label>备用线路
          <select value={choice} disabled={busy} onChange={event => {
            setChoice(event.target.value); setAddress(""); setError("");
          }}>
            <option value="">不使用备用线路</option>
            {Array.from(options, url => <option key={url} value={url}>{url}</option>)}
            <option value={add}>添加新地址</option>
          </select>
        </label>
        <label>选线方式
          <select value={choice ? mode : "primary"} disabled={busy || !choice}
            onChange={event => setMode(event.target.value as RouteMode)}>
            <option value="auto">自动 · 局域网优先</option>
            <option value="primary">仅使用主地址</option>
            <option value="alternate">仅使用备用地址</option>
          </select>
        </label>
      </div>
      {choice === add && <div className="settings-field-grid">
        <label>备用地址
          <input type="text" inputMode="url" value={address} maxLength={2048} autoCapitalize="none"
            autoComplete="off" spellCheck={false} placeholder="IP、域名或完整服务地址"
            disabled={busy} onChange={event => { setAddress(event.target.value); setError(""); }}
            onBlur={() => setAddress(resolved)} />
        </label>
        {(service !== "kikoeru" || info.username) && <label>
          {service === "kikoeru" ? "备用地址密码 · " + info.username : service === "nas" ? "备用地址 API 令牌" : "备用地址访问密钥"}
          <input type="password" ref={password} key={resolved} autoComplete="off" disabled={busy}
            maxLength={service === "comic" ? 256 : 4096} onChange={() => setError("")} />
        </label>}
      </div>}
      <p className="settings-field-hint"><span aria-live="polite">{choice === add && resolved !== address.trim()
        ? `将连接 ${resolved}` : `主地址为 ${primary}`}</span>。请只关联同一{service === "nas" ? "下载服务" : "资料库"}的地址。
        {choice && mode === "auto" && "局域网不可用时自动改走另一条线路，恢复后优先直连。"}</p>
      <div className="settings-card-footer">
        <button type="button" className="settings-save-button" disabled={busy || (choice === add && !address.trim())}
          onClick={() => void save()}>{pending === "save" ? "正在保存…" : "保存线路"}</button>
        <button type="button" className="settings-secondary-button" disabled={busy}
          onClick={() => { setEditing(false); setError(""); }}>取消</button>
      </div>
    </>}
    {error && <p className="settings-error" role="alert">{error}</p>}
    {!editing && connectionError && <p className="settings-error" role="alert">{connectionError}</p>}
  </div>;
}
