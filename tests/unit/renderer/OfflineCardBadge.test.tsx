import { act, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KikoeruLibraryView } from "../../../src/renderer/components/KikoeruLibraryView";
import { OfflineCardProvider, useOfflineCard } from "../../../src/renderer/components/OfflineCardBadge";
import { WorkCard } from "../../../src/renderer/components/WorkCard";
import type { OfflineMatch } from "../../../src/shared/offline";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const work: LibraryWorkSummary = {
  id: "kikoeru:root-1:123", sourceType: "kikoeru", externalId: "123", rjCode: "RJ123456",
  title: "晚风", creator: "社团", language: "ja", workKind: "folder", coverPath: null,
  audioCount: 15, videoCount: 0, imageCount: 0, hasSubtitles: true, progress: .5,
  mediaFiles: [], subtitleFiles: [], metadataJson: null,
};
const hit = { workId: work.id, id: "local:offline:a", fileCount: 1 };
function Status({ id }: { id: string }) {
  return useOfflineCard(id) ? <span>{id}</span> : null;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("作品卡片的本地缓存标记", () => {
  it("在线库、最近播放和收藏共享查询，跨库同名同 RJ 不串标，保留字幕和进度描述", async () => {
    const asmr = { ...work, id: "kikoeru:root-2:123", rootPaths: ["https://api.asmr-200.com"] };
    const matches = vi.fn().mockResolvedValue([hit]);
    vi.stubGlobal("dlsitePlayer", { offline: { matches } });
    render(<OfflineCardProvider scope="A">
      <KikoeruLibraryView root={null} works={[work, asmr]} totalCount={2} searchQuery=""
        onSearchQueryChange={vi.fn()} onOpenDetails={vi.fn()} />
      <WorkCard work={work} onSelect={vi.fn()} recent showProgress />
      <WorkCard work={work} onSelect={vi.fn()} />
      <WorkCard work={{ ...work, sourceType: "local", id: hit.id }} onSelect={vi.fn()} recent />
    </OfflineCardProvider>);
    const cards = screen.getAllByRole("article");
    await waitFor(() => expect(document.querySelectorAll(".offline-card-badge")).toHaveLength(3));
    expect(matches).toHaveBeenCalledExactlyOnceWith([work.id, asmr.id]);
    for (const i of [0, 2, 3]) expect(within(cards[i]).getByText("有缓存")).toBeVisible();
    for (const i of [1, 4]) expect(within(cards[i]).queryByText("有缓存")).toBeNull();
    expect(within(cards[0]).getByRole("button", { name: "选择作品 晚风" })).toHaveAccessibleDescription(/有字幕 · 有缓存/);
    expect(within(cards[2]).getByRole("button", { name: "打开作品 晚风" })).toHaveAccessibleDescription("播放进度 50%，有缓存");
  });

  it("快速滚动跳过已卸载卡片，去重分批，单批失败不阻塞后续卡片", async () => {
    const ids = Array.from({ length: 257 }, (_, i) => `kikoeru:root-3:${i + 1}`);
    const matches = vi.fn().mockRejectedValueOnce(new Error("读取失败"))
      .mockResolvedValueOnce([{ ...hit, workId: ids[256] }]);
    vi.stubGlobal("dlsitePlayer", { offline: { matches } });
    const { rerender } = render(<OfflineCardProvider scope="A"><Status id={work.id} /></OfflineCardProvider>);
    rerender(<OfflineCardProvider scope="A">
      {ids.map(id => <Status key={id} id={id} />)}
      <Status id={ids[0]} />
    </OfflineCardProvider>);
    expect(await screen.findByText(ids[256])).toBeVisible();
    expect(matches.mock.calls).toEqual([[ids.slice(0, 256)], [ids.slice(256)]]);
  });

  it("切换账号隔离迟到结果，缓存完成和移除后更新同一张卡片", async () => {
    let resolve!: (rows: OfflineMatch[]) => void;
    const pending = new Promise<OfflineMatch[]>(done => { resolve = done; });
    const matches = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce([])
      .mockResolvedValueOnce([hit]).mockResolvedValueOnce([{ ...hit, fileCount: 0 }]);
    vi.stubGlobal("dlsitePlayer", { offline: { matches } });
    const card = (scope: string) => <OfflineCardProvider scope={scope}><Status id={work.id} /></OfflineCardProvider>;
    const { rerender } = render(card("A"));
    await waitFor(() => expect(matches).toHaveBeenCalledTimes(1));
    rerender(card("B"));
    await waitFor(() => expect(matches).toHaveBeenCalledTimes(2));
    await act(async () => { resolve([hit]); });
    expect(screen.queryByText(work.id)).toBeNull();
    rerender(card("B:1"));
    expect(await screen.findByText(work.id)).toBeVisible();
    rerender(card("B:2"));
    expect(screen.queryByText(work.id)).toBeNull();
    await waitFor(() => expect(matches).toHaveBeenCalledTimes(4));
    expect(screen.queryByText(work.id)).toBeNull();
  });
});
