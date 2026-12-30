import { ArrowsClockwise, CaretLeft, Check, FunnelSimple, MagnifyingGlass, X } from "@phosphor-icons/react";
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from "react";
import { useCompactMobileLayout } from "../hooks/useCompactMobileLayout";
import "./library-page-header.css";

// Use the existing metadata line. A fast refresh still gets a visible result,
// without displacing the list or announcing automatic pagination as a refresh.
export function useLibraryRefresh(verb: "同步" | "刷新") {
  const [phase, setPhase] = useState<"pending" | "done" | "failed" | null>(null);
  const pending = phase === "pending";
  useEffect(() => {
    if (!phase || pending) return;
    const timer = window.setTimeout(() => setPhase(null), 2400);
    return () => window.clearTimeout(timer);
  }, [phase, pending]);

  const run = async (action: () => void | Promise<boolean>) => {
    if (pending) return;
    setPhase("pending");
    try {
      const result = action();
      if (result) setPhase(await result ? "done" : "failed");
      else setPhase(null);
    } catch {
      // Error details and retry actions stay in the existing page notice.
      setPhase("failed");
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

interface LibraryPageHeaderProps {
  title: string;
  onBack?: () => void;
  meta?: ReactNode;
  actions?: ReactNode;
  search?: ReactNode;
  controls?: ReactNode;
  notice?: ReactNode;
}

export function LibraryPageHeader({ title, onBack, meta, actions, search, controls, notice }: LibraryPageHeaderProps) {
  const compact = useCompactMobileLayout() && !!search;
  const [expanded, setExpanded] = useState(false);
  const controlsId = useId();
  return (
    <header className="library-page-header">
      <div className="library-header-heading">
        {onBack && <button type="button" className="library-header-back" onClick={onBack} aria-label="返回最近播放">
          <CaretLeft size={20} weight="bold" aria-hidden="true" />返回
        </button>}
        <div className="library-header-identity">
          <h1 title={title}>{title}</h1>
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
  );
}

interface LibrarySearchProps {
  label: string;
  placeholder: string;
  value: string;
  onChange: (value: string) => void;
  inputRef?: Ref<HTMLInputElement>;
}

export function LibrarySearch({ label, placeholder, value, onChange, inputRef }: LibrarySearchProps) {
  const field = useRef<HTMLDivElement>(null);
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
        aria-keyshortcuts="Control+K Meta+K"
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing && window.dlsitePlayer?.isMobile) {
            event.currentTarget.blur();
            return;
          }
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          if (value) onChange("");
          else event.currentTarget.blur();
        }}
        onChange={(event) => onChange(event.currentTarget.value)}
        placeholder={placeholder}
        ref={inputRef}
        type="search"
        value={value}
      />
      {value ? (
        <button type="button" aria-label="清空搜索" title="清空搜索 (Esc)" onClick={() => onChange("")}>
          <X aria-hidden="true" size={15} weight="bold" />
        </button>
      ) : <kbd aria-hidden="true">{mac ? "⌘ K" : "Ctrl K"}</kbd>}
    </div>
  );
}
