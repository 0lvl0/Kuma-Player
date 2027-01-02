import { CaretDown, type Icon } from "@phosphor-icons/react";
import { useState, type ReactNode } from "react";
import { ContextMenu } from "./ContextMenu";

export function DetailActionMenu({ label, icon: Icon, children, progress }: {
  label: string; icon: Icon; children: ReactNode; progress?: ReactNode;
}) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  return <>
    <button type="button" className="work-detail-tool-action work-detail-menu-trigger"
      aria-haspopup="menu" aria-expanded={!!anchor} data-caching={!!progress || undefined}
      onClick={event => setAnchor(anchor ? null : event.currentTarget)}
      onKeyDown={event => {
        if (event.key !== "ArrowDown") return;
        event.preventDefault();
        setAnchor(event.currentTarget);
      }}>
      <Icon aria-hidden="true" size={18} weight="bold" />{label}
      <CaretDown aria-hidden="true" size={13} weight="bold" />
      {progress}
    </button>
    {anchor ? <ContextMenu point={anchor} label={label} onClose={() => setAnchor(null)}
      onEscape={() => anchor.focus({ preventScroll: true })}>{children}</ContextMenu>
      // DesktopContextMenus invokes the same playlist actions on right click.
      : <div hidden>{children}</div>}
  </>;
}
