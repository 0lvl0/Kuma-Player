import { Pulse, ArrowsClockwise, CaretDown, CheckCircle, WarningCircle } from "@phosphor-icons/react";
import { useEffect, useState } from "react";
import type { PlaybackIncident, PlaybackResources } from "../../shared/playbackRuntime";
import type { NativeAudioState, NativePhase } from "../../shared/nativeAudio";
import { checkGateway } from "../tauri/mediaRecovery";
import "./playback-diagnostics.css";

const labels: Record<PlaybackIncident["kind"], string> = {
  upstream: "远端媒体请求失败", gateway: "本机媒体请求失败",
  "gateway-failed": "本机媒体服务无响应", "gateway-restarted": "本机媒体服务已重启",
  "network-error": "媒体连接中断", "source-error": "无法打开媒体", "decode-error": "解码失败",
  "network-change": "网络已切换", "audio-reset": "系统音频服务已重置",
  "headphones-removed": "音频设备断开，已暂停", "memory-warning": "系统提示内存不足",
  "interruption-ended": "系统音频中断结束", interrupted: "系统音频中断",
  offline: "网络已断开", online: "网络已恢复", resumed: "应用回到前台",
  stalled: "缓冲时间过长", retry: "正在重新加载媒体", "retry-failed": "重试未恢复播放",
  recovered: "播放已恢复",
};
const recovered = new Set(["recovered", "online", "gateway-restarted"]);
const failures = new Set(["gateway-failed", "retry-failed", "network-error", "source-error", "decode-error", "stalled", "offline"]);
const formatTime = new Intl.DateTimeFormat("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });

const transportLabel: Record<NativePhase, string> = {
  loading: "正在连接", waiting: "正在缓冲", playing: "播放中", paused: "已暂停", ended: "已播完",
  stopped: "空闲", error: "等待重试", web: "已切换播放方式",
};

function AudioStatus() {
  const bridge = window.dlsitePlayer.nativeAudio;
  const [line, setLine] = useState("");
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    let sequence = -1;
    let shown = "";
    const receive = (state: NativeAudioState | null) => {
      if (!live || !state || state.sequence <= sequence) return;
      sequence = state.sequence;
      const where = state.queueLength ? ` · 第 ${state.index + 1} / ${state.queueLength} 项` : "";
      const label = transportLabel[state.phase] + where;
      if (label !== shown) setLine(shown = label);
    };
    const off = bridge.onState(receive);
    void bridge.command({ op: "snapshot" }).then(receive).catch(() => {});
    return () => { live = false; off(); };
  }, [bridge]);
  if (!bridge || !line) return null;
  return <div className="playback-engine-info">
    <strong>系统音频 · {window.dlsitePlayer.platform === "android" ? "ExoPlayer" : "AVPlayer"}</strong>
    <span>{line}</span>
  </div>;
}

function cacheSize(bytes: number) {
  if (bytes === 0) return "0 B";
  return bytes < 1024 * 1024 ? `${Math.ceil(bytes / 1024)} KiB` : `${+(bytes / 1048576).toFixed(1)} MiB`;
}

function Resources({ stats }: { stats: PlaybackResources }) {
  return <details className="playback-resources">
    <summary>资源使用<span>缩略图 {cacheSize(stats.thumbnailBytes)}</span></summary>
    <dl>
      <div><dt>缩略图缓存 · {stats.thumbnailCount} 张</dt>
        <dd>{cacheSize(stats.thumbnailBytes)} / {cacheSize(stats.thumbnailByteLimit)}</dd></div>
      <div><dt>在线地址缓存 · {stats.remoteRoutes} 条</dt>
        <dd>{cacheSize(stats.remoteRouteBytes)} / {cacheSize(stats.remoteRouteByteLimit)}</dd></div>
      <div><dt>正在下载的分块</dt><dd>{stats.activeDownloads}</dd></div>
      {stats.activeDownloadBufferBytes !== undefined && stats.activeDownloadBufferByteLimit !== undefined &&
        <div><dt>分块缓冲预留</dt><dd>{cacheSize(stats.activeDownloadBufferBytes)} / {cacheSize(stats.activeDownloadBufferByteLimit)}</dd></div>}
      {stats.activeTransfers !== undefined && stats.transferLimit !== undefined &&
        <div><dt>分块和探测请求</dt><dd>{stats.activeTransfers} / {stats.transferLimit}</dd></div>}
      <div><dt>下一首预读</dt><dd>{stats.prefetchActive ? "进行中" : "空闲"}</dd></div>
      {stats.fullQueues !== undefined && <>
        <div><dt>原生音频与封面地址</dt><dd>{stats.nativeRoutes}</dd></div>
        <div><dt>队列更新</dt><dd>完整 {stats.fullQueues} 次 · 局部 {stats.queueEdits} 次</dd></div>
        <div><dt>后台进度采样</dt><dd>{stats.backgroundTicks} 次</dd></div>
      </>}
    </dl>
    <p>缓存大小只统计载荷，不含解码器和界面占用。次数从本次启动起累计，点“刷新”重新读取。</p>
  </details>;
}

function Timeline() {
  const api = window.dlsitePlayer.diagnostics!;
  const [rows, setRows] = useState<PlaybackIncident[]>([]);
  const [stats, setStats] = useState<PlaybackResources>();
  const [limit, setLimit] = useState(12);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([api.list(), api.resources?.().catch(() => undefined)])
      .then(([list, resources]) => { if (active) { setRows(list); setStats(resources); } })
      .catch(() => { if (active) setMessage("读取记录失败，请刷新。"); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [api]);

  const run = async (action: "clear" | "check" | "refresh") => {
    if (busy) return;
    setBusy(true);
    setConfirm(false);
    setMessage("");
    try {
      if (action === "clear") {
        await api.clear();
        setLimit(12);
      }
      if (action === "check") {
        const result = await checkGateway("manual");
        setMessage(!result ? "未连接到本机媒体服务，请稍后重试。" :
          result.restarted ? "本机媒体服务已重启。" : "本机媒体服务正常。远端连接取决于当前网络。");
      }
      const [list, resources] = await Promise.all([api.list(), api.resources?.().catch(() => undefined)]);
      setRows(list);
      setStats(resources);
    } catch { setMessage("操作失败，请稍后重试。"); }
    finally { setBusy(false); }
  };
  return <>
    {window.dlsitePlayer.isMobile && <AudioStatus />}
    {stats && <Resources stats={stats} />}
    <p className="playback-log-note">仅在本机保留最近 80 条记录，不含账号、媒体地址和作品名。</p>
    <div className="playback-log-actions">
      <button type="button" disabled={busy} className="settings-secondary-button" onClick={() => void run("check")}>
        检查本机服务
      </button>
      <button type="button" disabled={busy} className="settings-secondary-button" onClick={() => void run("refresh")}>
        <ArrowsClockwise aria-hidden="true" size={17} />刷新
      </button>
    </div>
    {message && <p role="status" className="playback-log-note">{message}</p>}
    {!rows.length && !message && <p role="status" className="playback-log-empty">{busy ? "正在读取记录…" : "暂无播放诊断记录"}</p>}
    {!!rows.length && <>
      <ol className="playback-log-list" aria-label="最近的播放事件" aria-busy={busy}>
        {rows.slice(0, limit).map(row => {
          const date = new Date(row.at);
          const ok = recovered.has(row.kind);
          const failed = row.code > 0 || failures.has(row.kind);
          const Icon = ok ? CheckCircle : failed ? WarningCircle : Pulse;
          return <li key={row.id}>
            <Icon aria-hidden="true" size={18} weight="bold" className={ok ? "is-success" : failed ? "is-error" : ""} />
            <span>{labels[row.kind]}{row.code > 0 && <b>HTTP {row.code}</b>}{row.count > 1 && <small>{row.count} 次</small>}</span>
            <time dateTime={date.toISOString()}>
              {date.toDateString() !== new Date().toDateString() && <>{date.getMonth()+1}/{date.getDate()} </>}
              {formatTime.format(date)}
            </time>
          </li>;
        })}
      </ol>
      <div className="playback-log-actions">
        {confirm ? <>
          <button type="button" className="settings-secondary-button" onClick={() => setConfirm(false)}>取消</button>
          <button type="button" className="settings-secondary-button is-error" onClick={() => void run("clear")}>确认清空记录</button>
        </> : <>
          {rows.length > limit && <button type="button" className="settings-secondary-button"
            onClick={() => setLimit(limit + 12)}>更早的记录</button>}
          <button type="button" className="playback-log-clear" disabled={busy} onClick={() => setConfirm(true)}>清空记录</button>
        </>}
      </div>
    </>}
  </>;
}

export function PlaybackDiagnostics() {
  const [expanded, setExpanded] = useState(Boolean(window.dlsitePlayer?.isMobile));
  const heading = <><Pulse aria-hidden="true" size={21} weight="bold" />播放诊断</>;
  return <section className="settings-card playback-log" aria-label="播放诊断">
    {window.dlsitePlayer.isMobile ? <h2 className="settings-card-title">{heading}</h2>
      : <button type="button" className="settings-card-title" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {heading}<CaretDown aria-hidden="true" size={16} />
      </button>}
    {expanded && <Timeline />}
  </section>;
}
