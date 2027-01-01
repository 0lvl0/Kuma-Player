import { createContext, useContext, useLayoutEffect, type ComponentProps, type ReactNode } from "react";
import { createPortal } from "react-dom";

// Each iOS detail page owns a separate host, including the page underneath
// a back swipe. Other layouts keep the toolbar inside their scroll view.
export const DetailToolbarHost = createContext<{
  slot: HTMLDivElement;
  setLabel: (label?: string) => void;
} | null>(null);

// The accessible region must include the Back button as well as the body.
export function DetailSection({ "aria-label": label, ...props }: ComponentProps<"section">) {
  const host = useContext(DetailToolbarHost);
  useLayoutEffect(() => {
    if (!host) return;
    host.setLabel(label);
    return () => host.setLabel(undefined);
  }, [host, label]);
  return <section {...props} aria-label={host ? undefined : label} />;
}

export function DetailToolbar({ children }: { children: ReactNode }) {
  const host = useContext(DetailToolbarHost);
  const toolbar = <div className="work-detail-toolbar">{children}</div>;
  return host ? createPortal(toolbar, host.slot) : toolbar;
}
