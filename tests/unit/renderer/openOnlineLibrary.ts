import { fireEvent, screen, within } from "@testing-library/react";

export function openOnlineLibrary(name: "ASMR.ONE" | "Kikoeru") {
  const nav = within(screen.getByLabelText("资料库导航"));
  if (!window.dlsitePlayer.isMobile) {
    fireEvent.click(nav.getByRole("button", { name }));
    return;
  }
  const online = nav.getByRole("button", { name: "在线库" });
  if (!online.hasAttribute("aria-current")) fireEvent.click(online);
  const sources = within(screen.getByRole("group", { name: "在线库来源" }));
  fireEvent.click(sources.getByRole("button", { name }));
}
