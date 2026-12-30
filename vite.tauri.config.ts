import { defineConfig, mergeConfig } from "vite";
import base from "./vite.config";
import tauri from "./src-tauri/tauri.conf.json";

// Install the Tauri bridge before loading either renderer.
export default mergeConfig(base, defineConfig({
  build: { outDir: "dist-tauri", target: ["safari15", "chrome105"] },
  server: { host: "127.0.0.1", port: 1420, strictPort: true },
  plugins: [{
    name: "kuma-tauri-host",
    transformIndexHtml: {
      order: "pre",
      handler: (html, context) => {
        // Use the packaged policy for WebViews relying on meta CSP. Only
        // the development server needs a socket for hot replacement.
        const subtitle = html.includes("/src/subtitle-renderer/main.tsx");
        const policy = tauri.app.security.csp.split("; ")
          .filter(rule => !rule.startsWith("frame-ancestors "))
          .map(rule => {
            if (subtitle && rule.startsWith("img-src ")) return "img-src 'self' data: blob:";
            if (subtitle && rule.startsWith("media-src ")) return "media-src 'none'";
            if (rule.startsWith("connect-src ")) {
              const sources = subtitle ? rule.replace(" http://127.0.0.1:*", "") : rule;
              return context.server ? sources + " ws://127.0.0.1:1420" : sources;
            }
            return rule;
          }).join("; ");
        return html
        .replace('/src/renderer/main.tsx', '/src/renderer/tauri/entry.ts')
        .replace('/src/subtitle-renderer/main.tsx', '/src/renderer/tauri/subtitle.ts')
        .replace(/content="default-src [^"]+"/, `content="${policy}"`);
      }
    }
  }]
}));
