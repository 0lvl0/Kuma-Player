import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { VoiceComicLibraryView, type VoiceComicWork } from "../../../src/renderer/components/VoiceComicLibraryView";
import { versionFileLabels } from "../../../src/renderer/components/comicPresentation";
import { voiceComicWorkFromLibrary } from "../../../src/renderer/voiceComicCatalog";
import { createVoiceComicTestClient } from "../../../src/renderer/voiceComicTestClient";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const works: VoiceComicWork[] = [
  {
    id: "a", title: "A 海边来信", code: "RJ01234567", circle: "潮汐社", coverUrl: "/covers/a.svg",
    durationMs: 1_200_000, addedAt: "2026-11-01", tags: ["旅行", "日常"],
    versions: [
      { id: "a-ja", title: "日文原版", format: "MP4", edition: "original", durationMs: 1_200_000 },
      { id: "a-zh", title: "汉化版", format: "MP4", edition: "translated", durationMs: 1_200_000 },
    ],
  },
  {
    id: "b", title: "B 星空车站", code: "CC23456789", circle: "夜行工作室", coverUrl: null,
    durationMs: null, addedAt: "2026-11-07", tags: ["科幻"],
    versions: [{ id: "b-ja", title: "日文原版", format: "MKV", edition: "original", durationMs: null }],
  },
  {
    id: "c", title: "C 雨天书店", code: null, circle: null, coverUrl: null,
    durationMs: 600_000, addedAt: "2026-11-03", tags: ["日常"],
    versions: [{ id: "c-zh", title: "汉化版", format: "MP4", edition: "translated", durationMs: 600_000 }],
  },
];

describe("VoiceComicLibraryView", () => {
  it("旧索引 unknown 不用重扫就显示为日文原版，并能在日文筛选中打开", async () => {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const data = String(input).endsWith("/api/library/summary") ? { libraryKind: "voice-comic-test" }
        : String(input).endsWith("/api/admin/scan/status") ? { running: false, lastStartedAt: null, lastCompletedAt: null, lastError: null }
          : { items: [{ id: "legacy", title: "旧索引作品", rjCode: "RJ01234567", coverPath: null,
            mediaFiles: [{ id: "legacy-video", type: "video", relativePath: "video.mp4", url: "/api/media/legacy-video" }],
            metadataJson: { voiceComicEditions: { "legacy-video": "unknown" } } }], nextCursor: null };
      return new Response(JSON.stringify(data), { status: 200 });
    });
    const catalog = await createVoiceComicTestClient(fetcher).loadLibrary();
    render(<VoiceComicLibraryView works={catalog.works} />);
    const card = screen.getByRole("button", { name: "查看作品 旧索引作品" });
    expect(within(card).getByTitle("日文原版")).toHaveTextContent(/^日$/);
    expect(screen.queryByText(/版本待确认/)).toBeNull();
    fireEvent.click(within(screen.getByRole("group", { name: "作品筛选" })).getByRole("button", { name: "日文原版" }));
    fireEvent.click(screen.getByRole("button", { name: "查看作品 旧索引作品" }));
    expect(within(screen.getByRole("dialog")).getByRole("radio", { name: /日文原版/ })).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "关闭作品详情" }));
    fireEvent.click(within(screen.getByRole("group", { name: "作品筛选" })).getByRole("button", { name: "汉化版" }));
    expect(screen.queryByRole("button", { name: "查看作品 旧索引作品" })).toBeNull();
    expect(fetcher.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });
  it("RJ 文件夹解析出的原名用于卡片、检索、详情和传入播放清单的作品", () => {
    const source: LibraryWorkSummary = {
      id: "kikoeru:comic-test:1234567", sourceType: "kikoeru", externalId: "1234567", rjCode: "RJ01234567",
      workKind: "folder", language: "ja", creator: "潮汐社", title: "RJ01234567", coverPath: null,
      rootPaths: ["/library/RJ01234567"], audioCount: 0, imageCount: 0, videoCount: 2,
      hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [],
      metadataJson: { work_name: "海辺からの手紙" },
    };
    const work = voiceComicWorkFromLibrary(source, works[0].versions);
    const onPlay = vi.fn();
    render(<VoiceComicLibraryView works={[work]} onPlay={onPlay} />);
    const search = screen.getByRole("searchbox", { name: "搜索音声漫画" });
    for (const query of ["海辺からの手紙", "RJ01234567"]) {
      fireEvent.change(search, { target: { value: query } });
      const card = screen.getByRole("button", { name: "查看作品 海辺からの手紙" });
      expect(card).toHaveTextContent("潮汐社");
      expect(card).not.toHaveTextContent(/RJ01234567|个版本/);
      expect(card.title).toContain("RJ01234567");
    }
    fireEvent.click(screen.getByRole("button", { name: "查看作品 海辺からの手紙" }));
    const dialog = screen.getByRole("dialog", { name: "海辺からの手紙" });
    fireEvent.click(within(dialog).getByRole("button", { name: "播放所选版本" }));
    expect(onPlay.mock.calls[0][0]).toMatchObject({ id: source.id, title: "海辺からの手紙", code: "RJ01234567" });
    expect(source.title).toBe("RJ01234567");
    expect(source.rootPaths).toEqual(["/library/RJ01234567"]);
  });

  it("未获取名称的 RJ 作品不以目录编号充当作品名", () => {
    render(<VoiceComicLibraryView works={[{ ...works[0], title: "RJ01234567" }]} />);
    expect(screen.getByRole("button", { name: "查看作品 作品名待获取" }).title).toContain("RJ01234567");
    expect(screen.queryByRole("button", { name: "查看作品 RJ01234567" })).not.toBeInTheDocument();
  });

  it("正常入口显示尚未连接的空状态，并允许显式打开示例", () => {
    const onShowPreview = vi.fn();
    render(<VoiceComicLibraryView onShowPreview={onShowPreview} />);
    expect(screen.getByRole("heading", { name: "尚未连接漫画资料库" })).toBeInTheDocument();
    expect(screen.queryByText(/已连接|已入库/)).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看示例作品" }));
    expect(onShowPreview).toHaveBeenCalledOnce();
  });

  it("在未连接漫画服务时显示传入的装饰图，设置入口可用", () => {
    const onOpenSettings = vi.fn();
    render(<VoiceComicLibraryView unconnectedArt="kuma.jpg" onOpenSettings={onOpenSettings} />);
    expect(screen.getByAltText("")).toHaveAttribute("src", "kuma.jpg");
    fireEvent.click(screen.getByRole("button", { name: "打开音声漫画设置" }));
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it("示例状态明确标记作品，名称、编号、社团和标签都可检索", () => {
    render(<VoiceComicLibraryView works={works} preview />);
    expect(screen.getByRole("status")).toHaveTextContent("示例作品 · 仅用于预览界面");
    const search = screen.getByRole("searchbox", { name: "搜索音声漫画" });
    for (const query of ["海边", "rj01234567", "潮汐社", "旅行"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(screen.getByRole("button", { name: "查看作品 A 海边来信" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "查看作品 B 星空车站" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "查看作品 C 雨天书店" })).not.toBeInTheDocument();
    }
    fireEvent.change(search, { target: { value: "不存在的标题" } });
    expect(screen.getByRole("heading", { name: "没有找到匹配的作品" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    expect(screen.getAllByRole("button", { name: /^查看作品/ })).toHaveLength(3);
  });

  it("按汉化版和日文原版筛选，混合作品在两类里都保留，并能切换排序", () => {
    render(<VoiceComicLibraryView works={works} />);
    const filters = screen.getByRole("group", { name: "作品筛选" });
    expect(within(filters).getAllByRole("button").map((button) => button.textContent)).toEqual(["全部", "汉化版", "日文原版"]);
    expect(within(filters).queryByRole("button", { name: /有字幕|无字幕|多版本/ })).not.toBeInTheDocument();
    const mixedCard = screen.getByRole("button", { name: "查看作品 A 海边来信" });
    const badges = (card: HTMLElement) => Array.from(card.querySelectorAll(".voice-comic-cover .voice-comic-card-editions > span"),
      (badge) => badge.textContent);
    expect(badges(mixedCard)).toEqual(["中", "日"]);
    expect(mixedCard).toHaveAccessibleDescription("汉化版、日文原版 · RJ01234567 · 20:00 · 2 个版本");
    expect(mixedCard).not.toHaveTextContent(/汉化版|日文原版|20:00|个版本/);
    expect(mixedCard.title).toContain("RJ01234567 · 20:00 · 2 个版本");
    expect(badges(screen.getByRole("button", { name: "查看作品 B 星空车站" }))).toEqual(["日"]);
    expect(badges(screen.getByRole("button", { name: "查看作品 C 雨天书店" }))).toEqual(["中"]);
    const cards = () => screen.getAllByRole("button", { name: /^查看作品/ }).map((card) => card.getAttribute("aria-label"));
    expect(cards()).toEqual(["查看作品 B 星空车站", "查看作品 C 雨天书店", "查看作品 A 海边来信"]);
    fireEvent.change(screen.getByRole("combobox", { name: "作品排序" }), { target: { value: "name" } });
    expect(cards()).toEqual(["查看作品 A 海边来信", "查看作品 B 星空车站", "查看作品 C 雨天书店"]);
    fireEvent.click(within(filters).getByRole("button", { name: "汉化版" }));
    expect(cards()).toEqual(["查看作品 A 海边来信", "查看作品 C 雨天书店"]);
    fireEvent.click(within(filters).getByRole("button", { name: "日文原版" }));
    expect(cards()).toEqual(["查看作品 A 海边来信", "查看作品 B 星空车站"]);
    expect(within(filters).getByRole("button", { name: "日文原版" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(within(filters).getByRole("button", { name: "全部" }));
    expect(cards()).toHaveLength(3);
  });

  it("可在详情里选择版本，未提供播放服务时按钮禁用并解释原因", () => {
    render(<VoiceComicLibraryView works={works} preview />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const dialog = screen.getByRole("dialog", { name: "A 海边来信" });
    fireEvent.click(within(dialog).getByRole("radio", { name: /汉化版/ }));
    expect(within(dialog).getByRole("radio", { name: /汉化版/ })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: /日文原版/ })).not.toBeChecked();
    expect(within(dialog).getByRole("button", { name: "播放所选版本" })).toBeDisabled();
    expect(within(dialog).getByText("等待连接漫画服务后，即可播放所选版本。")).toBeInTheDocument();
    expect(within(dialog).getByText("示例作品")).toBeInTheDocument();
    expect(within(dialog).queryByRole("link", { name: /DLsite/ })).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭作品详情" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["RJ01234567", "bj123456", "VJ123456789"])("从合法编号 %s 生成固定 DLsite 产品链接", (code) => {
    render(<VoiceComicLibraryView works={[{ ...works[0], code }]} />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const link = within(screen.getByRole("dialog")).getByRole("link", { name: `在 DLsite 打开 ${code.toUpperCase()}` });
    expect(link.previousElementSibling).toHaveTextContent(code);
    expect(link).toHaveAttribute("href", `https://www.dlsite.com/maniax/work/=/product_id/${code.toUpperCase()}.html`);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
  });

  it("单独的漫画网页保留原有卡片信息和弹窗底部链接", () => {
    render(<VoiceComicLibraryView layout="web" works={[works[0]]} />);
    const card = screen.getByRole("button", { name: "查看作品 A 海边来信" });
    expect(card).toHaveTextContent("RJ01234567");
    expect(card).toHaveTextContent("20:00");
    expect(card).toHaveTextContent("2 个版本");
    fireEvent.click(card);
    expect(screen.getByRole("link").parentElement).toHaveClass("voice-comic-dialog-footer");
  });

  it.each([null, "CC23456789", "https://example.test/RJ01234567", "RJ01234567.html?locale=zh_CN"])("无有效编号 %s 时不生成链接或查询官方标签", (code) => {
    const loadTags = vi.fn();
    render(<VoiceComicLibraryView works={[{ ...works[0], code, tags: [] }]} onLoadDlsiteTags={loadTags} />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const details = within(screen.getByRole("dialog"));
    expect(details.queryByRole("link", { name: /DLsite/ })).toBeNull();
    expect(details.getByRole("group", { name: "作品标签" })).toHaveTextContent("暂无作品标签");
    expect(loadTags).not.toHaveBeenCalled();
  });

  it("显示官方中文标签，按原标签精确筛选，并保留版本筛选与中文检索", async () => {
    const loadTags = vi.fn().mockResolvedValue([{ original: "癒し", label: "治愈" }, { original: "耳かき", label: "掏耳" }]);
    render(<VoiceComicLibraryView works={[
      { ...works[0], tags: ["癒し"] },
      { ...works[1], tags: ["癒し系"] },
      { ...works[2], tags: ["癒し"] },
    ]} onLoadDlsiteTags={loadTags} />);
    expect(loadTags).not.toHaveBeenCalled();
    const search = screen.getByRole("searchbox", { name: "搜索音声漫画" });
    const edition = within(screen.getByRole("group", { name: "作品筛选" }));
    fireEvent.click(edition.getByRole("button", { name: "日文原版" }));
    fireEvent.change(search, { target: { value: "RJ01234567" } });
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const tags = within(within(screen.getByRole("dialog")).getByRole("group", { name: "作品标签" }));
    expect(loadTags).toHaveBeenCalledExactlyOnceWith("RJ01234567");
    const tag = await tags.findByRole("button", { name: "按标签筛选 治愈" });
    expect(tags.getByRole("button", { name: "按标签筛选 掏耳" })).toBeVisible();
    fireEvent.click(tag);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(search).toHaveValue("");
    expect(edition.getByRole("button", { name: "日文原版" })).toHaveAttribute("aria-pressed", "true");
    const currentTag = within(screen.getByRole("group", { name: "当前标签筛选" }));
    expect(currentTag.getByRole("button", { name: "清除标签筛选 治愈" })).toBeVisible();
    expect(screen.getAllByRole("button", { name: /^查看作品/ })).toHaveLength(1);
    fireEvent.click(edition.getByRole("button", { name: "全部" }));
    expect(screen.getByRole("button", { name: "查看作品 C 雨天书店" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "查看作品 B 星空车站" })).toBeNull();

    fireEvent.click(currentTag.getByRole("button", { name: "清除标签筛选 治愈" }));
    expect(screen.getAllByRole("button", { name: /^查看作品/ })).toHaveLength(3);
    fireEvent.change(search, { target: { value: "治愈" } });
    expect(screen.getAllByRole("button", { name: /^查看作品/ })).toHaveLength(2);
  });

  it("官方标签读取失败或迟到时保留当前作品已有标签", async () => {
    let finish!: (tags: Array<{ original: string; label: string }>) => void;
    const loadTags = vi.fn().mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockRejectedValueOnce(new Error("offline"));
    render(<VoiceComicLibraryView works={[
      { ...works[0], tags: ["癒し"] },
      { ...works[1], code: "RJ12345678", tags: ["癒し"] },
    ]} onLoadDlsiteTags={loadTags} />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "按标签筛选 癒し" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "关闭作品详情" }));
    fireEvent.click(screen.getByRole("button", { name: "查看作品 B 星空车站" }));
    await act(async () => { finish([{ original: "癒し", label: "治愈" }]); });
    const details = within(screen.getByRole("dialog", { name: "B 星空车站" }));
    expect(details.getByRole("button", { name: "按标签筛选 癒し" })).toBeVisible();
    expect(details.queryByRole("button", { name: "按标签筛选 治愈" })).toBeNull();
  });

  it.each([
    { category: "汉化版", edition: "translated" as const, other: "日文原版" },
    { category: "日文原版", edition: "original" as const, other: "汉化版" },
  ])("从 $category 筛选打开作品时默认选择该类，仍可手动播放另一类", ({ category, edition, other }) => {
    const onPlay = vi.fn();
    // 把目标类别放在第二项，确保默认选择来自用户筛选，而不是始终取第一个版本。
    const target = { ...works[0].versions.find((version) => version.edition === edition)!, title: "所选类别版本" };
    const alternative = { ...works[0].versions.find((version) => version.edition !== edition)!, title: "另一类别版本" };
    const mixed = { ...works[0], versions: [alternative, target] };
    render(<VoiceComicLibraryView works={[mixed, ...works.slice(1)]} onPlay={onPlay} />);
    fireEvent.click(within(screen.getByRole("group", { name: "作品筛选" })).getByRole("button", { name: category }));
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("radio", { name: new RegExp(category) })).toBeChecked();
    expect(within(dialog).getByRole("radio", { name: new RegExp(other) })).not.toBeChecked();
    fireEvent.click(within(dialog).getByRole("button", { name: "播放所选版本" }));
    expect(onPlay).toHaveBeenNthCalledWith(1, mixed, target);
    fireEvent.click(within(dialog).getByRole("radio", { name: new RegExp(other) }));
    fireEvent.click(within(dialog).getByRole("button", { name: "播放所选版本" }));
    expect(onPlay).toHaveBeenNthCalledWith(2, mixed, alternative);
  });

  it.each(["/", "\\"])("只收起共同目录，按明确标记展示版式并保留完整播放路径（%s）", (separator) => {
    const paths = ["第1话/movie_2up", "第2话/movie_1up", "第3话/movie"];
    const versions = paths.map((path, i) => ({ ...works[0].versions[0], id: String(i),
      title: ("漫画/RJ01234567/" + path + ".mp4").replaceAll("/", separator) }));
    const work = { ...works[0], versions };
    const onPlay = vi.fn();
    render(<VoiceComicLibraryView works={[work]} onPlay={onPlay} />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const details = within(screen.getByRole("dialog"));
    const rows = versions.map(({ title }) => details.getByTitle(title));
    expect(rows[0]).toHaveTextContent("双页");
    expect(rows[1]).toHaveTextContent("单页");
    expect(rows[2]).not.toHaveTextContent(/单页|双页/);
    rows.forEach((row, i) => {
      expect(row).toHaveTextContent(paths[i].replace("/", separator));
      expect(row).not.toHaveTextContent("RJ01234567");
      expect(within(row).getByRole("radio").getAttribute("aria-label")).toContain(versions[i].title);
    });
    fireEvent.click(rows[1]);
    fireEvent.click(details.getByRole("button", { name: "播放所选版本" }));
    expect(onPlay).toHaveBeenCalledWith(work, versions[1]);
  });

  it.each(["/", "\\"])("合并版本末尾同名目录，保留章节、版式和播放目标（%s）", separator => {
    const chapters = ["第一话/夜航/夜航.MP4", "第二话/夜航/夜航.mp4", "汉化/夜航_双页.mp4", "夜航/夜航特别篇.mp4"];
    const versions = chapters.map((path, i) => ({ ...works[0].versions[0], id: String(i),
      title: ("漫画/" + path).replaceAll("/", separator) }));
    const work = { ...works[0], versions };
    const play = vi.fn();
    render(<VoiceComicLibraryView works={[work]} onPlay={play} />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    const dialog = within(screen.getByRole("dialog"));
    for (const [i, name] of ["第一话/夜航", "第二话/夜航", "汉化/夜航_双页", "夜航/夜航特别篇"].entries()) {
      const row = dialog.getByTitle(versions[i].title);
      expect(row.querySelector(".voice-comic-version-file")?.textContent).toBe(name.replaceAll("/", separator));
    }
    fireEvent.click(dialog.getByTitle(versions[1].title));
    fireEvent.click(dialog.getByRole("button", { name: "播放所选版本" }));
    expect(play).toHaveBeenCalledWith(work, versions[1]);
  });

  it("去重会造成版本同名时保留目录，只有一个版本时只显示文件名", () => {
    const versions = ["夜航/夜航.mp4", "夜航.mp4"].map(title => ({ ...works[0].versions[0], title }));
    expect(versionFileLabels(versions)).toEqual(["夜航/夜航", "夜航"]);
    expect(versionFileLabels(versions.slice(0, 1))).toEqual(["夜航"]);
  });

  it("空版本作品保持禁用播放", () => {
    render(<VoiceComicLibraryView works={[{ ...works[0], versions: [] }]} onPlay={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "查看作品 A 海边来信" }));
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "播放所选版本" })).toBeDisabled();
    expect(within(screen.getByRole("dialog")).getByText("这部作品尚无可播放版本。")).toBeInTheDocument();
  });

  it("封面有限重试后友好降级，新地址可以重新显示，缺少封面也能打开作品", async () => {
    vi.useFakeTimers();
    try {
    const { rerender } = render(<VoiceComicLibraryView works={[works[0]]} />);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      fireEvent.error(screen.getByRole("img", { name: "A 海边来信 封面" }));
      if (attempt < 2) await act(async () => { await vi.advanceTimersByTimeAsync(attempt === 0 ? 700 : 1800); });
    }
    expect(screen.getByText("封面暂不可用")).toBeInTheDocument();
    rerender(<VoiceComicLibraryView works={[{ ...works[0], coverUrl: "/covers/recovered.svg" }]} />);
    expect(screen.getByRole("img", { name: "A 海边来信 封面" })).toHaveAttribute("src", "/covers/recovered.svg");
    rerender(<VoiceComicLibraryView works={[works[1]]} />);
    expect(screen.getByText("暂无封面")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看作品 B 星空车站" }));
    expect(screen.getByRole("dialog", { name: "B 星空车站" })).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });
});
