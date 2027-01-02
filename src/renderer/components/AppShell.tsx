import { readPreference, rememberPreference } from "../uiPreferences";
import {
  MusicNoteSimple,
  PencilSimple,
  Playlist,
  Trash,
  CaretDoubleLeft,
  CaretDoubleRight,
  ClockCounterClockwise,
  DownloadSimple,
  FilmStrip,
  Folder,
  Gear,
  Headphones,
  Heart,
  Plus,
  Waveform,
  type Icon,
} from "@phosphor-icons/react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { catalogScrollRoot } from "../hooks/useNearComicViewport";
import { AppUpdateContext, useAppUpdates } from "../hooks/useAppUpdates";
import { usePointerInput } from "../hooks/usePointerInput";
import { useCompactMobileLayout } from "../hooks/useCompactMobileLayout";
import type { CollectionSummary } from "./types";
import { useDarkAppearance } from "../appearance";
import { ContextMenu, menuPoint, type MenuPoint } from "./ContextMenu";
import type { EnqueueFile } from "../hooks/usePlaybackSession";
import { DesktopContextMenus } from "./DesktopContextMenus";
import { PlayerNotice } from "./PlayerNotice";
import { MobileTrackActions } from "../mobile/MobileTrackActions";
import appIcon from "../../../build/icon-source.png";
import darkAppIcon from "../../../build/icon-dark.png";

interface AppShellProps {
  showOffline?: boolean;
  onEnqueue?: EnqueueFile;
  children: ReactNode;
  showKikoeru?: boolean;
  showLocalLibrary?: boolean;
  showVoiceComics?: boolean;
  player: ReactNode;
  onManageCollection?: (collection: CollectionSummary, action: "rename" | "delete") => void;
  activeView: string;
  onNavigate: (view: string) => void;
  collections?: CollectionSummary[];
  favoriteCount?: number;
  creatingList?: boolean;
  onInteraction?: () => void;
  onCreateCollection?: (name: string) => void | Promise<void>;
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

const primaryNavItems: NavItem[] = [
  { id: "recent", label: "最近播放", icon: ClockCounterClockwise },
  { id: "library", label: "本地文件夹", icon: Folder },
];

const kikoeru = { id: "kikoeru", label: "Kikoeru", icon: Headphones, groupLabel: "Kikoeru 资料库" };
const asmr = { id: "asmr", label: "ASMR.ONE", icon: Waveform, groupLabel: "ASMR.ONE 资料库" };
const remoteNavGroups = [kikoeru, asmr];
const lastOnlineKey = "mobile.lastOnlineLibrary";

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
  showOffline,
  children,
  onEnqueue,
  showKikoeru = true,
  showLocalLibrary = false,
  showVoiceComics = false,
  player,
  onManageCollection,
  activeView,
  onNavigate,
  collections = [],
  favoriteCount = 0,
  onCreateCollection,
  creatingList = false,
  onInteraction,
  playerExpanded = false,
  playerPreview = false,
  playerImmersive = false,
  notice = null,
  onDismissNotice,
}: AppShellProps) {
  usePointerInput();
  const { updates, available } = useAppUpdates();
  const updateTitle = available ? "设置，有可用更新" : undefined;
  const mobile = window.dlsitePlayer?.isMobile;
  const workspaceRef = useRef<HTMLElement>(null);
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
  const [menu, setMenu] = useState<(MenuPoint & { id: number; source: HTMLButtonElement }) | null>(null);
  const target = menu && collections.find(item => item.id === menu.id);
  function manage(action: "rename" | "delete") {
    if (!menu || !target) return;
    menu.source.focus({ preventScroll: true });
    onManageCollection?.(target, action);
  }
  const tauri = window.dlsitePlayer?.isTauri;
  const creamPlayer = tauri && playerExpanded && !playerImmersive && !dark;
  const [isCreatingCollection, setIsCreatingCollection] = useState(false);
  const [collectionName, setCollectionName] = useState("");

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

  const beginCreateCollection = useCallback(() => {
    if (collapsed) {
      setCollapsed(false);
      rememberPreference(sidebarCollapsedKey, "false");
    }
    setIsCreatingCollection(true);
  }, [collapsed]);

  const submitCollection = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const name = collectionName.trim();
    if (!name) return;
    void onCreateCollection?.(name);
    setCollectionName("");
    setIsCreatingCollection(false);
  }, [collectionName, onCreateCollection]);

  const compact = useCompactMobileLayout();
  const groupLocal = compact || (showOffline && !showLocalLibrary);
  const currentTab = activeView === "asmr-playlists" ? "asmr"
    : activeView === "favorites" || activeView === "collections" || activeView.startsWith("collection:") ? "recent" : activeView;
  const online = currentTab === "asmr" || currentTab === "kikoeru";
  const local = currentTab === "offline" || currentTab === "library";
  // A switch in the page header or a wide iPad tab also sets the next phone destination.
  const lastOnline = useRef<string | null>(null);
  useEffect(() => {
    if (!mobile || (showKikoeru && !online)) return;
    const next = showKikoeru ? currentTab : "asmr";
    if (lastOnline.current === next) return;
    lastOnline.current = next;
    rememberPreference(lastOnlineKey, next);
  }, [currentTab, mobile, online, showKikoeru]);
  const openOnline = () => {
    const preferred = lastOnline.current ?? readPreference(lastOnlineKey);
    onNavigate(showKikoeru && preferred === "kikoeru" ? "kikoeru" : "asmr");
  };
  const tab = ({ id, icon: Icon, label }: NavItem, selected = currentTab === id, open = () => onNavigate(id)) =>
    <button key={id} type="button" aria-current={selected ? "page" : undefined} onClick={open}
      data-has-update={(id === "settings" && available) || undefined} title={id === "settings" ? updateTitle : undefined}>
      <Icon aria-hidden="true" size={24} weight={selected ? "fill" : "regular"} />{label}
    </button>;
  const workspace = <section className="workspace" ref={workspaceRef}>
    {notice ? (
      <PlayerNotice key={notice.kind + notice.text} text={notice.text} onDismiss={onDismissNotice}
        className={`app-notice ${notice.kind === "error" ? "app-notice-error" : "app-notice-info"}`} role="status" />
    ) : null}
    <AppUpdateContext.Provider value={updates}>{children}</AppUpdateContext.Provider>
  </section>;

  return (
    <main onClickCapture={onInteraction} onChangeCapture={onInteraction} data-preview={playerPreview || undefined} data-tauri-shell={tauri || undefined} data-cream-player={creamPlayer || undefined}
      className={`app-shell ${collapsed ? "sidebar-collapsed" : ""} ${playerExpanded ? "player-expanded" : ""} ${playerImmersive ? "player-immersive" : ""}`}>
      {mobile ? (
        <nav inert={playerExpanded} aria-hidden={playerExpanded || undefined} className="mobile-tabs" aria-label="资料库导航">
          {tab({ id: "recent", label: "播放列表", icon: Playlist })}
          {groupLocal
            ? (showOffline || showLocalLibrary) && tab({ id: showOffline ? "offline" : "library", label: "本地", icon: Folder }, local)
            : showOffline && tab({ id: "offline", label: "已缓存", icon: DownloadSimple })}
          {compact ? tab({ id: "online", label: "在线库", icon: Waveform }, online, openOnline)
            : <>{tab(asmr)}{showKikoeru && tab(kikoeru)}</>}
          {showVoiceComics && tab({ id: "voice-comic", label: "漫画", icon: FilmStrip })}
          {!groupLocal && showLocalLibrary && tab({ id: "library", label: "本机", icon: Folder })}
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
          <nav className="nav-list">
            {primaryNavItems.slice(0, 1).map(({ id, label, icon: NavIcon }) => (
              <button
                aria-current={activeView === id ? "page" : undefined}
                aria-label={label}
                className={`nav-item ${activeView === id ? "active" : ""}`}
                key={id}
                onClick={() => onNavigate(id)}
                title={label}
                type="button"
              >
                <NavIcon aria-hidden="true" className="nav-icon" size={22} />
                {!collapsed && <span className="nav-label">{label}</span>}
              </button>
            ))}
            {remoteNavGroups.map(({ id, label, icon: NavIcon, groupLabel }) => {
              if (id === "kikoeru" && !showKikoeru) return null;
              const current = activeView === id || (id === "asmr" && activeView === "asmr-playlists");
              return (
                <div className="nav-tree" role="group" aria-label={groupLabel} key={id}>
                  <button
                    aria-current={current ? "page" : undefined}
                    aria-label={label}
                    className={`nav-item ${current ? "active" : ""}`}
                    onClick={() => onNavigate(id)}
                    title={label}
                    type="button"
                  >
                    <NavIcon aria-hidden="true" className="nav-icon" size={23} weight={current ? "fill" : "regular"} />
                    {!collapsed && <span className="nav-label">{label}</span>}
                  </button>
                </div>
              );
            })}
            {showVoiceComics && <button
              aria-current={activeView === "voice-comic" ? "page" : undefined}
              aria-label="音声漫画"
              className={`nav-item ${activeView === "voice-comic" ? "active" : ""}`}
              onClick={() => onNavigate("voice-comic")}
              title="音声漫画"
              type="button"
            >
              <FilmStrip aria-hidden="true" className="nav-icon" size={23} weight={activeView === "voice-comic" ? "fill" : "regular"} />
              {!collapsed && <span className="nav-label">音声漫画</span>}
            </button>}
            {primaryNavItems.slice(1).map(({ id, label, icon: NavIcon }) => (
              <button
                aria-current={activeView === id ? "page" : undefined}
                aria-label={label}
                className={`nav-item ${activeView === id ? "active" : ""}`}
                key={id}
                onClick={() => onNavigate(id)}
                title={label}
                type="button"
              >
                <NavIcon aria-hidden="true" className="nav-icon" size={22} />
                {!collapsed && <span className="nav-label">{label}</span>}
              </button>
            ))}
          </nav>
          <div className="collection-nav" aria-label="Kuma 播放列表">
            {!collapsed ? (
              <div className="collection-nav-header">
                <span>{creatingList ? "正在创建列表…" : "Kuma 播放列表"}</span>
                <button aria-label={creatingList ? "正在创建列表" : "新建列表"} aria-busy={creatingList} disabled={creatingList} title="新建列表" onClick={beginCreateCollection} type="button">
                  <Plus aria-hidden="true" size={17} />
                </button>
              </div>
            ) : (
              <button
                aria-label="新建列表" disabled={creatingList} aria-busy={creatingList}
                className="nav-item"
                onClick={beginCreateCollection}
                title="新建列表"
                type="button"
              >
                <Plus aria-hidden="true" className="nav-icon" size={21} />
              </button>
            )}
            {!collapsed && isCreatingCollection ? (
              <form className="collection-create-form" onSubmit={submitCollection}>
                <label>
                  <span>列表名称</span>
                  <input
                    autoFocus
                    name="collectionName"
                    onChange={(event) => setCollectionName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key !== "Escape") return;
                      event.stopPropagation();
                      if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                      setCollectionName("");
                      setIsCreatingCollection(false);
                    }}
                    placeholder="新列表"
                    value={collectionName}
                  />
                </label>
                <div>
                  <button disabled={!collectionName.trim()} type="submit">创建列表</button>
                  <button
                    onClick={() => {
                      setCollectionName("");
                      setIsCreatingCollection(false);
                    }}
                    type="button"
                  >
                    取消
                  </button>
                </div>
              </form>
            ) : null}
            <div className="collection-nav-list">
              <button type="button" aria-label="我喜欢的" title="我喜欢的"
                aria-current={activeView === "favorites" ? "page" : undefined}
                className={`nav-item collection-nav-item favorites-nav-item ${activeView === "favorites" ? "active" : ""}`}
                onClick={() => onNavigate("favorites")}>
                <Heart aria-hidden="true" className="nav-icon" size={20} weight="fill" />
                {!collapsed && <>
                  <span className="nav-label">我喜欢的</span>
                  <span className="collection-count">{favoriteCount}</span>
                </>}
              </button>
              {showOffline && <button type="button" aria-current={activeView === "offline" ? "page" : undefined}
                className={`nav-item collection-nav-item ${activeView === "offline" ? "active" : ""}`}
                aria-label="本地缓存" title="本地缓存" onClick={() => onNavigate("offline")}>
                <DownloadSimple aria-hidden="true" className="nav-icon" size={20} />
                {!collapsed && <span className="nav-label">本地缓存</span>}
              </button>}
              {collections.map((collection) => {
                const id = `collection:${collection.id}`;
                return (
                  <button
                    aria-current={activeView === id ? "page" : undefined}
                    aria-label={collection.name}
                    className={`nav-item collection-nav-item ${activeView === id ? "active" : ""}`}
                    key={collection.id}
                    data-menu-open={menu?.id === collection.id || undefined}
                    onContextMenu={onManageCollection ? event => setMenu({
                      ...menuPoint(event), id: collection.id, source: event.currentTarget,
                    }) : undefined}
                    onClick={() => onNavigate(id)}
                    title={collection.name}
                    type="button"
                  >
                    <MusicNoteSimple aria-hidden="true" className="nav-icon" size={20} />
                    {!collapsed ? (
                      <>
                        <span className="nav-label">{collection.name}</span>
                        <span className="collection-count">{collection.workIds.length}</span>
                      </>
                    ) : null}
                  </button>
                );
              })}
            </div>
          </div>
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
      {menu && target && <ContextMenu point={menu} label="列表操作"
        onClose={() => setMenu(null)} onEscape={() => menu.source.focus({ preventScroll: true })}>
        <button type="button" role="menuitem" onClick={() => manage("rename")}>
          <PencilSimple size={17} aria-hidden="true" />重命名
        </button>
        <button type="button" role="menuitem" className="context-delete" onClick={() => manage("delete")}>
          <Trash size={17} aria-hidden="true" />删除列表
        </button>
      </ContextMenu>}
    </main>
  );
}
