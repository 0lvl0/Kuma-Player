// Optional presentation settings can be kept in React when WebView storage
// is unavailable. Explicit save forms handle their own persistence errors.
export function readPreference(key: string, storage?: Pick<Storage, "getItem">) {
  try { return (storage ?? localStorage).getItem(key); }
  catch { return null; }
}

export function rememberPreference(key: string, value: string) {
  try { localStorage.setItem(key, value); return true; }
  catch { return false; }
}
