import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppShell } from "../../../src/renderer/components/AppShell";

describe("AppShell", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it.each([true, false])("移动端本地和在线入口按布局分组并高亮当前页，紧凑布局 %s", compact => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: compact && query.includes("max-width"), addEventListener() {}, removeEventListener() {},
    }));
    try {
      const onNavigate = vi.fn();
      const shell = (activeView: string, showLocalLibrary = true, showOffline = true) =>
        <AppShell activeView={activeView} onNavigate={onNavigate} showOffline={showOffline}
          showVoiceComics showLocalLibrary={showLocalLibrary} player={null}><div /></AppShell>;
      const app = render(shell("offline"));
      const nav = within(screen.getByRole("navigation", { name: "资料库导航" }));
      const current = () => nav.getByRole("button", { current: "page" });
      expect(nav.getAllByRole("button").map(button => button.textContent)).toEqual(compact
        ? ["播放列表", "本地", "在线库", "漫画", "设置"]
        : ["播放列表", "已缓存", "ASMR.ONE", "Kikoeru", "漫画", "本机", "设置"]);
      expect(current()).toHaveTextContent(compact ? "本地" : "已缓存");
      app.rerender(shell("library"));
      expect(current()).toHaveTextContent(compact ? "本地" : "本机");
      fireEvent.click(current());
      expect(onNavigate).toHaveBeenLastCalledWith(compact ? "offline" : "library");
      app.rerender(shell("library", false));
      expect(current()).toHaveTextContent("本地");
      fireEvent.click(current());
      expect(onNavigate).toHaveBeenLastCalledWith("offline");
      app.rerender(shell("library", true, false));
      fireEvent.click(current());
      expect(onNavigate).toHaveBeenLastCalledWith("library");
      app.rerender(shell("kikoeru"));
      expect(current()).toHaveTextContent(compact ? "在线库" : "Kikoeru");
      app.rerender(shell("asmr-playlists"));
      expect(current()).toHaveTextContent(compact ? "在线库" : "ASMR.ONE");
      app.rerender(shell("favorites"));
      expect(current()).toHaveTextContent("播放列表");
    } finally { vi.unstubAllGlobals(); }
  });

  it("手机在线库默认进 ASMR.ONE，重启保留 Kikoeru，隐藏 Kikoeru 后恢复 ASMR.ONE", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("max-width"), addEventListener() {}, removeEventListener() {},
    }));
    try {
      const onNavigate = vi.fn();
      const shell = (activeView: string, showKikoeru = true) =>
        <AppShell activeView={activeView} showKikoeru={showKikoeru} onNavigate={onNavigate} player={null}>
          <div />
        </AppShell>;
      const enter = () => fireEvent.click(screen.getByRole("button", { name: "在线库" }));
      const app = render(shell("recent"));
      expect(screen.queryByRole("button", { name: "本地" })).toBeNull();
      expect(screen.queryByRole("button", { name: "漫画" })).toBeNull();
      enter();
      expect(onNavigate).toHaveBeenLastCalledWith("asmr");
      app.rerender(shell("kikoeru"));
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
        screen.getByRole("button", { name: "我喜欢的" }), screen.getByRole("button", { name: "设置" })]) {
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

  it("places recent playback first and removes the all-works entry", () => {
    const onNavigate = vi.fn();
    render(<AppShell activeView="recent" onNavigate={onNavigate} player={<div />}><div /></AppShell>);
    const navigation = screen.getByRole("navigation");
    const recent = within(navigation).getByRole("button", { name: "最近播放" });
    expect(within(navigation).getAllByRole("button")[0]).toBe(recent);
    expect(within(navigation).getAllByRole("button", { name: "最近播放" })).toHaveLength(1);
    expect(recent).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("button", { name: "全部作品" })).not.toBeInTheDocument();
    fireEvent.click(recent);
    expect(onNavigate).toHaveBeenLastCalledWith("recent");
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
      <AppShell activeView="library" onNavigate={vi.fn()} player={<div />}>
        <div />
      </AppShell>,
    );

    const toggleBtn = screen.getByRole("button", { name: "收起侧边栏" });
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggleBtn);

    expect(screen.getByRole("button", { name: "展开侧边栏" })).toHaveAttribute("aria-expanded", "false");
    expect(localStorage.getItem("sidebar.collapsed")).toBe("true");
    expect(within(screen.getByRole("button", { name: "设置" })).getByAltText("Kuma Player")).toBeInTheDocument();
    expect(screen.getByTitle("本地文件夹")).toBeTruthy();
  });

  it("keeps Kikoeru as the only entry for its library", () => {
    const onNavigate = vi.fn();
    render(
      <AppShell activeView="library" collections={[]} onCreateCollection={vi.fn()} onNavigate={onNavigate} player={<div />}>
        <div />
      </AppShell>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Kikoeru" }));
    expect(onNavigate).toHaveBeenCalledWith("kikoeru");

    expect(screen.queryByRole("button", { name: "有字幕" })).not.toBeInTheDocument();
  });

  it("does not expose the retired legacy NAS navigation entry", () => {
    render(
      <AppShell activeView="library" onNavigate={vi.fn()} player={<div />}>
        <div />
      </AppShell>,
    );

    expect(screen.queryByRole("button", { name: "旧版 NAS" })).toBeNull();
    expect(screen.getByRole("button", { name: "本地文件夹" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "最近播放" })).toBeTruthy();
  });

  it("exposes voice comics as an independent entry and keeps Kikoeru navigation separate", () => {
    const onNavigate = vi.fn();
    render(<AppShell showVoiceComics activeView="voice-comic" onNavigate={onNavigate} player={<div />}><div /></AppShell>);

    const comics = screen.getByRole("button", { name: "音声漫画" });
    expect(comics).toHaveAttribute("aria-current", "page");
    expect(within(screen.getByRole("group", { name: "Kikoeru 资料库" })).queryByRole("button", { name: "音声漫画" })).toBeNull();
    fireEvent.click(comics);
    expect(onNavigate).toHaveBeenLastCalledWith("voice-comic");
    fireEvent.click(screen.getByRole("button", { name: "Kikoeru" }));
    expect(onNavigate).toHaveBeenLastCalledWith("kikoeru");
  });

  it("keeps ASMR.ONE highlighted in playlists without a second sidebar entry", () => {
    const onNavigate = vi.fn();
    render(
      <AppShell activeView="asmr-playlists" onNavigate={onNavigate} player={<div />}>
        <div />
      </AppShell>,
    );

    const asmr = within(screen.getByRole("group", { name: "ASMR.ONE 资料库" }));
    expect(screen.queryByRole("button", { name: "ASMR.ONE 列表" })).not.toBeInTheDocument();
    expect(asmr.getByRole("button", { name: "ASMR.ONE" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "收起侧边栏" }));
    expect(asmr.getByRole("button", { name: "ASMR.ONE" })).toHaveClass("active");
    fireEvent.click(asmr.getByRole("button", { name: "ASMR.ONE" }));
    expect(onNavigate).toHaveBeenLastCalledWith("asmr");
  });

  it("新建列表时先让输入法取消候选，再按 Esc 才放弃名称", () => {
    const onCreateCollection = vi.fn();
    render(<AppShell activeView="recent" onNavigate={vi.fn()} onCreateCollection={onCreateCollection} player={null}>
      <div />
    </AppShell>);
    fireEvent.click(screen.getByRole("button", { name: "新建列表" }));
    const input = screen.getByLabelText("列表名称");
    fireEvent.change(input, { target: { value: "通勤听" } });
    expect(fireEvent.keyDown(input, { key: "Escape", isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(input, { key: "Escape", keyCode: 229 })).toBe(true);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("通勤听");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).not.toBeInTheDocument();
    expect(onCreateCollection).not.toHaveBeenCalled();
  });

  it("renders custom collections and can request a new collection", () => {
    const onNavigate = vi.fn();
    const onCreateCollection = vi.fn();
    render(
      <AppShell
        activeView="collection:1"
        collections={[{ id: 1, name: "睡前听", workIds: ["generic_folder:work-one"] }]}
        onCreateCollection={onCreateCollection}
        onNavigate={onNavigate}
        player={<div />}
      >
        <div />
      </AppShell>,
    );

    expect(screen.getByText("Kuma 播放列表")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "睡前听" }));
    fireEvent.click(screen.getByRole("button", { name: "新建列表" }));
    fireEvent.change(screen.getByLabelText("列表名称"), { target: { value: "通勤听" } });
    fireEvent.click(screen.getByRole("button", { name: "创建列表" }));

    expect(onNavigate).toHaveBeenCalledWith("collection:1");
    expect(onCreateCollection).toHaveBeenCalledWith("通勤听");
  });
});
