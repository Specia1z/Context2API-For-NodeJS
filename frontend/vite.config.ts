import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Everything is inlined into ONE index.html so the server can ship the UI as a
// single embedded string — no static file middleware, and `build-linux.sh`
// (Node SEA) keeps producing a genuinely self-contained binary.
export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: { alias: { "@": new URL("./src", import.meta.url).pathname } },
  // Dev-only: proxy API calls to the backend so the UI can run with HMR
  // against live data instead of mocks.
  server: {
    proxy: Object.fromEntries(
      ["/api", "/v1", "/health"].map((p) => [p, { target: "http://127.0.0.1:8010", changeOrigin: true }]),
    ),
  },
  build: {
    target: "es2022",
    cssCodeSplit: false,
    assetsInlineLimit: 100_000_000,
    chunkSizeWarningLimit: 4000,
    reportCompressedSize: false,
  },
});
