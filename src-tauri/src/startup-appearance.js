// Tauri invokes this at document start, before the stylesheet and React.
function applyStartupAppearance(saved, explicit) {
  // A reload reuses the original window initialization script. A more recent
  // successful save in this WebView supersedes the window's initial choice.
  try {
    const latest = sessionStorage.getItem("app.appearance");
    if (latest === "light" || latest === "dark" || latest === "system") saved = latest;
  } catch { /* The native snapshot is sufficient if storage is disabled. */ }

  function apply() {
    const root = document.documentElement;
    if (!root) return false;
    root.dataset.appearance = saved;
    // Match useDarkAppearance. On macOS the native WebView applies the
    // window preference to matchMedia, including for a forced appearance.
    const dark = explicit && saved !== "system" ? saved === "dark"
      : (window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? true);
    root.dataset.theme = dark ? "dark" : "light";
    return true;
  }
  if (apply()) return;
  const observer = new MutationObserver(() => {
    if (apply()) observer.disconnect();
  });
  observer.observe(document, { childList: true });
}
