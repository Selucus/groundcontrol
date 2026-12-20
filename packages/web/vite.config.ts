import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const core = process.env.GROUNDCONTROL_CORE ?? "http://127.0.0.1:7777";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      // Runtime code only needs the client; importing it directly keeps zod out of the bundle.
      { find: /^@groundcontrol\/shared\/client$/, replacement: fileURLToPath(new URL("../shared/src/client.ts", import.meta.url)) },
      { find: /^@groundcontrol\/shared$/, replacement: fileURLToPath(new URL("../shared/src/index.ts", import.meta.url)) },
    ],
  },
  server: {
    port: 5199,
    proxy: {
      "/api": { target: core, changeOrigin: false, ws: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
  },
});
