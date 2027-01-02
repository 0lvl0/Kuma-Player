import { fireEvent, screen, within } from "@testing-library/react";

export function openOnlineLibrary(name: "ASMR.ONE" | "Kikoeru") {
  const nav = within(screen.getByLabelText("资料库导航"));
  const online = nav.getByRole("button", { name: "在线库" });
  if (!online.hasAttribute("aria-current")) fireEvent.click(online);
  if (screen.queryByRole("region", { name: `${name} 作品库` })) return;
  const sources = within(screen.getByRole("group", { name: "在线库来源" }));
  fireEvent.click(sources.getByRole("button", { name, pressed: false }));
}
