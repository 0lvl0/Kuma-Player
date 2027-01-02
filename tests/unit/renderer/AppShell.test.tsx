import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../../../src/renderer/components/AppShell";

describe("AppShell", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it.each([true, false])("移动端始终合并本地和在线入口并高亮当前页，紧凑布局 %s", compact => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: compact && query.includes("max-width"), addEventListener() {}, removeEventListener() {},
    }));
    try {
      const onNavigate = vi.fn();
      const openLocal = vi.fn();
      const shell = (activeView: string) =>
        <AppShell activeView={activeView} onNavigate={onNavigate} onOpenLocal={openLocal}
          showVoiceComics player={null}><div /></AppShell>;
      const app = render(shell("offline"));
      const nav = within(screen.getByRole("navigation", { name: "资料库导航" }));
      const current = () => nav.getByRole("button", { current: "page" });
      expect(nav.getAllByRole("button").map(button => button.textContent))
        .toEqual(["播放列表", "本地", "在线库", "音声漫画", "设置"]);
      expect(current()).toHaveTextContent("本地");
      app.rerender(shell("library"));
      expect(current()).toHaveTextContent("本地");
      fireEvent.click(current());
      expect(openLocal).toHaveBeenCalledOnce();
      app.rerender(shell("kikoeru"));
      expect(current()).toHaveTextContent("在线库");
      app.rerender(shell("asmr-playlists"));
      expect(current()).toHaveTextContent("在线库");
      app.rerender(shell("favorites"));
      expect(current()).toHaveTextContent("播放列表");
      app.rerender(shell("voice-comic"));
      expect(current()).toHaveAccessibleName("音声漫画");
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([true, false])("在线库默认进 ASMR.ONE，重启保留 Kikoeru，隐藏后恢复 ASMR.ONE，移动端 %s", mobile => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: mobile });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: mobile && query.includes("max-width"), addEventListener() {}, removeEventListener() {},
    }));
    try {
      const key = mobile ? "mobile.lastOnlineLibrary" : "desktop.lastOnlineLibrary";
      const otherKey = mobile ? "desktop.lastOnlineLibrary" : "mobile.lastOnlineLibrary";
      localStorage.setItem(otherKey, "kikoeru");
      const onNavigate = vi.fn();
      const shell = (activeView: string, showKikoeru = true) =>
        <AppShell activeView={activeView} showKikoeru={showKikoeru} onNavigate={onNavigate} player={null}>
          <div />
        </AppShell>;
      const enter = () => fireEvent.click(screen.getByRole("button", { name: "在线库" }));
      const app = render(shell("recent"));
      expect(screen.getByRole("button", { name: mobile ? "本地" : "本地音声" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "音声漫画" })).toBeNull();
      enter();
      expect(onNavigate).toHaveBeenLastCalledWith("asmr");
      app.rerender(shell("kikoeru"));
      expect(screen.getByRole("button", { current: "page" })).toHaveAccessibleName("在线库");
      expect(localStorage.getItem(key)).toBe("kikoeru");
      app.unmount();
      const restarted = render(shell("recent"));
      enter();
      expect(onNavigate).toHaveBeenLastCalledWith("kikoeru");
      restarted.rerender(shell("settings", false));
      enter();
      expect(onNavigate).toHaveBeenLastCalledWith("asmr");
      restarted.rerender(shell("recent"));
      enter();
      expect(onNavigate).toHaveBeenLastCalledWith("asmr");
      expect(localStorage.getItem(key)).toBe("asmr");
      expect(localStorage.getItem(otherKey)).toBe("kikoeru");
    } finally { vi.unstubAllGlobals(); }
  });

  it("触摸弹层后，列表从静止鼠标下经过不会恢复悬停，移动鼠标才恢复", () => {
    const { unmount } = render(<AppShell activeView="recent" onNavigate={vi.fn()} player={null}>
      <button>作品</button>
    </AppShell>);
    const root = document.documentElement;
    const row = screen.getByText("作品");
    const pointer = (target: HTMLElement, type: string, pointerType: string) =>
      fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true }), { pointerType }));
    pointer(row, "pointermove", "mouse");
    expect(root).toHaveAttribute("data-mouse-hover");
    pointer(document.body, "pointerdown", "touch");
    fireEvent.mouseOver(row);
    pointer(row, "pointerover", "mouse");
    expect(root).not.toHaveAttribute("data-mouse-hover");
    pointer(row, "pointermove", "mouse");
    expect(root).toHaveAttribute("data-mouse-hover");
    unmount();
    pointer(document.body, "pointermove", "mouse");
    expect(root).not.toHaveAttribute("data-mouse-hover");
  });

  it("全局拦截右键，空白、固定导航和弹窗背景不弹菜单，仅展示本区域可用的操作", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    try {
      const toggle = vi.fn();
      render(<AppShell activeView="recent" onNavigate={vi.fn()} player={
        <footer data-context-menu="播放控制">
          <button data-context-action="pause" onClick={toggle}>暂停媒体</button>
          <button data-context-action="next" disabled>下一项</button>
        </footer>}>
        <div onContextMenu={event => event.preventDefault()}>内部菜单</div>
      </AppShell>);
      for (const target of [document.body, screen.getByRole("main"), screen.getByText("内部菜单"),
        screen.getByRole("button", { name: "播放列表" }), screen.getByRole("button", { name: "设置" })]) {
        expect(fireEvent.contextMenu(target)).toBe(false);
        expect(screen.queryByRole("menu")).toBeNull();
      }
      expect(fireEvent.contextMenu(screen.getByText("暂停媒体"))).toBe(false);
      const popup = screen.getByRole("menu", { name: "播放控制" });
      expect(within(popup).getAllByRole("menuitem")).toHaveLength(1);
      fireEvent.click(within(popup).getByRole("menuitem", { name: "暂停" }));
      expect(toggle).toHaveBeenCalledOnce();
      expect(popup).not.toBeInTheDocument();
    } finally { vi.unstubAllGlobals(); }
  });

  it("编辑菜单不会触发自动保存，密码框没有剪切和复制", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    try {
      const save = vi.fn();
      render(<AppShell activeView="settings" onNavigate={vi.fn()} player={null}>
        <input aria-label="名称" defaultValue="小熊" onBlur={save} />
        <input aria-label="密码" type="password" defaultValue="secret" />
      </AppShell>);
      const field = screen.getByLabelText("名称") as HTMLInputElement;
      field.focus();
      field.select();
      expect(fireEvent.contextMenu(field)).toBe(false);
      expect(screen.getByRole("menu", { name: "文本编辑" })).toHaveTextContent("剪切复制粘贴全选");
      expect(field).toHaveFocus();
      expect(fireEvent.keyDown(field, { key: "Escape" })).toBe(false);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(save).not.toHaveBeenCalled();
      const password = screen.getByLabelText("密码") as HTMLInputElement;
      password.focus();
      password.select();
      expect(fireEvent.contextMenu(password)).toBe(false);
      expect(screen.getByRole("menu").textContent).toBe("粘贴全选");
    } finally { vi.unstubAllGlobals(); }
  });

  it("opens settings from the product logo at the top of the sidebar", () => {
    const onNavigate = vi.fn();
    render(
      <AppShell activeView="settings" onNavigate={onNavigate} player={<div />}>
        <div />
      </AppShell>,
    );

    const settings = screen.getByRole("button", { name: "设置" });
    expect(within(settings).getByAltText("Kuma Player")).toBeInTheDocument();
    expect(settings).toHaveAttribute("aria-current", "page");
    fireEvent.click(settings);
    expect(onNavigate).toHaveBeenCalledWith("settings");
  });

  it("桌面侧栏只列出四个主入口，播放列表默认进入最近播放，本地音声默认进入本机文件", () => {
    const onNavigate = vi.fn();
    render(<AppShell activeView="recent" onNavigate={onNavigate} showVoiceComics player={null}><div /></AppShell>);
    const nav = within(screen.getByRole("navigation"));
    expect(nav.getAllByRole("button").map(button => button.textContent))
      .toEqual(["播放列表", "本地音声", "在线库", "音声漫画"]);
    expect(nav.getByRole("button", { current: "page" })).toHaveAccessibleName("播放列表");
    expect(screen.queryByRole("button", { name: "新建列表" })).toBeNull();
    expect(screen.queryByText("Kuma 播放列表")).toBeNull();
    fireEvent.click(nav.getByRole("button", { name: "播放列表" }));
    expect(onNavigate).toHaveBeenLastCalledWith("recent");
    fireEvent.click(nav.getByRole("button", { name: "本地音声" }));
    expect(onNavigate).toHaveBeenLastCalledWith("library");
  });

  it("桌面端各子页只高亮所属的主入口，本地音声优先交给 onOpenLocal 打开", () => {
    const onNavigate = vi.fn();
    const openLocal = vi.fn();
    const shell = (activeView: string) =>
      <AppShell activeView={activeView} onNavigate={onNavigate} onOpenLocal={openLocal} player={null}>
        <div />
      </AppShell>;
    const app = render(shell("recent"));
    const nav = within(screen.getByRole("navigation"));
    const current = () => nav.getByRole("button", { current: "page" });
    for (const page of ["favorites", "collections", "collection:1"]) {
      app.rerender(shell(page));
      expect(current()).toHaveAccessibleName("播放列表");
    }
    for (const page of ["asmr", "kikoeru"]) {
      app.rerender(shell(page));
      expect(current()).toHaveAccessibleName("在线库");
    }
    for (const page of ["library", "offline"]) {
      app.rerender(shell(page));
      expect(current()).toHaveAccessibleName("本地音声");
    }
    fireEvent.click(current());
    expect(openLocal).toHaveBeenCalledOnce();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("marks only the video detail shell as immersive while keeping the player mounted", () => {
    const { container } = render(
      <AppShell
        activeView="library"
        onNavigate={vi.fn()}
        player={<div data-testid="mounted-player" />}
        playerExpanded
        playerImmersive
      >
        <div />
      </AppShell>,
    );

    expect(container.querySelector("main")).toHaveClass("app-shell", "player-expanded", "player-immersive");
    expect(screen.getByTestId("mounted-player")).toBeInTheDocument();
  });

  it("collapses sidebar when toggle button is clicked", () => {
    render(
      <AppShell activeView="library" showVoiceComics onNavigate={vi.fn()} player={<div />}>
        <div />
      </AppShell>,
    );

    const toggleBtn = screen.getByRole("button", { name: "收起侧边栏" });
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggleBtn);

    expect(screen.getByRole("button", { name: "展开侧边栏" })).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem("sidebar.collapsed")).toBe("true");
    expect(within(screen.getByRole("button", { name: "设置" })).getByAltText("Kuma Player")).toBeInTheDocument();
    for (const name of ["播放列表", "本地音声", "在线库", "音声漫画"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("title", name);
    }
    expect(screen.getByRole("button", { current: "page" })).toHaveAccessibleName("本地音声");
  });

  it("音声漫画独立于在线库，点击各入口进入相应页面", () => {
    const onNavigate = vi.fn();
    render(<AppShell showVoiceComics activeView="voice-comic" onNavigate={onNavigate} player={null}><div /></AppShell>);
    const nav = within(screen.getByRole("navigation"));
    const comics = nav.getByRole("button", { name: "音声漫画" });
    expect(nav.getByRole("button", { current: "page" })).toBe(comics);
    fireEvent.click(comics);
    expect(onNavigate).toHaveBeenLastCalledWith("voice-comic");
    fireEvent.click(nav.getByRole("button", { name: "在线库" }));
    expect(onNavigate).toHaveBeenLastCalledWith("asmr");
  });

  it("直接进入 ASMR.ONE 歌单后更新在线库记忆，侧栏折叠后仍高亮并可返回 ASMR.ONE", () => {
    localStorage.setItem("desktop.lastOnlineLibrary", "kikoeru");
    const onNavigate = vi.fn();
    render(<AppShell activeView="asmr-playlists" onNavigate={onNavigate} player={null}><div /></AppShell>);
    const nav = within(screen.getByRole("navigation"));
    const online = () => nav.getByRole("button", { name: "在线库" });
    expect(nav.getByRole("button", { current: "page" })).toBe(online());
    expect(localStorage.getItem("desktop.lastOnlineLibrary")).toBe("asmr");
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    expect(online()).toHaveClass("active");
    expect(online()).toHaveAttribute("aria-current", "page");
    fireEvent.click(online());
    expect(onNavigate).toHaveBeenLastCalledWith("asmr");
  });
});
