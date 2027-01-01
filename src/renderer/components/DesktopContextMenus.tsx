import {
  ArrowsIn, ArrowsOut, CaretLeft, CaretRight, CheckSquare, Clipboard, ClosedCaptioning,
  Copy, Heart, Image, Info, ListPlus, Pause, Play, Scissors, SkipBack, SkipForward, Stop, X, type Icon,
} from "@phosphor-icons/react";
import type { EnqueueFile } from "../hooks/usePlaybackSession";
import { useEffect, useEffectEvent, useState } from "react";
import { ContextMenu, menuPoint, type MenuPoint } from "./ContextMenu";
import { PlayerNotice } from "./PlayerNotice";

type Field = HTMLInputElement | HTMLTextAreaElement;
type Item = { label: string; icon: Icon; run: () => void | Promise<void> };
type Menu = { point: MenuPoint; label: string; source: HTMLElement; editor?: Field; items: Item[] };

// Only explicitly marked controls participate. Reuse the visible control's
// action, including its disabled state, rather than dispatching a second IPC.
const commands: Record<string, [string, Icon]> = {
  details: ["查看作品详情", Info], play: ["播放", Play], pause: ["暂停", Pause],
  previous: ["上一项", SkipBack], next: ["下一项", SkipForward], stop: ["停止播放", Stop],
  fullscreen: ["全屏播放", ArrowsOut], exitFullscreen: ["退出全屏", ArrowsIn],
  like: ["加入我喜欢的", Heart], unlike: ["取消喜欢", Heart],
  lists: ["管理列表", ListPlus], add: ["添加到 Kuma 播放列表", ListPlus], asmr: ["加入 ASMR.ONE 播放列表", ListPlus],
  preview: ["预览图片", Image], subtitle: ["加载字幕", ClosedCaptioning], seek: ["跳转到此处", Play],
  prevImage: ["上一张图片", CaretLeft], nextImage: ["下一张图片", CaretRight], closeImage: ["关闭图片查看", X],
};

function groupItems(group: HTMLElement) {
  const items: Item[] = [];
  const buttons = group instanceof HTMLButtonElement
    ? [group] : group.querySelectorAll<HTMLButtonElement>("button[data-context-action]");
  for (const button of buttons) {
    const key = button.dataset.contextAction;
    if (!key || !Object.hasOwn(commands, key) || button.disabled || button.closest("[data-context-menu]") !== group) continue;
    const [label, icon] = commands[key];
    items.push({ label, icon, run() {
      // A pending search can make the old grid inert while its menu is open.
      if (!button.isConnected || button.closest("[inert]")) return;
      if (button.dataset.contextAction === key && !button.disabled) button.click();
    } });
  }
  const text = group.dataset.contextCopy;
  if (text) items.push({
    label: group.dataset.contextCopyLabel || "复制文件名", icon: Copy,
    run: () => navigator.clipboard.writeText(text),
  });
  return items;
}

function editItems(field: Field) {
  if (field.disabled) return [];
  const items: Item[] = [];
  const selected = field.selectionStart !== field.selectionEnd;
  if (selected && field.type !== "password") {
    if (!field.readOnly) items.push({ label: "剪切", icon: Scissors, run: () => {
      if (!document.execCommand("cut")) throw new Error();
    } });
    items.push({ label: "复制", icon: Copy, run: () => {
      if (!document.execCommand("copy")) throw new Error();
    } });
  }
  if (!field.readOnly) items.push({ label: "粘贴", icon: Clipboard, run: async () => {
    // Read only on the explicit Paste action. A delayed permission prompt
    // must never insert into a different field.
    const text = await navigator.clipboard.readText();
    if (text && document.activeElement === field && !document.execCommand("insertText", false, text)) throw new Error();
  } });
  if (field.value) items.push({ label: "全选", icon: CheckSquare, run: () => field.select() });
  return items;
}

export function DesktopContextMenus({ onEnqueue }: { onEnqueue?: EnqueueFile }) {
  const enqueue = useEffectEvent<EnqueueFile>((...args) => onEnqueue?.(...args));
  const [menu, setMenu] = useState<Menu | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    const handle = (event: MouseEvent) => {
      // React has already handled list, gallery and queue menus. This last
      // handler also covers portals, dialogs and the Windows title bar.
      if (event.defaultPrevented) return;
      event.preventDefault();
      setMenu(null);
      const target = event.target;
      if (!(target instanceof Element) || target.closest('[role="menu"]')) return;
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement
        && ["text", "search", "url", "email", "password", "tel", "number"].includes(target.type)) {
        const items = editItems(target);
        if (!items.length) return;
        target.focus({ preventScroll: true });
        setMenu({ point: menuPoint(event), label: "文本编辑", source: target, editor: target, items });
        return;
      }
      const file = target.closest<HTMLElement>("[data-queue-item]");
      if (file?.dataset.queueItem) {
        const key = file.dataset.queueItem;
        const items = groupItems(file);
        const place = (where: "next" | "end") => {
          if (file.isConnected && file.dataset.queueItem === key) enqueue(key, where);
        };
        items.splice(items[0]?.label === "播放" ? 1 : 0, 0,
          { label: "下一首播放", icon: SkipForward, run: () => place("next") },
          { label: "追加到末尾", icon: ListPlus, run: () => place("end") });
        setMenu({ point: menuPoint(event), source: file, label: file.dataset.contextMenu ?? "文件操作", items });
        return;
      }
      const group = target.closest<HTMLElement>('[data-context-menu], [role="dialog"], [role="alertdialog"]');
      if (!group?.dataset.contextMenu || target.closest("select, input, [contenteditable]")) return;
      const items = groupItems(group);
      if (items.length) setMenu({
        point: menuPoint(event), label: group.dataset.contextMenu, items,
        source: target.closest<HTMLElement>("button") ?? group.querySelector("button") ?? group,
      });
    };
    document.addEventListener("contextmenu", handle);
    return () => document.removeEventListener("contextmenu", handle);
  }, []);

  return <>
    {menu && <ContextMenu point={menu.point} label={menu.label} editor={menu.editor}
      onClose={() => setMenu(null)} onEscape={() => menu.source.focus({ preventScroll: true })}>
      {menu.items.map(({ label, icon: ItemIcon, run }) =>
        <button key={label} role="menuitem" type="button" onClick={async () => {
          try { await run(); }
          catch { setError(`无法${label}，请使用系统快捷键。`); }
        }}>
          <ItemIcon size={17} aria-hidden="true" />{label}
        </button>)}
    </ContextMenu>}
    {error && <PlayerNotice className="app-notice app-notice-error" role="alert" text={error} onDismiss={() => setError("")} />}
  </>;
}
