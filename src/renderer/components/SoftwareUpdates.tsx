import { ArrowsClockwise, ArrowSquareOut } from "@phosphor-icons/react";
import { useContext, useEffect, useRef, useState, useSyncExternalStore, type ContextType, type ReactNode } from "react";
import { AppUpdateContext } from "../hooks/useAppUpdates";
import "./software-updates.css";

export function SoftwareUpdates({ versionLabel }: { versionLabel: string }) {
  const updates = useContext(AppUpdateContext);
  const version = versionLabel && <footer className="settings-version" data-context-menu="版本信息"
    data-context-copy={versionLabel} data-context-copy-label="复制版本信息">{versionLabel}</footer>;
  if (updates) return <UpdateCard updates={updates} version={version} />;
  return window.dlsitePlayer?.isTauri ? <ManualUpdates version={version} /> : version;
}

type Updates = NonNullable<ContextType<typeof AppUpdateContext>>;

function UpdateTitle({ version }: { version: ReactNode }) {
  return <div className="updates-title">
    <h2 className="settings-card-title" id="updates-heading"><ArrowsClockwise size={20} weight="duotone" aria-hidden="true" />软件更新</h2>
    {version}
  </div>;
}

const releasesUrl = "https://github.com/0lvl0/Kuma-Player/releases";

function ReleasesLink() {
  const [failed, setFailed] = useState(false);
  const { openReleases } = window.dlsitePlayer;
  return <>
    <a className="updates-link" href={releasesUrl} target="_blank" rel="noopener noreferrer"
      onClick={event => {
        if (!openReleases) return;
        event.preventDefault();
        setFailed(false);
        void openReleases().catch(() => setFailed(true));
      }}>
      GitHub Releases <ArrowSquareOut size={17} aria-hidden="true" />
    </a>
    {failed && <p role="alert" className="settings-error">无法打开发布页，请复制链接到浏览器打开。<br />{releasesUrl}</p>}
  </>;
}

function ManualUpdates({ version }: { version: ReactNode }) {
  return (
    <section className="settings-card settings-connection-card software-updates" aria-labelledby="updates-heading">
      <div className="updates-row">
        <UpdateTitle version={version} />
        <ReleasesLink />
      </div>
      <p className="settings-field-hint">此平台不支持应用内更新，请在发布页查看可用的安装包和安装说明。</p>
    </section>
  );
}

function CodeInput({ updates, replacing, saving }: { updates: Updates; replacing: boolean; saving: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const [filled, setFilled] = useState(false);
  async function save() {
    const field = input.current;
    if (!field || !field.value.trim() || saving) return;
    if (await updates.check(false, field.value)) field.value = "";
  }
  return (
    <div className="updates-code">
      <div className="updates-row">
        <label>
          测试版访问码
          <input ref={input} type="password" autoComplete="off" disabled={saving}
            aria-describedby="updates-code-hint" placeholder={replacing ? "输入新访问码" : "输入测试版访问码"}
            onChange={event => setFilled(Boolean(event.currentTarget.value.trim()))}
            onKeyDown={event => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
                event.preventDefault();
                void save();
              }
            }} />
        </label>
        <button type="button" className="settings-save-button" disabled={saving || !filled}
          onClick={() => void save()}>{saving ? "正在验证…" : "验证并保存"}</button>
        {replacing && <button type="button" className="settings-secondary-button" disabled={saving}
          onClick={() => updates.editCode(false)}>取消</button>}
      </div>
      <p className="settings-field-hint" role="status" id="updates-code-hint">
        {saving ? "正在验证访问码并检查更新…" : filled ? "尚未保存。点「验证并保存」或按回车。"
          : replacing ? "新访问码验证成功后才会替换原访问码。" : "只需在本机验证一次。保存后会自动检查测试版更新。"}
      </p>
    </div>
  );
}

function UpdateCard({ updates, version }: { updates: Updates; version: ReactNode }) {
  const { automatic, channel, busy, checked, release, ready, androidPrompt, progress, restart, error, access, historical, retained, probing } =
    useSyncExternalStore(updates.subscribe, updates.read);
  const { android, manual } = updates;
  const beta = channel === "beta";
  const canCheck = !beta || access === "saved";
  useEffect(() => () => updates.editCode(false), [updates]);
  const downloading = busy === "downloading";
  const progressLabel = progress?.total
    ? Math.min(100, Math.floor(progress.downloaded * 100 / progress.total)) + "%"
    : progress ? (progress.downloaded / (1024 * 1024)).toFixed(1) + " MB" : "";
  const status = busy === "checking" ? "正在检查更新…"
    : busy === "cancelling" ? "正在取消下载…"
    : android && busy === "installing" ? "正在核对 APK 并打开系统安装器…"
    : android && downloading ? "正在下载 APK，校验通过后将打开系统安装器。"
    : android && ready && error ? ""
    : android && ready && androidPrompt === "permission" ? "请在系统设置中允许 Kuma Player 安装应用，然后返回这里点「继续安装」。"
    : android && ready && androidPrompt === "opened" ? "请在系统安装器中确认更新。若已取消，可再次点「继续安装」。"
    : android && ready ? "APK 已下载并通过校验，可继续安装。"
    : busy === "installing" ? "正在保存播放位置并安装，完成后会自动重启。"
    : downloading ? (restart ? "下载和验证完成后将保存播放位置并重启。" : "正在下载，完成后可以稍后安装。")
    : ready && retained ? "更新包已验证并缓存在本机，最多保留 7 天。重开后会先核对版本和签名。"
    : ready ? "更新包已验证，但本机缓存不可用。请在退出应用前完成安装，否则需重新下载。"
    : probing ? "正在后台检查更新，可随时切换渠道。"
    : historical && retained ? "上次已下载，继续前会核对版本及本机缓存。缓存最多保留 7 天。"
    : historical ? "这是上次检查的结果，继续前会重新确认版本。"
    : release && manual ? ""
    : release && android ? "在应用内下载 APK 并校验，安装需在系统中确认。"
    : release ? "安装前会保存播放位置。如遇系统安全提示，请先核对来源和版本。"
    : checked && manual ? (beta ? "测试版暂无更新。" : "正式版暂无更新。")
    : checked ? (beta ? "测试版暂无更新。" : "正式版暂无更新。测试版本请切换到「测试版」查看。")
    : "";

  return (
    <section className="settings-card settings-connection-card software-updates" aria-labelledby="updates-heading">
      <div className="updates-row">
        <UpdateTitle version={version} />
        {canCheck && (!ready || android) && <button className="settings-secondary-button" type="button" disabled={!!busy}
          onClick={() => void updates.check()}>检查更新</button>}
      </div>
      <div className="updates-row">
        <label className="settings-inline-field">
          <span>更新渠道</span>
          <select disabled={!!busy && busy !== "checking"} value={channel}
            onChange={event => updates.setChannel(event.target.value === "beta" ? "beta" : "stable")}>
            <option value="stable">正式版</option>
            <option value="beta">测试版</option>
          </select>
        </label>
        <label className="settings-toggle-field">
          <span>自动检查更新</span>
          <input type="checkbox" role="switch" className="visually-hidden" checked={automatic}
            disabled={busy === "installing"} onChange={event => updates.setAutomatic(event.target.checked)} />
          <span className="settings-toggle-state" aria-hidden="true" />
        </label>
      </div>
      {beta && (access === "loading" ? <p role="status" className="settings-field-hint">正在读取访问码状态…</p>
        : access === "saved" ? <div className="updates-row">
          <span role="status" className="settings-connection-feedback">测试版访问码已保存到本机</span>
          {!ready && <button type="button" className="settings-secondary-button" disabled={!!busy}
            onClick={() => updates.editCode(true)}>更换访问码</button>}
        </div>
        : <CodeInput updates={updates} replacing={access === "editing"} saving={busy === "saving"} />)}
      {canCheck && release && <div className="updates-notes" aria-live="polite">
        {manual && !historical && <span className="updates-available">有新版本</span>}
        <strong>{channel === "beta" ? "测试版" : "正式版"} {release.version} · Build {release.build}</strong>
        {release.notes && <p>{release.notes}</p>}
      </div>}
      {canCheck && status && <p role="status" className="settings-field-hint">{status}</p>}
      {error && <p role="alert" className="settings-error">{error}</p>}
      {canCheck && release && beta && !busy &&
        <p className="settings-field-hint">浏览器如需登录，用户名为 kuma，密码为测试版访问码。</p>}
      {downloading && <div className="updates-row updates-progress">
        <progress aria-label="下载更新" max={progress?.total || undefined}
          value={progress?.total ? progress.downloaded : undefined} />
        <span>{progressLabel}</span>
        <button type="button" className="settings-secondary-button" onClick={() => void updates.cancel()}>取消下载</button>
      </div>}
      {canCheck && release && (!busy || busy === "opening") && <div className="updates-row updates-actions">
        <button type="button" className={manual ? "settings-save-button" : "settings-secondary-button"}
          disabled={!!busy} onClick={() => void updates.open()}>
          <ArrowSquareOut size={17} aria-hidden="true" />{manual ? "前往下载页" : "手动下载"}
        </button>
        {!manual && !android && !ready && !retained && <button type="button" className="settings-secondary-button" disabled={!!busy}
          onClick={() => void updates.download(false)}>仅下载</button>}
        {!manual && <button type="button" className="settings-save-button" disabled={!!busy}
          onClick={() => void (ready ? updates.install() : updates.download(true))}>
          {android ? (ready ? "继续安装" : "下载并安装")
            : ready ? "重启并安装" : retained ? "核对并重启安装" : "更新并重启"}
        </button>}
      </div>}
      {manual && <div className="updates-sideload">
        <p className="settings-field-hint">下载 IPA 后，沿用原 Apple 账户和应用标识，自签名后侧载安装。</p>
        <ReleasesLink />
      </div>}
    </section>
  );
}
