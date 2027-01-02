import { ArrowLineUp, ArrowsClockwise, CaretLeft, Check, FunnelSimple, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from "react";
import { useCompactMobileLayout } from "../hooks/useCompactMobileLayout";
import { attachSearchPull } from "../hooks/searchPull";
import { watchDetailPress } from "../mobile/detailPress";
import "./library-page-header.css";

// Use the existing metadata line. A fast refresh still gets a visible result,
// without displacing the list or announcing automatic pagination as a refresh.
export function useLibraryRefresh(verb: "同步" | "刷新", scope?: string) {
  // A completion belongs to the visit that started it, even after A → B → A.
  const visit = useMemo(() => ({}), [scope]);
  const [status, setStatus] = useState<{ visit: object; phase: "pending" | "done" | "failed" } | null>(null);
  const phase = status?.visit === visit ? status.phase : null;
  const pending = phase === "pending";
  useEffect(() => {
    if (!phase || pending) return;
    const timer = window.setTimeout(() => setStatus(null), 2400);
    return () => window.clearTimeout(timer);
  }, [phase, pending]);

  const run = async (action: () => void | Promise<boolean>) => {
    if (pending) return;
    setStatus({ visit, phase: "pending" });
    try {
      const result = action();
      if (result) {
        const phase = await result ? "done" : "failed";
        setStatus(current => current?.visit === visit ? { visit, phase } : current);
      } else setStatus(null);
    } catch {
      // Error details and retry actions stay in the existing page notice.
      setStatus(current => current?.visit === visit ? { visit, phase: "failed" } : current);
    }
  };
  const feedback = phase && <span className="library-refresh-feedback" role="status" data-phase={phase}>
    {pending ? `正在${verb}…` : phase === "done" ? `已${verb}` : `${verb}失败`}
  </span>;
  const icon = (busy = pending) => phase === "done" && !busy
    ? <Check aria-hidden="true" weight="bold" size={16} />
    : <ArrowsClockwise aria-hidden="true" size={16} className={busy ? "fs-spin" : undefined} />;
  return { run, pending, feedback, icon };
}

const wheelPause = 140;

function canScrollToTop(list: HTMLElement) {
  return list.scrollTop > 0 && !document.hidden && !list.closest("[inert], [hidden], [data-departing]")
    && !document.querySelector('[aria-modal="true"], [role="menu"], [data-back-popover]');
}

function stopMomentum(list: HTMLElement, wheeling: boolean, animate?: () => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer = 0, frame = 0;
  const overflow = !wheeling && window.dlsitePlayer?.platform === "ios" ? list.style.overflowY : undefined;
  const resume = () => {
    if (signal.aborted) return;
    controller.abort();
    window.clearTimeout(timer);
    cancelAnimationFrame(frame);
    if (overflow !== undefined) list.style.overflowY = overflow;
  };
  window.addEventListener("pointerdown", resume, { capture: true, passive: true, signal });
  window.addEventListener("keydown", resume, { capture: true, signal });
  const waitForWheelEnd = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(resume, wheelPause);
  };
  if (wheeling) {
    list.addEventListener("wheel", event => {
      if (event.deltaY <= 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return resume();
      if (event.cancelable) event.preventDefault();
      if (timer) waitForWheelEnd();
    }, { passive: false, signal });
  } else {
    list.addEventListener("wheel", resume, { passive: true, signal });
  }
  if (!animate) {
    // Only an immediate return has to undo already queued scroll deltas.
    if (overflow !== undefined) list.style.overflowY = "hidden";
    list.addEventListener("scroll", () => { if (list.scrollTop > 0) list.scrollTop = 0; }, { passive: true, signal });
    list.scrollTo({ top: 0, behavior: "instant" });
  }
  // Let the last compositor update land, then animate from the actual offset.
  // A new touch, key or wheel gesture can cancel the pending return.
  frame = requestAnimationFrame(() => {
    // WKWebView needs one painted frame without native panning to stop coasting.
    if (overflow !== undefined) list.style.overflowY = "hidden";
    frame = requestAnimationFrame(() => {
      if (wheeling) waitForWheelEnd();
      else resume();
      if (animate && canScrollToTop(list)) animate();
    });
  });
  return resume;
}

function BackToTop({ listRef }: { listRef: RefObject<HTMLElement | null> }) {
  const [visible, setVisible] = useState(false);
  const scrollToTop = useRef<() => void>(null);
  useEffect(() => {
    const list = listRef.current;
    if (!list) return;
    let lastScroll = -Infinity, lastWheel = -Infinity;
    let measuredTop = list.scrollTop;
    let resume: (() => void) | undefined;
    // Some WebViews keep a native smooth scroll running through a new drag.
    const interrupt = () => list.scrollTo({ top: list.scrollTop, behavior: "instant" });
    const animate = () => {
      list.addEventListener("pointerdown", interrupt, { passive: true, once: true });
      list.scrollTo({ top: 0, behavior: "smooth" });
    };
    const measure = () => {
      measuredTop = list.scrollTop;
      if (measuredTop <= 0) list.removeEventListener("pointerdown", interrupt);
      setVisible(list.clientHeight > 0 && measuredTop >= list.clientHeight);
    };
    const scroll = () => { lastScroll = performance.now(); measure(); };
    const scrollEnd = () => { lastScroll = -Infinity; };
    const wheel = (event: WheelEvent) => { lastWheel = event.deltaY > 0 ? performance.now() : -Infinity; };
    const back = () => {
      if (!canScrollToTop(list)) return;
      const now = performance.now();
      const wheeling = now - lastWheel < wheelPause;
      const moving = wheeling || now - lastScroll < 100 || list.scrollTop !== measuredTop;
      const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
      resume?.();
      if (moving) resume = stopMomentum(list, wheeling, reduced ? undefined : animate);
      else if (reduced) list.scrollTo({ top: 0, behavior: "instant" });
      else animate();
    };
    scrollToTop.current = back;
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(list);
    list.addEventListener("scroll", scroll, { passive: true });
    list.addEventListener("scrollend", scrollEnd);
    list.addEventListener("wheel", wheel, { passive: true });
    measure();
    // A status bar tap also works before the floating button is visible.
    if (window.dlsitePlayer?.platform === "ios") window.addEventListener("kuma:scroll-to-top", back);
    return () => {
      scrollToTop.current = null;
      resume?.();
      resize?.disconnect();
      list.removeEventListener("pointerdown", interrupt);
      list.removeEventListener("scroll", scroll);
      list.removeEventListener("scrollend", scrollEnd);
      list.removeEventListener("wheel", wheel);
      window.removeEventListener("kuma:scroll-to-top", back);
    };
  }, [listRef]);
  return visible ? <button className="library-back-top" type="button" title="回到顶部" aria-label="回到顶部"
    onTouchStart={event => {
      // During deceleration WKWebView can deliver touchend without a click.
      if (event.defaultPrevented || event.touches.length !== 1) return;
      const button = event.currentTarget;
      watchDetailPress(event.touches[0], undefined, () => { if (button.isConnected) button.click(); });
    }}
    onClick={() => scrollToTop.current?.()}>
    <ArrowLineUp size={22} weight="bold" aria-hidden="true" />
  </button> : null;
}

const libraries = {
  playlists: [["recent", "最近播放"], ["favorites", "我喜欢的"], ["collections", "自建列表"]],
  local: [["library", "本机文件"], ["offline", "已缓存"]],
  online: [["asmr", "ASMR.ONE"], ["kikoeru", "Kikoeru"]],
} as const;

export function LibrarySwitcher({ group, current, onNavigate }: {
  group: keyof typeof libraries;
  current: string;
  onNavigate: (view: string) => void;
}) {
  const label = { playlists: "播放列表分类", local: "本地内容", online: "在线库来源" }[group];
  return <div className="library-switcher" data-group={group} role="group" aria-label={label}>
    {libraries[group].map(([id, name]) =>
      <button key={id} type="button" aria-pressed={current === id}
        onClick={() => { if (current !== id) onNavigate(id); }}>
        {current === id && <span className="library-switcher-marker" aria-hidden="true" />}
        {name}
      </button>)}
  </div>;
}

interface LibraryPageHeaderProps {
  switcher?: ReactNode;
  title: string;
  onBack?: () => void;
  backLabel?: string;
  meta?: ReactNode;
  actions?: ReactNode;
  search?: ReactNode;
  searchList?: RefObject<HTMLElement | null>;
  controls?: ReactNode;
  notice?: ReactNode;
}

export function LibraryPageHeader({ title, switcher, onBack, backLabel, meta, actions, search, searchList, controls, notice }: LibraryPageHeaderProps) {
  const compact = useCompactMobileLayout() && !!search;
  const [expanded, setExpanded] = useState(false);
  const controlsId = useId();
  const header = useRef<HTMLElement>(null);
  const hint = useRef<HTMLDivElement>(null);
  const canPull = !!search && !!searchList;
  useEffect(() => {
    const list = searchList?.current;
    const input = header.current?.querySelector<HTMLInputElement>(".library-header-search input");
    if (list && input && hint.current) return attachSearchPull(list, input, hint.current);
  }, [canPull, title, searchList]);

  return <>
    {searchList && <BackToTop listRef={searchList} />}
    <header ref={header} className="library-page-header">
      <div className="library-header-heading">
        {onBack && <button type="button" className="library-header-back" data-page-back onClick={onBack} aria-label={backLabel ?? "返回最近播放"}>
          <CaretLeft size={20} weight="bold" aria-hidden="true" />返回
        </button>}
        {switcher}
        <div className="library-header-identity">
          <h1 className={switcher ? "visually-hidden" : undefined} title={title}>{title}</h1>
          {meta && <div className="library-header-meta">{meta}</div>}
        </div>
        {actions && <div className="library-header-actions">{actions}</div>}
      </div>
      {(search || controls) && (
        <div className="library-header-toolbar">
          {search}
          {compact && controls && <button className="library-header-action mobile-filter" type="button"
            aria-controls={controlsId} aria-expanded={expanded} aria-label="筛选和排序" onClick={() => setExpanded(value => !value)}>
            <FunnelSimple aria-hidden="true" size={21} weight={expanded ? "fill" : "regular"} />
          </button>}
          {controls && <div id={controlsId} className="library-header-controls" hidden={compact && !expanded}>{controls}</div>}
        </div>
      )}
      {notice && <div className="library-header-notice">{notice}</div>}
    </header>
    {canPull && <div className="library-pull" ref={hint} aria-hidden="true">
      <div className="library-pull-label">
        <span className="library-pull-icon">
          <svg viewBox="0 0 28 28" fill="none">
            <circle cx="14" cy="14" r="12" pathLength="1" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          </svg>
          <MagnifyingGlass size={15} weight="bold" />
        </span>
        <span className="library-pull-action"><span>下拉搜索</span><span>松开搜索</span></span>
        <span className="library-pull-scope">{`· ${title}`}</span>
      </div>
    </div>}
  </>;
}

interface LibrarySearchProps {
  label: string;
  placeholder: string;
  shortPlaceholder?: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
}

export function LibrarySearch({ label, placeholder, shortPlaceholder = label, value, onChange, inputRef }: LibrarySearchProps) {
  const field = useRef<HTMLDivElement>(null);
  const [short, setShort] = useState(false);
  useEffect(() => {
    const input = field.current?.querySelector("input");
    if (!window.dlsitePlayer?.isMobile || !input || typeof ResizeObserver === "undefined") return;
    // Filters move in and out of the search row on rotation. The hints use
    // full-width Chinese characters, so measure the input in em, not the screen.
    const update = () => {
      if (input.clientWidth) setShort(input.clientWidth < placeholder.length * parseFloat(getComputedStyle(input).fontSize));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(input);
    return () => observer.disconnect();
  }, [placeholder]);
  // Keep marked text local so choosing a candidate doesn't briefly replace
  // the catalog with matches for the unfinished spelling.
  const [composition, setComposition] = useState<string | null>(null);
  const mac = window.dlsitePlayer?.platform === "darwin" || navigator.platform.startsWith("Mac");
  useEffect(() => {
    const focusSearch = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey
        || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k"
        || document.querySelector('[aria-modal="true"]')) return;
      const input = field.current?.querySelector("input");
      if (!input || input.closest("[inert]")) return;
      event.preventDefault();
      input.focus();
      input.select();
    };
    document.addEventListener("keydown", focusSearch);
    return () => document.removeEventListener("keydown", focusSearch);
  }, []);

  return (
    <div className="library-header-search" ref={field}
      onClick={(event) => event.currentTarget.querySelector("input")?.focus()}>
      <MagnifyingGlass aria-hidden="true" size={17} />
      <input
        aria-label={label}
        enterKeyHint="search"
        aria-keyshortcuts="Control+K Meta+K"
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== "Escape") return;
          if (composition !== null || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
            event.stopPropagation();
            return;
          }
          if (event.key === "Enter") {
            if (window.dlsitePlayer?.isMobile) event.currentTarget.blur();
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          if (value) onChange("");
          else event.currentTarget.blur();
        }}
        onCompositionStart={event => setComposition(event.currentTarget.value)}
        onCompositionEnd={event => {
          setComposition(null);
          if (event.currentTarget.value !== value) onChange(event.currentTarget.value);
        }}
        onChange={event => {
          if (composition !== null) setComposition(event.currentTarget.value);
          else onChange(event.currentTarget.value);
        }}
        placeholder={short ? shortPlaceholder : placeholder}
        aria-description={short && placeholder !== label ? placeholder : undefined}
        ref={inputRef}
        type="search"
        value={composition ?? value}
      />
      {value ? (
        <button type="button" aria-label="清空搜索" title="清空搜索 (Esc)" onClick={() => onChange("")}>
          <X aria-hidden="true" size={15} weight="bold" />
        </button>
      ) : <kbd aria-hidden="true">{mac ? "⌘ K" : "Ctrl K"}</kbd>}
    </div>
  );
}
