import { createContext, memo, useLayoutEffect, useRef, type ReactNode } from "react";
import { macTrackpad } from "../hooks/reelGesture";
import "./pages.css";

export const DismissPane = createContext<(close: () => void) => void>(close => close());

// Keep the actual scroll position, artwork and folder selection underneath a
// gesture. A covered screen must not receive the next screen's data or events.
function usePageContent(children: ReactNode, covered: boolean) {
  const last = useRef(children);
  useLayoutEffect(() => {
    if (!covered) last.current = children;
  }, [children, covered]);
  return covered ? last.current : children;
}

export const MobilePage = memo(function MobilePage({ name, covered, children, viewport }: {
  name: string; covered: boolean; children: ReactNode; viewport?: boolean;
}) {
  const content = usePageContent(children, covered);
  const openedFrom = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (covered) return;
    const card = openedFrom.current;
    openedFrom.current = null;
    if (card?.isConnected && !card.closest("[inert]")) card.focus({ preventScroll: true });
  }, [covered]);
  // Preserve only the empty iOS scroll surface between visits. A dormant
  // surface is not part of the back stack and retains no detail component.
  const dormant = viewport && !content;
  return <div className={dormant ? undefined : viewport ? "mobile-page detail-stack" : "mobile-page"}
    onClickCapture={!window.dlsitePlayer?.isMobile && keepDesktopCatalog() ? event => {
      openedFrom.current = event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-context-action="details"], .asmr-playlist-card') : null;
    } : undefined}
    data-detail-viewport={viewport || undefined} data-page={dormant ? undefined : name}
    aria-hidden={covered || dormant || undefined} inert={covered || dormant}>
    {content}
  </div>;
}, (previous, next) => previous.covered && next.covered && previous.name === next.name);

function DesktopDetail({ children, covered }: { children: ReactNode; covered: boolean }) {
  const content = usePageContent(children, covered);
  return <div className="detail-stack" inert={covered} aria-hidden={covered || undefined}>{content}</div>;
}

interface DetailProps {
  detail: ReactNode;
  playerOpen: boolean;
  stacked?: boolean;
}

// Keep the lower viewport mounted. The adjacent sibling is also the page
// revealed under an interactive back swipe, before the user commits to it.
function DetailPages({ detail, covered, stacked = false, mobile }: {
  detail: ReactNode; covered: boolean; stacked?: boolean; mobile?: boolean;
}) {
  const layer = (covered: boolean) => {
    if (!mobile) return <DesktopDetail covered={covered}>{detail}</DesktopDetail>;
    if (window.dlsitePlayer?.platform === "ios") {
      return <MobilePage name="detail" viewport covered={covered}>{detail}</MobilePage>;
    }
    return detail && <MobilePage name="detail" covered={covered}><div className="detail-stack">{detail}</div></MobilePage>;
  };
  return <>
    {layer(stacked || (!!detail && covered))}
    {stacked && layer(covered)}
  </>;
}

// Trackpads can reveal the catalog even on laptops with no touchscreen.
export function keepDesktopCatalog() {
  const host = window.dlsitePlayer;
  return navigator.maxTouchPoints > 0 || macTrackpad() || (host?.isTauri && host.platform === "win32");
}

export function DesktopPages({ catalog, settings, ...props }: DetailProps & { catalog: ReactNode; settings?: ReactNode }) {
  const keep = keepDesktopCatalog();
  const covered = !!settings || props.playerOpen;
  return <>
    {keep ? <MobilePage name="index" covered={covered || !!props.detail}>{catalog}</MobilePage>
      : !covered && !props.detail && catalog}
    {props.detail && <DetailPages detail={props.detail} stacked={props.stacked} covered={covered} />}
    {settings && (keep ? <MobilePage name="settings" covered={props.playerOpen}>{settings}</MobilePage>
      : !props.playerOpen && settings)}
  </>;
}

export function MobilePages({ view, catalog, settings, asmr, detail, stacked, playerOpen, preview }: DetailProps & {
  view: string; catalog: ReactNode; settings?: ReactNode; asmr: ReactNode; preview: boolean;
}) {
  const home = view === "recent";
  const covered = !!detail || playerOpen || !!settings;
  return <div className="mobile-pages-stack" data-preview={preview || undefined}>
    <MobilePage name="recent" covered={!home || covered}>{home && catalog}</MobilePage>
    {(view === "asmr" || view === "asmr-playlists") &&
      <MobilePage name="asmr" covered={view === "asmr-playlists" || covered}>{asmr}</MobilePage>}
    {!home && view !== "asmr" && <MobilePage key={view} name={view} covered={covered}>{catalog}</MobilePage>}
    <DetailPages mobile detail={detail} stacked={stacked && !!detail} covered={playerOpen || !!settings} />
    {settings && <MobilePage name="settings" covered={playerOpen}>{settings}</MobilePage>}
  </div>;
}
