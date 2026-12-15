import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The API: the real server or the mock server (bun run mock). Both listen on 8080 by default.
const API = process.env.AGENTPLANE_API ?? "http://127.0.0.1:8080";

// The version of Agent Plane (the root package.json): a new version throws the cache in IndexedDB away.
const APP_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;

export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
  define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    host: true,
    port: 5190,
    proxy: {
      "/v1": { target: API, changeOrigin: true },
      "/config.json": { target: API, changeOrigin: true },
    },
  },
  preview: { host: true, port: 5191 },
  build: { target: "es2022", outDir: "dist" },
});
