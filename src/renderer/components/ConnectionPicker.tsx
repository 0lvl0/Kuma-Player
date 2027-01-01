import { PencilSimple, Plus } from "@phosphor-icons/react";
import type { ReactNode } from "react";

interface ConnectionPickerProps {
  name: string;
  current: string;
  options: { url: string; username?: string }[];
  disabled: boolean;
  onSelect: (url: string) => void;
  onEdit: (url: string) => void;
  children?: ReactNode;
  removeAction?: ReactNode;
}

/** The selection follows the last verified connection, even while a switch is pending. */
export function ConnectionPicker({ name, current, options, disabled, onSelect, onEdit, children, removeAction }: ConnectionPickerProps) {
  return <>
    {options.length ? (
      <select aria-label={`已保存的${name}`} title={current} value={current} disabled={disabled}
        onChange={event => onSelect(event.target.value)}>
        {!current && <option value="" disabled>选择已保存的连接</option>}
        {options.map(({ url, username }) => (
          <option key={url} value={url}>{username ? `${url} · ${username}` : url}</option>
        ))}
      </select>
    ) : <span className="settings-field-hint">尚未添加</span>}
    <div className="settings-connection-actions">
      {children}
      {current && <button type="button" className="settings-secondary-button" disabled={disabled}
        aria-label={`编辑${name}`} onClick={() => onEdit(current)}>
        <PencilSimple aria-hidden="true" size={16} />编辑
      </button>}
      <button type="button" className={current ? "settings-secondary-button" : "settings-save-button"}
        disabled={disabled} aria-label={`添加${name}`} onClick={() => onEdit("")}>
        <Plus aria-hidden="true" size={16} />添加
      </button>
      {removeAction}
    </div>
  </>;
}
