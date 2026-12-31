import { Component, StrictMode, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { version } from "../../package.json";
import { channels } from "../main/ipc/channels";
import "./render-recovery.css";

type Entry = "main" | "voice-comic-web" | "subtitle";

function Recovery({ entry, retry }: { entry: Exclude<Entry, "subtitle">; retry: () => void }) {
  const [details] = useState(() => {
    const host = entry === "main" ? window.dlsitePlayer?.platform : undefined;
    const platform = host && ["darwin", "win32", "linux", "ios", "android"].includes(host) ? host : "web";
    return JSON.stringify({ version, platform, entry, time: new Date().toISOString() });
  });
  const [copy, setCopy] = useState<"ready" | "done" | "manual">("ready");

  async function copyDetails() {
    try {
      await navigator.clipboard.writeText(details);
      setCopy("done");
    } catch {
      setCopy("manual");
    }
  }

  return (
    <main className="render-recovery">
      <div>
        <div role="alert">
          <h1>暂时无法显示页面</h1>
          <p>请先重试。如果问题仍然存在，请重新加载页面。</p>
        </div>
        <div className="render-recovery-actions">
          <button type="button" onClick={retry}>重试</button>
          <button type="button" onClick={() => window.location.reload()}>重新加载</button>
          <button type="button" onClick={copyDetails}>复制诊断信息</button>
        </div>
        <p role="status">{copy === "manual" ? "无法访问剪贴板，请手动复制下方信息。"
          : copy === "done" ? "已复制版本、平台、出错入口和时间。" : "诊断信息仅包含版本、平台、出错入口和时间。"}</p>
        {copy === "manual" && <textarea aria-label="诊断信息" readOnly rows={4} value={details}
          onFocus={event => event.currentTarget.select()} />}
      </div>
    </main>
  );
}

class RenderBoundary extends Component<{ entry: Entry; children: ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() { return { failed: true }; }

  componentDidCatch() {
    // The overlay is non-focusable. Never put a recovery prompt on top of other apps.
    try {
      if (this.props.entry === "subtitle") {
        window.subtitleOverlayHost?.dismissAfterFailure?.();
      } else if (this.props.entry === "main" && window.dlsitePlayer?.isTauri && !window.dlsitePlayer.isMobile) {
        void window.dlsitePlayer.invoke(channels.subtitleWindowHide).catch(() => {});
      }
    } catch { /* Keep recovery usable even if the host bridge failed. */ }
  }

  render() {
    if (!this.state.failed) return this.props.children;
    if (this.props.entry === "subtitle") return null;
    return <Recovery entry={this.props.entry} retry={() => this.setState({ failed: false })} />;
  }
}

export function renderWithRecovery(entry: Entry, children: ReactNode) {
  const root = createRoot(document.getElementById(entry === "subtitle" ? "subtitle-root" : "root")!, {
    // React's default handler prints the original exception and component stack.
    onCaughtError() {},
  });
  root.render(<StrictMode><RenderBoundary entry={entry}>{children}</RenderBoundary></StrictMode>);
  return root;
}
