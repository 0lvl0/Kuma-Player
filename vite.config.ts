import { resolve } from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  base: "./",
  plugins: [react()],
  build: {
    outDir: "dist-renderer",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        subtitle: resolve(__dirname, "subtitle.html")
      }
    }
  },
  server: {
    host: "127.0.0.1",
    port: 5173
  }
});
