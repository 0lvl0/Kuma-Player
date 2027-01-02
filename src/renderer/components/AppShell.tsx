import { readPreference, rememberPreference } from "../uiPreferences";
import {
  Playlist,
  CaretDoubleLeft,
  CaretDoubleRight,
  FilmStrip,
  Folder,
  Gear,
  Waveform,
  type Icon,
} from "@phosphor-icons/react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { catalogScrollRoot } from "../hooks/useNearComicViewport";
import { AppUpdateContext, useAppUpdates } from "../hooks/useAppUpdates";
import { usePointerInput } from "../hooks/usePointerInput";
import { useLibrarySwitchMotion } from "../mobile/librarySwitchMotion";
import { useDarkAppearance } from "../appearance";
import type { EnqueueFile } from "../hooks/usePlaybackSession";
import { DesktopContextMenus } from "./DesktopContextMenus";
import { PlayerNotice } from "./PlayerNotice";
import { MobileTrackActions } from "../mobile/MobileTrackActions";
import appIcon from "../../../build/icon-source.png";
import darkAppIcon from "../../../build/icon-dark.png";

interface AppShellProps {
  onEnqueue?: EnqueueFile;
  children: ReactNode;
  showKikoeru?: boolean;
  onOpenLocal?: () => void;
  showVoiceComics?: boolean;
  player: ReactNode;
  activeView: string;
  onNavigate: (view: string) => void;
  onInteraction?: () => void;
  playerExpanded?: boolean;
  playerPreview?: boolean;
  playerImmersive?: boolean;
  notice?: { kind: "info" | "error"; text: string } | null;
  onDismissNotice?: () => void;
}

interface NavItem {
  id: string;
  label: string;
  icon: Icon;
}

const sidebarCollapsedKey = "sidebar.collapsed";

function readSidebarCollapsed(): boolean {
  return readPreference(sidebarCollapsedKey) === "true";
}

// WebView2 sends wheel input to <html> while the crossfade covers the catalog.
// Leave the snapshot in place to block clicks, and scroll only the list under the pointer.
function scrollDuringSidebarTransition(workspace: HTMLElement, transition: ViewTransition) {
  const wheel = (event: WheelEvent) => {
    if (event.target !== document.documentElement || event.defaultPrevented || event.ctrlKey ||
        event.shiftKey || event.altKey || event.metaKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
    for (const list of workspace.querySelectorAll<HTMLElement>(catalogScrollRoot)) {
      if (list.closest("[inert], [hidden]")) continue;
      const rect = list.getBoundingClientRect();
      if (event.clientX < rect.left || event.clientX >= rect.right ||
          event.clientY < rect.top || event.clientY >= rect.bottom) continue;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientHeight : 1;
      list.scrollTop += event.deltaY * unit;
      return;
    }
  };
  window.addEventListener("wheel", wheel, { passive: true });
  const stop = () => window.removeEventListener("wheel", wheel);
  void transition.finished.then(stop, stop);
}

export function AppShell({
  children,
  onEnqueue,
  showKikoeru = true,
  onOpenLocal,
  showVoiceComics = false,
  player,
  activeView,
  onNavigate,
  onInteraction,
  playerExpanded = false,
  playerPreview = false,
  playerImmersive = false,
  notice = null,
  onDismissNotice,
}: AppShellProps) {
  usePointerInput();
  const { updates, available, reminder } = useAppUpdates();
  const updateTitle = available ? "设置，有可用更新" : undefined;
  const mobile = window.dlsitePlayer?.isMobile;
  const { ref: workspaceRef, onClickCapture: captureSwitch } = useLibrarySwitchMotion();
  const showReminder = !!reminder && !notice && !playerExpanded;
  useEffect(() => {
    if (!showReminder || !updates) return;
    let timer: number | undefined;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!document.hidden) timer = window.setTimeout(updates.dismissReminder, 10_000);
    };
    schedule();
    document.addEventListener("visibilitychange", schedule);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [showReminder, reminder, updates]);
  function viewUpdate() {
    flushSync(() => {
      updates?.dismissReminder();
      onNavigate("settings");
    });
    workspaceRef.current?.querySelector(".software-updates")?.scrollIntoView?.({ block: "start" });
  }
  // Native scrolling moves many cards under a stationary pointer. Only
  // change styles at the boundaries of a scroll, without a React render.
  useEffect(() => {
    const root = workspaceRef.current;
    if (!root || mobile) return;
    let moving: HTMLElement | undefined;
    let idle: number | undefined;
    const stop = () => {
      window.clearTimeout(idle);
      moving?.removeAttribute("data-catalog-scrolling");
      moving = undefined;
    };
    const scroll = ({ target }: Event) => {
      if (!(target instanceof HTMLElement) || !target.matches(catalogScrollRoot + ", .detail-stack")) return;
      if (moving !== target) {
        stop();
        moving = target;
        moving.dataset.catalogScrolling = "";
      }
      window.clearTimeout(idle);
      idle = window.setTimeout(stop, 110);
    };
    root.addEventListener("scroll", scroll, { passive: true, capture: true });
    return () => { root.removeEventListener("scroll", scroll, true); stop(); };
  }, [mobile]);
  const [collapsed, setCollapsed] = useState(readSidebarCollapsed);
  const dark = useDarkAppearance(playerExpanded && !playerPreview);
  const tauri = window.dlsitePlayer?.isTauri;
  const creamPlayer = tauri && playerExpanded && !playerImmersive && !dark;
  const toggleCollapsed = useCallback(() => {
    const toggle = () => setCollapsed((prev) => {
      const next = !prev;
      rememberPreference(sidebarCollapsedKey, String(next));
      return next;
    });
    // Crossfade the two finished layouts. Animating the column width forces
    // the catalog to measure, wrap and restore its anchor on every frame.
    if (!document.startViewTransition || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      || workspaceRef.current?.querySelector("video")) return toggle();
    const transition = document.startViewTransition(() => flushSync(toggle));
    if (window.dlsitePlayer?.platform === "win32" && workspaceRef.current) {
      scrollDuringSidebarTransition(workspaceRef.current, transition);
    }
    void transition.ready.catch(() => {}); // A second toggle can supersede the first.
  }, []);

  const currentTab = activeView === "asmr-playlists" ? "asmr"
    : activeView === "favorites" || activeView === "collections" || activeView.startsWith("collection:") ? "recent" : activeView;
  const online = currentTab === "asmr" || currentTab === "kikoeru";
  const local = currentTab === "offline" || currentTab === "library";
  // Remember the source even when navigation came from outside the online tab.
  const lastOnlineKey = mobile ? "mobile.lastOnlineLibrary" : "desktop.lastOnlineLibrary";
  const lastOnline = useRef<string | null>(null);
  useEffect(() => {
    if (showKikoeru && !online) return;
    const next = showKikoeru ? currentTab : "asmr";
    if (lastOnline.current === next) return;
    lastOnline.current = next;
    rememberPreference(lastOnlineKey, next);
  }, [currentTab, lastOnlineKey, online, showKikoeru]);
  const openOnline = () => {
    const preferred = lastOnline.current ?? readPreference(lastOnlineKey);
    onNavigate(showKikoeru && preferred === "kikoeru" ? "kikoeru" : "asmr");
  };
  const tab = ({ id, icon: Icon, label }: NavItem, selected = currentTab === id, open = () => onNavigate(id)) =>
    <button key={id} type="button" aria-current={selected ? "page" : undefined} onClick={open}
      aria-label={label} className={mobile ? undefined : selected ? "nav-item active" : "nav-item"}
      data-has-update={(id === "settings" && available) || undefined} title={mobile ? id === "settings" ? updateTitle : undefined : label}>
      <Icon aria-hidden="true" className={mobile ? undefined : "nav-icon"} size={mobile ? 24 : 23} weight={selected ? "fill" : "regular"} />
      {mobile ? label : !collapsed && <span className="nav-label">{label}</span>}
    </button>;
  const libraries = <>
    {tab({ id: "recent", label: "播放列表", icon: Playlist })}
    {tab({ id: "library", label: mobile ? "本地" : "本地音声", icon: Folder }, local, onOpenLocal)}
    {tab({ id: "online", label: "在线库", icon: Waveform }, online, openOnline)}
    {showVoiceComics && tab({ id: "voice-comic", label: "音声漫画", icon: FilmStrip })}
  </>;
  const workspace = <section className="workspace" ref={workspaceRef} onClickCapture={captureSwitch}>
    {notice ? (
      <PlayerNotice key={notice.kind + notice.text} text={notice.text} onDismiss={onDismissNotice}
        className={`app-notice ${notice.kind === "error" ? "app-notice-error" : "app-notice-info"}`} role="status" />
    ) : showReminder && reminder && <PlayerNotice className="app-notice update-reminder" role="status"
      text={`发现新版本 ${reminder.version} · Build ${reminder.build}`} compactAfterDelay={false}
      onDismiss={updates?.dismissReminder}
      retry={<button type="button" className="notice-retry" onClick={viewUpdate}>查看更新</button>} />}
    <AppUpdateContext.Provider value={updates}>{children}</AppUpdateContext.Provider>
  </section>;

  return (
    <main onClickCapture={onInteraction} onChangeCapture={onInteraction} data-preview={playerPreview || undefined} data-tauri-shell={tauri || undefined} data-cream-player={creamPlayer || undefined}
      className={`app-shell ${collapsed ? "sidebar-collapsed" : ""} ${playerExpanded ? "player-expanded" : ""} ${playerImmersive ? "player-immersive" : ""}`}>
      {mobile ? (
        <nav inert={playerExpanded} aria-hidden={playerExpanded || undefined} className="mobile-tabs" aria-label="资料库导航">
          {libraries}
          {tab({ id: "settings", label: "设置", icon: Gear })}
        </nav>
      ) : <aside className="sidebar" aria-label="资料库导航">
        <button
          aria-current={activeView === "settings" ? "page" : undefined}
          aria-label="设置"
          className="brand-settings"
          onClick={() => onNavigate("settings")}
          title={updateTitle ?? "设置"}
          type="button"
        >
          <img src={dark ? darkAppIcon : appIcon} alt="Kuma Player" />
          {!collapsed && <span>Kuma Player</span>}
        </button>
        <div className="sidebar-scroll" id="sidebar-navigation">
          <nav className="nav-list">{libraries}</nav>
        </div>
        <div className="sidebar-footer">
          <button
            aria-label="偏好设置"
            aria-current={activeView === "settings" ? "page" : undefined}
            className={`nav-item ${activeView === "settings" ? "active" : ""}`}
            onClick={() => onNavigate("settings")}
            data-has-update={available || undefined}
            title={available ? "偏好设置，有可用更新" : "偏好设置"}
            type="button"
          >
            <Gear aria-hidden="true" className="nav-icon" size={20} />
            {!collapsed && <span className="nav-label">设置</span>}
          </button>
          <button
            aria-controls="sidebar-navigation"
            aria-expanded={!collapsed}
            aria-label={collapsed ? "展开侧边栏" : "收起侧边栏"}
            className="sidebar-toggle"
            onClick={toggleCollapsed}
            type="button"
            title={collapsed ? "展开侧边栏" : "收起侧边栏"}
          >
            {collapsed ? <CaretDoubleRight aria-hidden="true" size={17} /> : <CaretDoubleLeft aria-hidden="true" size={17} />}
          </button>
        </div>
      </aside>}
      {mobile && onEnqueue
        ? <MobileTrackActions onEnqueue={onEnqueue}>{workspace}</MobileTrackActions>
        : workspace}
      {player}
      {tauri && !mobile && <DesktopContextMenus onEnqueue={onEnqueue} />}
    </main>
  );
}
