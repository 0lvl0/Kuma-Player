import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "../../../src/renderer/App";
import { openOnlineLibrary } from "./openOnlineLibrary";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../../src/shared/types";
import type { PlayerBarProps } from "../../../src/renderer/components/PlayerBar";

vi.mock("../../../src/renderer/hooks/usePlaybackSession", () => ({ usePlaybackSession: () => playback }));
vi.mock("../../../src/renderer/components/PlayerBar", () => ({
  PlayerBar: ({ currentMediaUrl, onOpenNowPlaying, onPlaybackError }: PlayerBarProps) => (
    <div>
      <output data-testid="playback-url">{currentMediaUrl}</output>
      <button onClick={onOpenNowPlaying}>打开测试播放页</button>
      <button onClick={() => onPlaybackError?.("媒体播放失败")}>模拟播放失败</button>
    </div>
  ),
}));

const warning = "临时缓存不可用，已继续直接播放远程文件。";
const work: LibraryWorkSummary = {
  id: "cache-warning-work", sourceType: "local", externalId: null, rjCode: null, workKind: "folder", language: "ja",
  creator: null, title: "缓存提示作品", coverPath: null, audioCount: 0, imageCount: 0, videoCount: 1,
  hasSubtitles: false, progress: 0, subtitleFiles: [], metadataJson: null,
  mediaFiles: [{ id: "cache-video", type: "video", path: "https://nas.test/video.mp4", url: "https://nas.test/video.mp4", relativePath: "video.mp4" }],
};
const playback = {
  session: { work, track: work.mediaFiles[0], queue: work.mediaFiles, queueIndex: 0 },
  start: vi.fn(), stop: vi.fn(), reconcileWorks: vi.fn(), previous: vi.fn(), next: vi.fn(), playAt: vi.fn(),
  canPrevious: false, canNext: false,
};
let nextRootId = 5000;

function installBridge(resolveCache: () => Promise<string>, failCatalog = false) {
  const root: LibraryRootSummary = {
    id: nextRootId++, type: "kikoeru", path: "https://nas.test", name: "NAS", workDirectoryDepth: 1,
    status: "available", lastScannedAt: null, lastSeenAt: null, lastError: null, workCount: 0,
  };
  window.dlsitePlayer = {
    supportsMediaCache: true,
    on: vi.fn(() => vi.fn()),
    invoke: vi.fn(async (channel) => {
      if (channel === channels.mediaCacheResolve) return resolveCache();
      if (channel === channels.libraryListRoots) return [root];
      if (channel === channels.libraryListWorks || channel === channels.collectionList) return [];
      if (channel === channels.kikoeruListWorks) {
        if (failCatalog) throw new Error("服务器连接失败");
        return { items: [], currentPage: 1, pageSize: 50, totalCount: 0, totalPages: 1 };
      }
      return null;
    }) as Window["dlsitePlayer"]["invoke"],
  };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
});
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe("App media cache feedback", () => {
  it("keeps a generic dismissible cache warning visible in immersive video playback", async () => {
    installBridge(async () => { throw new Error("https://nas.test/private?token=secret 不可写"); });
    const { container } = render(<App />);
    expect(await screen.findByText(warning)).toBeVisible();
    expect(screen.getByTestId("playback-url")).toHaveTextContent(work.mediaFiles[0].url);
    expect(screen.queryByText(/token=secret/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "打开测试播放页" }));
    expect(container.querySelector(".player-immersive")).not.toBeNull();
    expect(screen.getByText(warning)).toBeVisible();
    fireEvent.click(screen.getByText(warning));
    expect(screen.queryByText(warning)).toBeNull();
    expect(screen.getByTestId("playback-url")).toHaveTextContent(work.mediaFiles[0].url);
  });

  it("keeps an existing playback error ahead of a cache warning", async () => {
    let fail!: (error: Error) => void;
    installBridge(() => new Promise<string>((_, reject) => { fail = reject; }));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "模拟播放失败" }));
    expect(screen.getByText("媒体播放失败")).toBeVisible();
    await act(async () => { fail(new Error("缓存不可用")); });
    expect(screen.getByText("媒体播放失败")).toBeVisible();
    expect(screen.queryByText(warning)).toBeNull();
    fireEvent.click(screen.getByText("媒体播放失败"));
    expect(screen.getByText(warning)).toBeVisible();
  });

  it("keeps an existing server connection problem ahead of a cache warning", async () => {
    let fail!: (error: Error) => void;
    installBridge(() => new Promise<string>((_, reject) => { fail = reject; }), true);
    render(<App />);
    openOnlineLibrary("Kikoeru");
    await screen.findByText(/服务器连接失败/, {}, { timeout: 2500 });
    await act(async () => { fail(new Error("缓存不可用")); });
    expect(screen.queryByText(warning)).toBeNull();
    await waitFor(() => expect(screen.getByTestId("playback-url")).toHaveTextContent(work.mediaFiles[0].url));
  });
});
