import { useCallback, useEffectEvent, useLayoutEffect, useRef, type ReactNode } from "react";

export interface ModalDialogProps {
  /** 标题元素 id（用于 aria-labelledby），由调用方渲染对应 id 的标题。 */
  titleId: string;
  /** 描述元素 id（可选，用于 aria-describedby）。 */
  descriptionId?: string;
  /** "dialog"（普通）或 "alertdialog"（需要立即确认的破坏性操作）。 */
  role?: "dialog" | "alertdialog";
  /** 额外类名，附加到 .dialog-box 上。 */
  className?: string;
  /** 初始聚焦元素；缺省时为对话框内第一个可聚焦元素。 */
  initialFocusRef?: React.RefObject<HTMLElement | null>;
  /** 提交时全部控件暂不可用，由对话框保留焦点并阻止关闭。 */
  busy?: boolean;
  onClose: () => void;
  children: ReactNode;
}

const focusableSelector = [
  "button:not([disabled])",
  "a[href]",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

// A fixed overlay can still span the layout viewport after iPad rotation.
// Only inset the parts outside the visible area that WebKit hasn't moved.
function trackKeyboard(box: HTMLElement) {
  const viewport = window.visualViewport;
  const overlay = box.parentElement;
  if (window.dlsitePlayer?.platform !== "ios" || !viewport || !overlay) return;

  let frame = 0;
  const clear = () => {
    overlay.style.removeProperty("--dialog-covered-top");
    overlay.style.removeProperty("--dialog-covered-bottom");
  };
  const update = () => {
    frame = 0;
    if (viewport.scale !== 1 || !viewport.height ||
        !box.querySelector("input:not([type=checkbox], [type=radio], [type=range]), textarea, select")) {
      clear();
      return;
    }
    const rect = overlay.getBoundingClientRect();
    // When iOS pans the page to the caret, the same pan can appear both as a
    // positive viewport offset and as a negative overlay top. Count it once.
    const visibleTop = Math.max(0, viewport.offsetTop + Math.min(0, rect.top));
    const top = Math.max(0, visibleTop - rect.top);
    const bottom = Math.max(0, rect.bottom - visibleTop - viewport.height);
    if (top + bottom >= rect.height || !(top || bottom)) return clear();
    overlay.style.setProperty("--dialog-covered-top", top + "px");
    overlay.style.setProperty("--dialog-covered-bottom", bottom + "px");

    // A landscape phone may have less space than the dialog's contents.
    // Move only the dialog's own scrollport, leaving the work underneath still.
    const field = document.activeElement;
    if (field && box.contains(field) && field.matches("input, textarea") && box.scrollHeight > box.clientHeight) {
      const bounds = box.getBoundingClientRect();
      const input = field.getBoundingClientRect();
      if (input.bottom > bounds.bottom) box.scrollTop += input.bottom - bounds.bottom + 4;
      else if (input.top < bounds.top) box.scrollTop -= bounds.top - input.top + 4;
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  viewport.addEventListener("resize", schedule);
  viewport.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  schedule();
  return () => {
    viewport.removeEventListener("resize", schedule);
    viewport.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    cancelAnimationFrame(frame);
    clear();
  };
}

/**
 * 统一对话框：遮罩点击关闭、Esc 关闭、Tab 焦点圈定、打开时聚焦、关闭后恢复焦点。
 */
export function ModalDialog({
  titleId,
  descriptionId,
  role = "dialog",
  className,
  initialFocusRef,
  busy = false,
  onClose,
  children,
}: ModalDialogProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const backdropPress = useRef<{ id: number; x: number; y: number; released: boolean } | null>(null);

  // 初始目标可能随后台列表加载而变化，只在打开或提交失败时读取。
  const focusInitial = useEffectEvent(() => {
    const target = initialFocusRef?.current
      ?? boxRef.current?.querySelector<HTMLElement>(focusableSelector)
      ?? boxRef.current;
    target?.focus();
  });

  useLayoutEffect(() => {
    const box = boxRef.current;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusInitial();
    const stopTracking = box && trackKeyboard(box);
    // Restoring a partly visible card must not recenter its scroll container.
    return () => {
      stopTracking?.();
      if (document.activeElement === document.body || box?.contains(document.activeElement)) {
        previousFocus?.focus({ preventScroll: true });
      }
    };
  }, []);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const active = document.activeElement;
    if (busy && (active === document.body || box.contains(active))) {
      box.focus({ preventScroll: true });
    } else if (!busy && active === box) {
      // 请求失败时只归还自己托管的焦点，避免抢走后来打开的弹窗的焦点。
      focusInitial();
    }
  }, [busy]);

  // 从输入框拖选到遮罩松开时，浏览器也会把 click 发给共同祖先（遮罩）。
  const trackBackdropPress = (event: React.PointerEvent<HTMLDivElement>) => {
    const press = backdropPress.current;
    if (!press || press.released) return;
    if (event.pointerId !== press.id || event.target !== event.currentTarget
      || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8) {
      backdropPress.current = null;
    } else if (event.type === "pointerup") {
      press.released = true;
    }
  };

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.preventDefault();
        if (!busy) onClose();
        return;
      }
      if (event.key !== "Tab" || !boxRef.current) return;
      // 焦点圈定：在首尾可聚焦元素之间循环，Tab 不会跑到遮罩后的背景控件。
      const focusables = Array.from(boxRef.current.querySelectorAll<HTMLElement>(focusableSelector));
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === boxRef.current || !boxRef.current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !boxRef.current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    },
    [busy, onClose],
  );

  return (
    <div
      className="dialog-overlay"
      onPointerDownCapture={(event) => {
        backdropPress.current = !busy && event.target === event.currentTarget && event.isPrimary && event.button === 0
          ? { id: event.pointerId, x: event.clientX, y: event.clientY, released: false }
          : null;
      }}
      onPointerMoveCapture={trackBackdropPress}
      onPointerUpCapture={trackBackdropPress}
      onPointerCancelCapture={() => { backdropPress.current = null; }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) event.preventDefault();
      }}
      onClick={(event) => {
        const released = backdropPress.current?.released;
        backdropPress.current = null;
        if (!busy && event.target === event.currentTarget && (released || event.detail === 0)) onClose();
      }}
    >
      <div
        aria-busy={busy || undefined}
        aria-describedby={descriptionId}
        aria-labelledby={titleId}
        aria-modal="true"
        className={className ? `dialog-box ${className}` : "dialog-box"}
        onClick={(event) => event.stopPropagation()}
        onKeyDown={handleKeyDown}
        ref={boxRef}
        role={role}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>
  );
}
