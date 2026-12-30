import { useCallback, useEffect, useRef, type ReactNode } from "react";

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

/**
 * 统一对话框：遮罩点击关闭、Esc 关闭、Tab 焦点圈定、打开时聚焦、关闭后恢复焦点。
 * 三个既有对话框（URL 输入 / 资料库类型 / 破坏性确认）共用同一套可访问性行为。
 */
export function ModalDialog({
  titleId,
  descriptionId,
  role = "dialog",
  className,
  initialFocusRef,
  onClose,
  children,
}: ModalDialogProps) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const target = initialFocusRef?.current
      ?? boxRef.current?.querySelector<HTMLElement>(focusableSelector)
      ?? boxRef.current;
    target?.focus();
    // Restoring a partly visible card must not recenter its scroll container.
    return () => previousFocus?.focus({ preventScroll: true });
  }, [initialFocusRef]);

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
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
      if (event.shiftKey && (active === first || !boxRef.current.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !boxRef.current.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    },
    [onClose],
  );

  return (
    <div className="dialog-overlay" onClick={onClose}>
      <div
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
