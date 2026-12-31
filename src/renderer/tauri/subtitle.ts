import { listen } from "@tauri-apps/api/event";
import { request } from "./transport";

function dismissAfterFailure() {
  void request("subtitleOverlay:failed").catch(() => {});
}

window.subtitleOverlayHost = {
  dismissAfterFailure,
  onUpdate(listener) {
    let active = true;
    let updated = false;
    const ready = listen("subtitleOverlay:update", event => {
      updated = true;
      if (active) listener(event.payload);
    });
    void ready.then(() => request("subtitleOverlay:ready")).then(data => {
      if (active && !updated) listener(data);
    }).catch(() => { if (active) console.warn("字幕窗口暂时无法接收更新。"); });
    return () => { active = false; void ready.then(unsubscribe => unsubscribe()).catch(() => {}); };
  },
  reportLayout(size) { void request("subtitleOverlay:layout", size).catch(() => {}); },
};
document.addEventListener("contextmenu", event => event.preventDefault());
document.addEventListener("mousedown", event => {
  if (event.button === 0) void request("window:drag").catch(() => {});
});
void import("../../subtitle-renderer/main").catch(dismissAfterFailure);
