import { useCallback, useLayoutEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";

/** 保留编辑中的文本。焦点切换、回车、离页只提交一次最后的合法输入。 */
export function useNumberPreference(
  saved: number | undefined,
  save: (value: number) => void,
  onEdit: () => void,
  idleMs?: number,
) {
  const [draft, setDraft] = useState<string>();
  const [invalid, setInvalid] = useState(false);
  const pending = useRef<(() => void) | null>(null);
  const timer = useRef<number>(undefined);
  const flush = useCallback(() => {
    window.clearTimeout(timer.current);
    const commit = pending.current;
    pending.current = null;
    commit?.();
  }, []);

  useLayoutEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [flush]);

  return {
    value: draft ?? saved ?? "",
    "aria-invalid": invalid || undefined,
    onChange({ currentTarget }: ChangeEvent<HTMLInputElement>) {
      window.clearTimeout(timer.current);
      const value = currentTarget.valueAsNumber;
      const valid = currentTarget.validity.valid && Number.isInteger(value);
      setDraft(currentTarget.value);
      setInvalid(!valid);
      onEdit();
      pending.current = valid ? () => save(value) : null;
      if (valid && idleMs) timer.current = window.setTimeout(flush, idleMs);
    },
    onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
      if (event.key !== "Enter" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      flush();
    },
    onBlur: flush,
  };
}
