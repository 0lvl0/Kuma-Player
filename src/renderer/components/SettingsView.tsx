import { librarySizes, readPageSize, savePageSize } from "../hooks/useLibraryPageSize";
import {
  Pulse,
  ArrowsClockwise,
  CaretLeft,
  CaretRight,
  CheckCircle,
  HardDrive,
  Database,
  FilmStrip,
  Folder,
  Headphones,
  SlidersHorizontal,
  Trash,
  Waveform,
  WindowsLogo,
} from "@phosphor-icons/react";
import { DismissPane, MobilePage } from "../mobile/MobilePages";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { asmrServers, type AsmrServerLatency } from "../../shared/asmrServers";
import type { KikoeruAccountSummary } from "../../shared/kikoeru";
import { allowsKikoeruTransport, isAsmrServerUrl, kikoeruAccountKey, kikoeruTransportHint } from "../../shared/kikoeruProvider";
import type { VoiceComicConnectionSettings, VoiceComicSetupInput } from "../../shared/voiceComics";
import { api } from "../api/client";
import { AppearancePicker } from "../appearance";
import { closeToTraySettingKey, pendingTraySave, saveTrayChoice } from "../trayPreference";
import { useNumberPreference } from "../hooks/useNumberPreference";
import { MediaCacheSettings } from "./MediaCacheSettings";
import { SoftwareUpdates } from "./SoftwareUpdates";
import { PlaybackDiagnostics } from "./PlaybackDiagnostics";
import { SleepTimerSettings } from "./SleepTimerSettings";
import type { useSleepTimer } from "../hooks/useSleepTimer";
import { NasDownloadSettings } from "./NasDownloadSettings";
import { PlayerNotice } from "./PlayerNotice";
import { ServiceRoutes } from "./ServiceRoutes";
import { ConnectionPicker } from "./ConnectionPicker";
import type { SetupService } from "./RecentStart";
import { hasHttpScheme, serviceAddress, ServiceHelp } from "./ServiceAddress";
import { ServiceConnectionForm } from "./ServiceConnectionForm";
import {
  maximumPlaybackSeekSeconds,
  minimumPlaybackSeekSeconds,
  readPlaybackSeekIntervals,
  savePlaybackSeekInterval,
  type PlaybackSeekIntervals,
} from "../playbackPreferences";

/** 关闭主窗口时隐藏到系统托盘（仅 Windows 生效），保存在主进程设置表。 */
export { closeToTraySettingKey };

function accountServerKey(value: string): string | null {
  try {
    return kikoeruAccountKey(value);
  } catch {
    return null;
  }
}

interface AsmrSettingsOptions {
  asmrLatencies?: AsmrServerLatency[];
  isMeasuringAsmr?: boolean;
  asmrAutoSelect?: boolean;
  asmrPreferencePending?: boolean;
  asmrPreferenceError?: string | null;
  asmrProbeError?: string | null;
  asmrCatalogIssue?: string | null;
  onMeasureAsmr?: () => void;
  onAsmrAutoSelectChange?: (enabled: boolean) => Promise<void>;
  onSelectAsmrServer?: ConnectServer;
  deferNode?: (serverUrl: string | null) => void;
  nextNode?: string | null;
}

type ConnectServer = (serverUrl: string, credentials?: { username: string; password: string }) => Promise<void>;

interface KikoeruVisibility {
  showKikoeru?: boolean;
  onKikoeruVisibilityChange?: (visible: boolean) => void;
}

export type MobileSettingsSection = "asmr" | SetupService | "nas" | "cache" | "diagnostics";

interface SettingsViewProps extends AsmrSettingsOptions, KikoeruVisibility {
  sleepTimer?: ReturnType<typeof useSleepTimer>;
  mobileSection?: MobileSettingsSection;
  downloadJob?: string;
  onMobileSectionChange?: (section?: MobileSettingsSection) => void;
  showLocalLibrary?: boolean;
  onLocalLibraryVisibilityChange?: (visible: boolean) => void;
  kikoeruServerUrl?: string;
  kikoeruRootId?: number;
  kikoeruAccounts?: KikoeruAccountSummary[];
  isConnectingKikoeru?: boolean;
  kikoeruConnectionError?: string | null;
  asmrServerUrl?: string;
  isConnectingAsmr?: boolean;
  asmrConnectionError?: string | null;
  focusServer?: "asmr" | SetupService;
  onConnectKikoeru?: ConnectServer;
  onRemoveKikoeru?: (serverUrl: string) => Promise<void>;
  voiceComicConnection?: VoiceComicConnectionSettings;
  voiceComicEnabled?: boolean;
  voiceComicPreferencePending?: boolean;
  voiceComicPreferenceError?: string | null;
  onToggleVoiceComic?: (enabled: boolean, onSaved: () => void) => void;
  onSetupVoiceComic?: (input: VoiceComicSetupInput) => Promise<void>;
  onOpenComics?: () => void;
  localComicsBusy?: boolean;
  localComicRootCount?: number;
  onBackgroundSaveError?: (message: string) => void;
  playbackSeekIntervals?: PlaybackSeekIntervals;
  onPlaybackSeekIntervalsChange?: (intervals: PlaybackSeekIntervals) => void;
}

interface ServerSettingsProps extends KikoeruVisibility {
  savedServerUrl: string;
  accounts: KikoeruAccountSummary[];
  isConnecting: boolean;
  connectionError: string | null;
  onConnect: ConnectServer;
  onRemove?: SettingsViewProps["onRemoveKikoeru"];
  focusAccount: boolean;
  asmrOptions?: AsmrSettingsOptions;
  onSaved?: () => void;
}

function ServerSettings({
  savedServerUrl,
  accounts,
  isConnecting,
  connectionError: remoteConnectionError,
  onConnect,
  onRemove,
  focusAccount,
  asmrOptions,
  onSaved,
  showKikoeru = true,
  onKikoeruVisibilityChange,
}: ServerSettingsProps) {
  const isAsmrAccount = Boolean(asmrOptions);
  const serverName = isAsmrAccount ? "ASMR.ONE" : "Kikoeru";
  const ServerIcon = isAsmrAccount ? Waveform : Headphones;
  const defaultServerUrl = isAsmrAccount ? "https://asmr.one" : "";
  const sectionId = isAsmrAccount ? "settings-asmr" : "settings-server";
  const formRef = useRef<HTMLFormElement>(null);
  const usernameRef = useRef<HTMLInputElement>(null);
  const {
    asmrLatencies = [],
    isMeasuringAsmr = false,
    asmrAutoSelect = false,
    asmrPreferencePending = false,
    asmrPreferenceError = null,
    asmrProbeError = null,
    asmrCatalogIssue,
    onMeasureAsmr,
    onAsmrAutoSelectChange,
    onSelectAsmrServer,
    deferNode, nextNode,
  } = asmrOptions ?? {};
  const [failedUrl, setFailedUrl] = useState("");
  const [removal, setRemoval] = useState<{ url: string; failed?: boolean } | null>(null);
  const [serverUrl, setServerUrl] = useState(savedServerUrl || defaultServerUrl);
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [connectionError, setConnectionError] = useState<string | null>(null);
  const [isSubmittingConnection, setIsSubmittingConnection] = useState(false);
  const [nodeSelectionMessage, setNodeSelectionMessage] = useState<string | null>(null);
  const [switchingNode, setSwitchingNode] = useState<string | null>(null);
  const [nodeFailure, setNodeFailure] = useState<string | null>(null);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [isSavingPreference, setIsSavingPreference] = useState(false);
  const usernameEdited = useRef(false);
  const preserveDraftOnAddressChange = useRef(false);
  const measuredAsmrOnMount = useRef(false);
  const resolved = serviceAddress(serverUrl, serverName);
  const previousServerUrl = useRef(resolved);
  const serverKey = hasHttpScheme(resolved) ? accountServerKey(resolved) : null;
  const blockedAddress = !isAsmrAccount && serverKey !== null && !allowsKikoeruTransport(new URL(serverKey));
  const savedKey = accountServerKey(savedServerUrl) ?? "";
  const current = !isAsmrAccount && isAsmrServerUrl(savedKey) ? "" : savedKey;
  const servers = useMemo(() => {
    const profiles = new Map<string, KikoeruAccountSummary | undefined>();
    if (current) profiles.set(current, undefined);
    for (const account of accounts) {
      const url = accountServerKey(account.serverUrl);
      if (url && isAsmrServerUrl(url) === isAsmrAccount) profiles.set(url, account);
    }
    return profiles;
  }, [accounts, current, isAsmrAccount]);
  const startEditing = isAsmrAccount || (showKikoeru && !savedServerUrl && !servers.size);
  const [editing, setEditing] = useState<string | null>(focusAccount && startEditing ? savedServerUrl : null);
  const savedAccount = (isAsmrAccount && isAsmrServerUrl(serverKey ?? "") ? servers.get(current) : undefined)
    ?? servers.get(serverKey ?? "");
  const savedUsername = savedAccount?.username ?? "";
  const connectionBusy = isConnecting || isSubmittingConnection;
  const preferenceBusy = asmrPreferencePending || isSavingPreference;
  const submitBlocked = connectionBusy || preferenceBusy || !!nextNode || !resolved || blockedAddress;
  const hasAsmrPicker = Boolean(onSelectAsmrServer || onMeasureAsmr || onAsmrAutoSelectChange);
  const selectedAsmrServer = asmrServers.find((server) => server.serverUrl === serverKey)?.serverUrl ?? "";
  const fastestAsmrServer = asmrLatencies.filter((latency) => latency.status === "online" && latency.latencyMs !== null)
    .reduce<AsmrServerLatency | null>((best, latency) => !best || latency.latencyMs! < best.latencyMs! ? latency : best, null);
  useEffect(() => {
    if (previousServerUrl.current !== resolved) {
      previousServerUrl.current = resolved;
      if (preserveDraftOnAddressChange.current) {
        preserveDraftOnAddressChange.current = false;
        return;
      }
      usernameEdited.current = false;
      setPassword("");
      setConnectionError(null);
    }
    if (!usernameEdited.current) setUsername(savedUsername);
  }, [resolved, savedUsername]);
  useEffect(() => {
    if (editing !== null && onMeasureAsmr && !measuredAsmrOnMount.current) {
      measuredAsmrOnMount.current = true;
      onMeasureAsmr();
    }
  }, [editing, onMeasureAsmr]);
  useEffect(() => setServerUrl(savedServerUrl || defaultServerUrl), [savedServerUrl, defaultServerUrl]);
  useEffect(() => {
    if (removal && !servers.has(removal.url)) setRemoval(null);
  }, [removal, servers]);
  useEffect(() => {
    if (!focusAccount) return;
    if (startEditing) setEditing(savedServerUrl);
    formRef.current?.scrollIntoView?.({ block: "start" });
    formRef.current?.querySelector("select")?.focus({ preventScroll: true });
  }, [focusAccount, startEditing, savedServerUrl]);
  useEffect(() => {
    if (editing === null || window.dlsitePlayer?.isMobile) return;
    const target = isAsmrAccount || editing ? usernameRef.current : formRef.current?.querySelector<HTMLInputElement>('input[type="text"]');
    target?.focus();
  }, [editing, isAsmrAccount]);

  const edit = (url: string | null) => {
    const next = (url === null ? savedServerUrl : url) || defaultServerUrl;
    usernameEdited.current = false;
    setServerUrl(next);
    setUsername(servers.get(accountServerKey(next) ?? "")?.username ?? "");
    setPassword("");
    setConnectionError(null);
    setNodeSelectionMessage(null);
    setFailedUrl("");
    setNodeFailure(null);
    setEditing(url);
  };

  const switchServer = async (url: string) => {
    if (connectionBusy || !servers.has(url) || url === current) return;
    if (!allowsKikoeruTransport(new URL(url))) {
      edit(url);
      return;
    }
    setFailedUrl("");
    setConnectionError(null);
    setIsSubmittingConnection(true);
    try {
      await onConnect(url);
    } catch {
      setConnectionError("切换失败，请检查网络或登录信息。");
      setFailedUrl(url);
    } finally {
      setIsSubmittingConnection(false);
    }
  };

  const removalUrl = servers.has(failedUrl) ? failedUrl : current || servers.keys().next().value;
  const removeAction = !isAsmrAccount && onRemove && removalUrl && (
    <button type="button" className="settings-secondary-button settings-remove" aria-label="移除Kikoeru 服务器"
      disabled={connectionBusy} onClick={() => setRemoval({ url: removalUrl })}>
      <Trash aria-hidden="true" size={16} />移除
    </button>
  );
  const removeServer = async () => {
    if (!onRemove || !removal || !servers.has(removal.url) || connectionBusy || isAsmrAccount) return;
    setIsSubmittingConnection(true);
    setRemoval({ url: removal.url });
    try {
      await onRemove(removal.url);
      setRemoval(null);
      setConnectionError(null);
      setFailedUrl("");
      onSaved?.();
    } catch {
      setRemoval({ url: removal.url, failed: true });
    } finally {
      setIsSubmittingConnection(false);
    }
  };

  const latencyLabel = (serverUrl: string) => {
    if (isMeasuringAsmr) return "检测中…";
    const latency = asmrLatencies.find((result) => result.serverUrl === serverUrl);
    if (!latency) return "未检测";
    return latency.status === "online" && latency.latencyMs !== null ? `${latency.latencyMs} ms` : "不可达";
  };

  const selectAsmrServer = async (nextServer: string, immediate = false) => {
    if (!nextServer || connectionBusy || preferenceBusy) return;
    const hasCredentialDraft = Boolean(password) || username.trim() !== savedUsername;
    setConnectionError(null);
    setNodeSelectionMessage(null);
    setNodeFailure(null);
    if (hasCredentialDraft) {
      if (nextNode) deferNode?.(null);
      preserveDraftOnAddressChange.current = true;
      usernameEdited.current = true;
      setServerUrl(nextServer);
      if (nextServer !== current) {
        setNodeSelectionMessage("已保留输入的账号信息。点「登录并连接 ASMR.ONE」后尝试切换。" +
          (deferNode ? "连接成功后将停止原节点的播放。" : ""));
      }
      return;
    }
    if (nextServer === current) {
      if (nextNode) deferNode?.(null);
      setServerUrl(savedServerUrl);
      return;
    }
    if (deferNode && !immediate) {
      deferNode(nextServer);
      return;
    }
    if (nextNode) deferNode?.(null);
    setIsSubmittingConnection(true);
    try {
      setSwitchingNode(nextServer);
      setServerUrl(nextServer);
      if (onSelectAsmrServer) await onSelectAsmrServer(nextServer);
    } catch {
      setNodeFailure(nextServer);
    } finally {
      setSwitchingNode(null);
      setIsSubmittingConnection(false);
    }
  };

  const changeAsmrAutoSelect = async (enabled: boolean) => {
    if (!onAsmrAutoSelectChange || connectionBusy || preferenceBusy) return;
    setPreferenceError(null);
    setIsSavingPreference(true);
    try {
      await onAsmrAutoSelectChange(enabled);
      onSaved?.();
    } catch {
      setPreferenceError("自动选择偏好保存失败，请重试。");
    } finally {
      setIsSavingPreference(false);
    }
  };

  return (
    <form ref={formRef} className="settings-card settings-connection-card" aria-labelledby={`${sectionId}-heading`}
      onInputCapture={event => {
        if (event.target instanceof HTMLInputElement) {
          if (nextNode) deferNode?.(null);
          setNodeFailure(null);
        }
      }} onSubmit={async (event) => {
      event.preventDefault();
      if (editing === null || submitBlocked) return;
      setServerUrl(resolved);
      if (!serverKey || isAsmrServerUrl(serverKey) !== isAsmrAccount) {
        setConnectionError(isAsmrAccount ? "请输入有效的 ASMR.ONE 网站或节点地址。" : "请输入有效的 Kikoeru 服务器地址。");
        return;
      }
      if (!isAsmrAccount && serverKey !== accountServerKey(editing) && servers.has(serverKey)) {
        setConnectionError("该地址已保存，请从下拉菜单选择后编辑。");
        return;
      }
      const enteredUsername = username.trim();
      if ((password && !enteredUsername)
        || (!password && enteredUsername !== savedUsername)) {
        setConnectionError("请输入完整的用户名和密码；使用已保存账号时，密码可留空。");
        return;
      }
      const credentials = password ? { username: enteredUsername, password } : undefined;
      setNodeFailure(null);
      setConnectionError(null);
      setIsSubmittingConnection(true);
      try {
        // A draft selection (including a retry after a failed switch) takes
        // effect only when the user actually submits the connection.
        const manual = isAsmrAccount && serverKey !== accountServerKey(savedServerUrl || defaultServerUrl);
        const connect = manual && onSelectAsmrServer ? onSelectAsmrServer : onConnect;
        await connect(resolved, credentials);
        setNodeSelectionMessage(null);
        setPassword("");
        if (!isAsmrAccount) setEditing(null);
      } catch {
        setConnectionError("连接失败，请检查服务器地址与账号后重试。");
      } finally {
        setIsSubmittingConnection(false);
      }
    }}>
      <header className="settings-connection-row">
        <div className="settings-service-heading">
          <h2 className="settings-card-title" id={`${sectionId}-heading`}>
            <ServerIcon aria-hidden="true" size={20} weight="duotone" />
            {serverName}{!isAsmrAccount && <span className="visually-hidden"> 服务器</span>}
          </h2>
          {onKikoeruVisibilityChange && (
            <label className="settings-toggle-field" title={window.dlsitePlayer?.isMobile ? "显示 Kikoeru 入口" : "在侧栏显示 Kikoeru"}>
              <input className="visually-hidden" aria-label="显示 Kikoeru 入口" type="checkbox" role="switch"
                checked={showKikoeru} disabled={connectionBusy || !!removal}
                onChange={event => {
                  const visible = event.target.checked;
                  try {
                    onKikoeruVisibilityChange(visible);
                    setPreferenceError(null);
                    if (!visible) edit(null);
                    onSaved?.();
                  } catch {
                    setPreferenceError("Kikoeru 入口设置保存失败，请重试。");
                  }
                }} />
              <span className="settings-toggle-state" aria-hidden="true" />
            </label>
          )}
        </div>
        {!showKikoeru && !removal && <>
          <span className="settings-field-hint">
            {!window.dlsitePlayer?.isMobile && "侧栏"}入口已隐藏{servers.size > 0 && "，连接设置已保留"}
          </span>
          {removeAction}
        </>}
        {editing !== null && <span className="settings-field-hint">
          {isAsmrAccount ? "账号与节点" : editing ? "编辑连接" : "添加连接"}
        </span>}
        {editing === null && isAsmrAccount && <>
          <span className="settings-asmr-summary">
            <strong>{savedUsername || "未登录"}</strong>
            <span>{asmrAutoSelect ? "自动选择节点" : asmrServers.find(node => node.serverUrl === current)?.name ?? (current || "默认节点")}</span>
          </span>
          <button type="button" className="settings-secondary-button" onClick={() => edit(savedServerUrl)} disabled={connectionBusy}>
            <SlidersHorizontal aria-hidden="true" size={16} />账号与节点
          </button>
        </>}
        {editing === null && !isAsmrAccount && showKikoeru && !removal && <ConnectionPicker name="Kikoeru 服务器" current={current} disabled={connectionBusy}
          options={[...servers].map(([url, account]) => ({ url, username: account?.username }))}
          onEdit={edit} onSelect={url => void switchServer(url)} removeAction={removeAction} />}
        {removal && servers.size > 1 && <select aria-label="要移除的 Kikoeru 连接" value={removal.url} disabled={connectionBusy}
          onChange={event => setRemoval({ url: event.target.value })}>
          {[...servers].map(([url, account]) => <option key={url} value={url}>
            {url}{account?.username && ` · ${account.username}`}{url === current && "（当前）"}
          </option>)}
        </select>}
      </header>
      {removal && <>
        <p className="settings-field-hint">移除连接 <strong>{removal.url}</strong>？</p>
        <p className="settings-field-hint">仅移除本机保存的连接和凭据，保留离线文件和播放记录。
          {removal.url === current && "移除当前连接会停止该服务的播放和下载。"}
        </p>
        {removal.failed && <p className="settings-error" role="alert">移除失败，请重试。</p>}
        <div className="settings-card-footer">
          <button type="button" className="settings-secondary-button" disabled={connectionBusy} onClick={() => setRemoval(null)}>取消</button>
          <button type="button" className="settings-secondary-button settings-remove" disabled={connectionBusy || !servers.has(removal.url)}
            onClick={() => void removeServer()}>{isSubmittingConnection ? "正在移除…" : "确认移除"}</button>
        </div>
      </>}
      {!isAsmrAccount && showKikoeru && editing === null && current && (allowsKikoeruTransport(new URL(current))
        ? <ServiceRoutes key={current} primary={current} service="kikoeru" disabled={connectionBusy || !!removal} />
        : !removal && <p className="settings-error">请编辑已保存的连接。{kikoeruTransportHint}</p>)}
      {!isAsmrAccount && preferenceError && <p className="settings-error" role="alert">{preferenceError}</p>}
      {switchingNode && <div className="settings-node-switch" role="status">
        <ArrowsClockwise className="fs-spin" aria-hidden="true" size={17} />
        <span className="settings-field-hint">正在连接 {asmrServers.find(node => node.serverUrl === switchingNode)?.name}…
          {deferNode && "连接成功后将停止原节点的播放。"}</span>
      </div>}
      {nodeFailure && <div className="settings-node-switch">
        <p role="alert" className="settings-field-hint">节点切换失败。
          {savedServerUrl ? `仍在使用 ${asmrServers.find(node => node.serverUrl === current)?.name ?? savedServerUrl}。` : "请检查网络后重试。"}
        </p>
        <button type="button" className="settings-secondary-button" disabled={connectionBusy || preferenceBusy}
          onClick={() => { setServerUrl(savedServerUrl || defaultServerUrl); setNodeFailure(null); }}>返回原节点</button>
        <button type="button" className="settings-secondary-button" disabled={connectionBusy || preferenceBusy}
          onClick={() => void selectAsmrServer(nodeFailure, true)}>重试切换</button>
      </div>}
      {nextNode && deferNode && <div className="settings-node-switch">
        <p role="status" className="settings-field-hint">
          播放结束或切到其他来源后，将切换至 {asmrServers.find(node => node.serverUrl === nextNode)?.name ?? nextNode}。
          立即切换成功后将停止当前播放，其他来源的队列项会保留。
        </p>
        <button type="button" className="settings-secondary-button" disabled={connectionBusy || preferenceBusy}
          onClick={() => deferNode(null)}>取消切换</button>
        <button type="button" className="settings-secondary-button" disabled={connectionBusy || preferenceBusy}
          onClick={() => void selectAsmrServer(nextNode, true)}>立即切换</button>
      </div>}
      {editing === null && !removal && connectionBusy && <p className="settings-field-hint" role="status">正在连接…</p>}
      {editing !== null && <>
      <div className={hasAsmrPicker ? "settings-server-address-row" : undefined}>
        <label>
          <span>{isAsmrAccount ? "ASMR.ONE 服务器地址" : "服务器地址"}</span>
          <input
            type="text"
            inputMode="url"
            required
            autoComplete="url"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={isAsmrAccount ? defaultServerUrl : "192.168.1.20:8888 或 media.example.com"}
            aria-describedby={`${sectionId}-hint`}
            value={serverUrl}
            disabled={connectionBusy}
            onBlur={() => setServerUrl(resolved)}
            onChange={(event) => { setServerUrl(event.target.value); setNodeSelectionMessage(null); }}
          />
        </label>
        {hasAsmrPicker ? (
          <label>
            <span>ASMR.ONE 节点</span>
            <select aria-label="ASMR.ONE 节点" value={selectedAsmrServer}
              disabled={connectionBusy || preferenceBusy}
              onChange={(event) => void selectAsmrServer(event.target.value)}>
              <option value="" disabled>选择 ASMR.ONE 节点</option>
              {asmrServers.map((server) => (
                <option key={server.serverUrl} value={server.serverUrl}>
                  {server.name} · {latencyLabel(server.serverUrl)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
      </div>
      <p className="settings-field-hint" id={`${sectionId}-hint`}>
        {resolved !== serverUrl.trim() ? <span aria-live="polite">将连接 {resolved}</span>
          : isAsmrAccount ? "ASMR.ONE 可直接填写 https://asmr.one，也可省略 https://。账号可留空。"
          : editing && serverKey !== accountServerKey(editing) ? "更换地址会另存为新连接，原密码不会发送到新地址。"
          : "局域网 IP 默认使用 HTTP，域名和公网地址默认使用 HTTPS。支持访客访问时，账号和密码可留空。"}
      </p>
      {!isAsmrAccount && <ServiceHelp service="Kikoeru" />}
      {hasAsmrPicker ? (
        <div className="settings-asmr-nodes">
          <div className="settings-asmr-probe-heading">
            <span>{window.dlsitePlayer?.isTauri ? "节点延迟 · 单条作品请求" : "节点延迟预览"}</span>
            {onMeasureAsmr ? <button className="settings-secondary-button settings-asmr-measure" type="button"
              disabled={isMeasuringAsmr || connectionBusy}
              onClick={onMeasureAsmr}>
              <ArrowsClockwise aria-hidden="true" size={15} />
              {isMeasuringAsmr ? "正在测速…" : "重新测速"}
            </button> : null}
          </div>
          <ul className="settings-asmr-latencies" aria-label="ASMR.ONE 节点延迟" aria-busy={isMeasuringAsmr}>
            {asmrServers.map((server) => {
              const failed = asmrCatalogIssue && savedServerUrl === server.serverUrl;
              const fastest = !failed && !isMeasuringAsmr && fastestAsmrServer?.serverUrl === server.serverUrl;
              return <li key={server.serverUrl} data-fastest={fastest || undefined}>
                <span>{server.name}{fastest ? <small>最低</small> : null}</span>
                <strong>{latencyLabel(server.serverUrl)}</strong>
              </li>;
            })}
          </ul>
          {window.dlsitePlayer?.isTauri && <p className="settings-field-hint">
            测速可能命中缓存。即使延迟很低，搜索或播放仍可能超时。
          </p>}
          {asmrCatalogIssue && <p role="alert">{asmrCatalogIssue}</p>}
          {onAsmrAutoSelectChange ? <label className="settings-asmr-auto-select">
            <input type="checkbox" checked={asmrAutoSelect}
              disabled={connectionBusy || preferenceBusy}
              onChange={(event) => void changeAsmrAutoSelect(event.target.checked)} />
            <span>自动选择延迟最低的 ASMR.ONE 节点</span>
          </label> : null}
          {onAsmrAutoSelectChange ? <p className="settings-field-hint">
            手动切换成功后才会关闭自动选择。
          </p> : null}
          {asmrProbeError ? <p role="alert">{asmrProbeError}</p> : null}
          {asmrPreferenceError || preferenceError ? <p role="alert">{asmrPreferenceError || preferenceError}</p> : null}
          {nodeSelectionMessage ? <p className="settings-field-hint" role="status">{nodeSelectionMessage}</p> : null}
        </div>
      ) : null}
      {isAsmrAccount ? <div className="settings-account-heading">
        <h3>登录 ASMR.ONE</h3>
      </div> : null}
      <div className="settings-field-grid">
        <label>
          <span>{serverName} 用户名</span>
          <input id={isAsmrAccount ? "asmr-account-username" : "kikoeru-account-username"} ref={usernameRef}
            autoComplete="username" value={username} disabled={connectionBusy}
            onChange={(event) => {
              usernameEdited.current = true;
              setUsername(event.target.value);
              setConnectionError(null);
            }} />
        </label>
        <label>
          <span>{serverName} 密码</span>
          <input type="password" autoComplete="current-password" value={password} disabled={connectionBusy}
            placeholder={savedAccount?.hasSavedPassword && username.trim() === savedUsername ? "密码已安全保存，无需重复输入" : "输入密码"}
            onChange={(event) => { setPassword(event.target.value); setConnectionError(null); }} />
        </label>
      </div>
      {!blockedAddress && savedAccount?.username && !savedAccount.hasSavedPassword ? (
        <p className="settings-field-hint" role="status">
          已保存账号 {savedUsername} 的登录状态。再输入一次密码并连接，即可启用自动登录。
        </p>
      ) : null}
      </>}
      {editing !== null && blockedAddress ? <p className="settings-error" role="alert">{kikoeruTransportHint}</p>
        : !removal && connectionError && <p className="settings-error" role="alert">
        {failedUrl && `无法切换到 ${failedUrl}。`}{remoteConnectionError || connectionError} {savedServerUrl && "原地址未更改。"}
      </p>}
      {!removal && failedUrl && <button type="button" className="settings-secondary-button" onClick={() => edit(failedUrl)}>编辑未连上的配置</button>}
      {editing !== null &&
      <div className="settings-card-footer">
        <button className="settings-save-button" type="submit" disabled={submitBlocked}>
          {connectionBusy ? "正在连接…" : isAsmrAccount
            ? (password || username ? "登录并连接 ASMR.ONE" : "连接 ASMR.ONE")
            : "保存并连接"}
        </button>
        <button className="settings-secondary-button" type="button" disabled={connectionBusy || preferenceBusy}
          onClick={() => edit(null)}>取消</button>
        {savedServerUrl && <p className="settings-field-hint settings-connection-address">当前已保存：{savedServerUrl}</p>}
      </div>}
    </form>
  );
}

export function SettingsView({
  sleepTimer,
  showLocalLibrary = false,
  onLocalLibraryVisibilityChange,
  showKikoeru = true,
  onKikoeruVisibilityChange,
  kikoeruServerUrl = "",
  kikoeruRootId,
  kikoeruAccounts = [],
  isConnectingKikoeru = false,
  kikoeruConnectionError = null,
  asmrServerUrl = "",
  isConnectingAsmr = false,
  asmrConnectionError = null,
  focusServer,
  mobileSection: section = focusServer,
  downloadJob,
  onMobileSectionChange,
  onConnectKikoeru,
  onRemoveKikoeru,
  voiceComicConnection,
  voiceComicEnabled = false,
  voiceComicPreferencePending = false,
  voiceComicPreferenceError,
  onToggleVoiceComic,
  onSetupVoiceComic,
  onOpenComics,
  localComicsBusy,
  localComicRootCount,
  onBackgroundSaveError,
  playbackSeekIntervals,
  onPlaybackSeekIntervalsChange,
  ...asmrOptions
}: SettingsViewProps = {}) {
  const [versionLabel, setVersionLabel] = useState("");
  const [pageSize, setPageSize] = useState(() => String(readPageSize()));
  const [pageSizeError, setPageSizeError] = useState(false);
  const [localTabError, setLocalTabError] = useState(false);
  const mobile = window.dlsitePlayer?.isMobile;
  const dismiss = useContext(DismissPane);
  const showSection = (id?: typeof section) => !mobile || section === id;
  const isWindows = window.dlsitePlayer?.platform === "win32";
  const [closeToTray, setCloseToTray] = useState(false);
  const [readingTray, setReadingTray] = useState(isWindows);
  const [trayError, setTrayError] = useState("");
  const trayRequest = useRef(0);
  const confirmedTray = useRef(false);
  const [savingTray, setSavingTray] = useState(false);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const reportAfterLeaving = (message: string) => {
    if (!mounted.current) onBackgroundSaveError?.(message);
  };

  const noticeId = useRef(0);
  const [savedNotice, setSavedNotice] = useState(0);
  const showSaved = () => {
    if (mounted.current) setSavedNotice(++noticeId.current);
  };
  useEffect(() => {
    if (!savedNotice) return;
    const timer = window.setTimeout(() => setSavedNotice(0), 2000);
    return () => window.clearTimeout(timer);
  }, [savedNotice]);

  const intervals = useRef(playbackSeekIntervals ?? readPlaybackSeekIntervals());
  const [seekErrors, setSeekErrors] = useState<Partial<Record<keyof PlaybackSeekIntervals, string>>>({});
  const saveSeek = (direction: keyof PlaybackSeekIntervals, seconds: number) => {
    if (seconds === intervals.current[direction]) return;
    try {
      const saved = savePlaybackSeekInterval(direction, seconds);
      intervals.current = { ...intervals.current, [direction]: saved };
      onPlaybackSeekIntervalsChange?.(intervals.current);
      showSaved();
    } catch {
      const message = (direction === "backwardSeconds" ? "后退" : "前进") + "秒数保存失败，请重新输入。";
      setSeekErrors(errors => ({ ...errors, [direction]: message }));
      reportAfterLeaving(message);
    }
  };
  const backward = useNumberPreference(intervals.current.backwardSeconds, value => saveSeek("backwardSeconds", value),
    () => setSeekErrors(errors => ({ ...errors, backwardSeconds: undefined })), 450);
  const forward = useNumberPreference(intervals.current.forwardSeconds, value => saveSeek("forwardSeconds", value),
    () => setSeekErrors(errors => ({ ...errors, forwardSeconds: undefined })), 450);
  const startingComics = focusServer === "voice-comic" && !voiceComicConnection?.configured;
  const showVoiceComicConnection = !onOpenComics && (voiceComicEnabled || startingComics) && !!onSetupVoiceComic && !!voiceComicConnection;
  const showComicSettings = !!onToggleVoiceComic || !!onOpenComics || showVoiceComicConnection;
  const comicSources = [
    localComicRootCount ? "本地音声漫画" : null,
    voiceComicConnection?.configured ? "远程音声漫画" : null,
  ].filter(Boolean).join("、");
  const comicCard = useRef<HTMLElement>(null);
  useEffect(() => {
    if (focusServer === "voice-comic") comicCard.current?.scrollIntoView?.({ block: "center" });
  }, [focusServer, showVoiceComicConnection]);
  const comicHeading = (
    <div className="settings-service-heading">
      <h2 className="settings-card-title"><FilmStrip aria-hidden="true" size={20} weight="duotone" />音声漫画</h2>
      {onToggleVoiceComic && <label className="settings-toggle-field">
        <input className="visually-hidden" aria-label="启用音声漫画" role="switch" type="checkbox" checked={voiceComicEnabled}
          disabled={voiceComicPreferencePending || localComicsBusy}
          onChange={event => onToggleVoiceComic(event.target.checked, showSaved)} />
        <span className="settings-toggle-state" aria-hidden="true" />
      </label>}
    </div>
  );

  useEffect(() => {
    void api.invoke<{ version: string; build: string | null }>(channels.appVersion).then(info => {
      if (info?.version) setVersionLabel(`版本 ${info.version} · ${info.build ? `Build ${info.build}` : "开发版"}`);
    }).catch(() => {
      // 旧版宿主或网页预览没有桌面版本信息。
    });
  }, []);

  useEffect(() => {
    if (!isWindows) return;
    let cancelled = false;
    const read = () => api.invoke<boolean | null>(channels.settingsGet, closeToTraySettingKey);
    const saving = pendingTraySave();
    void (saving ? saving.then(() => cancelled ? null : read()) : Promise.resolve(read()))
      .then((stored) => {
        if (cancelled) return;
        confirmedTray.current = stored === true;
        setCloseToTray(stored === true);
      })
      .catch(() => {
        if (!cancelled) setTrayError("读取托盘设置失败，请重新打开设置。");
      }).finally(() => {
        if (!cancelled) setReadingTray(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isWindows]);

  const changeTray = async (value: boolean) => {
    const id = ++trayRequest.current;
    setCloseToTray(value);
    setTrayError("");
    setSavedNotice(0);
    setSavingTray(true);
    const result = await saveTrayChoice(value, confirmedTray.current);
    if (id !== trayRequest.current) return;
    confirmedTray.current = result.value;
    setSavingTray(false);
    setCloseToTray(result.value);
    if (result.saved) showSaved();
    else {
      const message = "托盘设置保存失败，请重试。";
      setTrayError(message);
      reportAfterLeaving(message);
    }
  };

  const services = <>
        {onConnectKikoeru && showSection("kikoeru") && <ServerSettings
          savedServerUrl={kikoeruServerUrl}
          showKikoeru={showKikoeru}
          onKikoeruVisibilityChange={onKikoeruVisibilityChange}
          onSaved={showSaved}
          accounts={kikoeruAccounts}
          isConnecting={isConnectingKikoeru}
          connectionError={kikoeruConnectionError}
          onConnect={onConnectKikoeru}
          onRemove={onRemoveKikoeru}
          focusAccount={focusServer === "kikoeru"}
        />}
        {onConnectKikoeru && showSection("asmr") && <ServerSettings
          savedServerUrl={asmrServerUrl}
          accounts={kikoeruAccounts}
          isConnecting={isConnectingAsmr}
          connectionError={asmrConnectionError}
          onConnect={onConnectKikoeru}
          focusAccount={focusServer === "asmr"}
          asmrOptions={asmrOptions}
          onSaved={showSaved}
        />}

        {showSection("voice-comic") && showComicSettings && (
          <section ref={comicCard} className="settings-card settings-connection-card">
            {onOpenComics ? <div className="settings-connection-row">
              {comicHeading}
              <span id="settings-comic-sources" className="settings-field-hint">
                {comicSources || (voiceComicEnabled ? "尚未选择来源" : "未启用")}
              </span>
              <button type="button" className="settings-secondary-button" onClick={onOpenComics}
                aria-describedby="settings-comic-sources" disabled={localComicsBusy || voiceComicPreferencePending}>
                {comicSources ? "打开音声漫画" : "选择来源"}<CaretRight size={16} aria-hidden="true" />
              </button>
            </div> : showVoiceComicConnection ? <ServiceConnectionForm service="音声漫画" heading={comicHeading}
              settings={voiceComicConnection} onSetup={onSetupVoiceComic} disabled={voiceComicPreferencePending || localComicsBusy}
              startAdding={startingComics} enableOnSave={!voiceComicEnabled} kikoeru={showKikoeru ? kikoeruServerUrl : undefined} />
              : <div className="settings-connection-row">
                {comicHeading}
                {!voiceComicPreferenceError && <span className="settings-field-hint">{voiceComicEnabled || startingComics ? "正在读取连接…"
                  : voiceComicConnection?.configured ? "已有连接，开启即可使用" : "开启后可连接远程音声漫画"}</span>}
              </div>}
            {voiceComicPreferenceError && <p className="settings-error" role="alert">{voiceComicPreferenceError}</p>}
          </section>
        )}

        {showSection("nas") && window.dlsitePlayer?.supportsNasDownload ? <NasDownloadSettings focusJob={downloadJob}
          kikoeru={showKikoeru ? kikoeruServerUrl : undefined} kikoeruRootId={showKikoeru ? kikoeruRootId : undefined} /> : null}

        {showSection("cache") && window.dlsitePlayer?.supportsMediaCache ? <MediaCacheSettings onSaveError={reportAfterLeaving} onSaved={showSaved} /> : null}
        {showSection("diagnostics") && window.dlsitePlayer?.diagnostics && <PlaybackDiagnostics />}

  </>;
  const overview = (
    <section className="settings-view" aria-label="设置" onChangeCapture={() => setSavedNotice(0)}>
      <div className="settings-page-shell">
        <header className="settings-header">
          <h1>设置</h1>
          <AppearancePicker onSaved={showSaved} />
        </header>
        {sleepTimer && <SleepTimerSettings {...sleepTimer} />}
        {mobile && onLocalLibraryVisibilityChange && <div className="mobile-settings-local">
          <label className="settings-toggle-field">
            <Folder size={23} weight="duotone" aria-hidden="true" />
            <span>
              <span id="local-tab-label">宽屏底栏单独显示「本机」</span>
              <span id="local-tab-hint" className="settings-field-hint">手机从「本地 → 本机文件」导入或浏览，宽屏可将「本机」单独放到底栏。</span>
            </span>
            <input className="visually-hidden" role="switch" type="checkbox" checked={showLocalLibrary}
              aria-labelledby="local-tab-label" aria-describedby="local-tab-hint"
              onChange={event => {
                try {
                  onLocalLibraryVisibilityChange(event.target.checked);
                  setLocalTabError(false);
                  showSaved();
                } catch {
                  setLocalTabError(true);
                }
              }} />
            <span className="settings-toggle-state" aria-hidden="true" />
          </label>
          {localTabError && <p className="settings-error" role="alert">本机入口设置保存失败，请重试。</p>}
        </div>}
        {mobile && <nav className="mobile-settings-services" aria-label="服务和存储">
          {([
            { id: "asmr", label: "ASMR.ONE", icon: Waveform, enabled: onConnectKikoeru },
            { id: "kikoeru", label: "Kikoeru", icon: Headphones, enabled: onConnectKikoeru },
            { id: "voice-comic", label: "音声漫画", icon: FilmStrip, enabled: showComicSettings },
            { id: "nas", label: "独立下载服务", icon: Database, enabled: window.dlsitePlayer?.supportsNasDownload },
            { id: "cache", label: "媒体缓存", icon: HardDrive, enabled: window.dlsitePlayer?.supportsMediaCache },
            { id: "diagnostics", label: "播放诊断", icon: Pulse, enabled: window.dlsitePlayer?.diagnostics },
          ] as const).map(({ id, label, icon: Icon, enabled }) => enabled &&
            <button type="button" key={id} onClick={() => onMobileSectionChange?.(id)}>
              <Icon size={23} weight="duotone" />{label}<CaretRight size={16} />
            </button>)}
        </nav>}

        {!mobile && services}
        <section className="settings-preferences" aria-labelledby="preferences-heading">
          <h2 id="preferences-heading" className="visually-hidden">播放与界面偏好</h2>
          <section className="settings-preference-row settings-connection-row" aria-labelledby="playback-heading">
            <h3 className="settings-card-title" id="playback-heading">
              <SlidersHorizontal aria-hidden="true" size={20} weight="duotone" />
              播放控制
            </h3>
            <span className="settings-field-hint" id="playback-seek-hint">
              <span className={mobile ? undefined : "visually-hidden"}>范围 1–300 秒。修改后自动保存。</span>
              {!mobile && "按 ← 后退、按 → 前进，按 Esc 返回"}
            </span>
            <div className="settings-inline-controls">
              <label>
                <span>后退秒数</span>
                <input
                  aria-describedby="playback-seek-hint"
                  {...backward}
                  max={maximumPlaybackSeekSeconds}
                  min={minimumPlaybackSeekSeconds}
                  name="playbackSeekBackwardSeconds"
                  required
                  step="1"
                  type="number"
                />
              </label>
              <label>
                <span>前进秒数</span>
                <input
                  aria-describedby="playback-seek-hint"
                  {...forward}
                  max={maximumPlaybackSeekSeconds}
                  min={minimumPlaybackSeekSeconds}
                  name="playbackSeekForwardSeconds"
                  required
                  step="1"
                  type="number"
                />
              </label>
            </div>
            {(backward["aria-invalid"] || forward["aria-invalid"]) &&
              <p className="settings-error settings-field-wide" role="alert">前进和后退秒数必须是 1–300 的整数。</p>}
            {Object.entries(seekErrors).map(([key, message]) => message &&
              <p key={key} className="settings-error settings-field-wide" role="alert">{message}</p>)}
          </section>

          {isWindows ? (
            <section className="settings-preference-row settings-connection-row" aria-labelledby="window-heading">
              <h3 className="settings-card-title" id="window-heading">
                <WindowsLogo aria-hidden="true" size={20} weight="duotone" />
                窗口行为
              </h3>
              <span className="settings-field-hint" id="close-to-tray-hint">{savingTray ? "正在保存窗口设置…" : "双击托盘图标可恢复窗口"}</span>
              <label className="settings-toggle-field">
                <span>关闭窗口时隐藏到系统托盘</span>
                <input
                  aria-describedby="close-to-tray-hint"
                  className="visually-hidden"
                  name="closeToTray"
                  aria-busy={savingTray}
                  disabled={readingTray}
                  role="switch"
                  type="checkbox"
                  checked={closeToTray}
                  onChange={(event) => void changeTray(event.target.checked)}
                />
                <span aria-hidden="true" className="settings-toggle-state">{closeToTray ? "开启" : "关闭"}</span>
              </label>
              {trayError && <p className="settings-error settings-field-wide" role="alert">{trayError}</p>}
            </section>
          ) : null}

          <section className="settings-preference-row settings-connection-row" aria-labelledby="library-heading">
            <h3 className="settings-card-title" id="library-heading">
              <Database aria-hidden="true" size={20} weight="duotone" />
              资料库显示
            </h3>
            <span className="settings-field-hint" id="library-page-size-scope">{window.dlsitePlayer?.isTauri
              ? `本地列表按页显示。音声漫画、ASMR.ONE${showKikoeru ? " 和 Kikoeru" : ""} 滚动时按此数量加载。`
              : "适用于本地文件夹、最近播放和自建列表"}</span>
            <label className="settings-inline-field">
              <span>每页作品数</span>
              <select
                name="libraryPageSize"
                aria-describedby="library-page-size-scope"
                value={pageSize}
                onChange={({ currentTarget }) => {
                  try {
                    savePageSize(currentTarget.value);
                    setPageSize(currentTarget.value);
                    setPageSizeError(false);
                    showSaved();
                  } catch {
                    setPageSizeError(true);
                  }
                }}
              >
                {librarySizes().map(size => <option key={size} value={size}>{size}</option>)}
              </select>
            </label>
            {pageSizeError && <p className="settings-error settings-field-wide" role="alert">每页作品数保存失败，请重试。</p>}
          </section>
        </section>
        <SoftwareUpdates versionLabel={versionLabel} />
      </div>
    </section>
  );
  return <>
    {mobile ? <>
      <MobilePage name="index" covered={!!section}>{overview}</MobilePage>
      {section && <MobilePage name="preference" covered={false}>
        <section className="settings-view" aria-label="设置" onChangeCapture={() => setSavedNotice(0)}>
          <div className="settings-page-shell">
            <header className="settings-header">
              <button type="button" className="mobile-settings-back" data-page-back onClick={() => dismiss(() => onMobileSectionChange?.())}>
                <CaretLeft size={19} weight="bold" />返回设置
              </button>
            </header>
            {services}
          </div>
        </section>
      </MobilePage>}
    </> : overview}
    {savedNotice > 0 && (
      <PlayerNotice className="settings-save-notice" role="status" key={savedNotice}
        text="已应用修改" icon={<CheckCircle aria-hidden="true" size={18} weight="fill" />}
        onDismiss={() => setSavedNotice(0)} compactAfterDelay={false} />
    )}
  </>;
}
