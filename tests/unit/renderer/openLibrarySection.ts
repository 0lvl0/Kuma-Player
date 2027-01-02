import { fireEvent, screen, within } from "@testing-library/react";

function chooseSection(entry: string, group: string, name: string) {
  const nav = within(screen.getByLabelText("资料库导航"));
  const button = nav.getByRole("button", { name: entry });
  if (!button.hasAttribute("aria-current") || !screen.queryByRole("group", { name: group })) {
    fireEvent.click(button);
  }
  if (name === "本机文件" && !window.dlsitePlayer.offline) return;
  const tabs = within(screen.getByRole("group", { name: group }));
  const tab = tabs.getByRole("button", { name });
  if (tab.getAttribute("aria-pressed") !== "true") fireEvent.click(tab);
}

export function openPlaylist(name: "最近播放" | "我喜欢的" | "自建列表") {
  chooseSection("播放列表", "播放列表分类", name);
}

export function openLocalLibrary(name: "本机文件" | "已缓存") {
  chooseSection(window.dlsitePlayer.isMobile ? "本地" : "本地音声", "本地内容", name);
}
