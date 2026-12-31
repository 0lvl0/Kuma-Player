import { renderWithRecovery } from "./RenderBoundary";
import App from "./App";
import { AppearanceProvider } from "./appearance";
import "./styles.css";
import "./focused-shell.css";
import "./settings.css";
import "./scrollbars.css";
import "./transport.css";

// Older versions stored the subtitle service key in localStorage.
try { localStorage.removeItem("translation.apiKey"); }
catch { /* Storage may be disabled. Retry the legacy cleanup on the next launch. */ }

const root = renderWithRecovery("main", <AppearanceProvider><App /></AppearanceProvider>);

// A full mobile WebView reload may leave subscriptions, image surfaces and
// pending effects alive in the outgoing document. Never tear down a parked
// page (including the back/forward cache) or stop the native decoder here.
if (window.dlsitePlayer?.isMobile) {
  window.addEventListener("pagehide", event => {
    if (!event.persisted) root.unmount();
  });
}
