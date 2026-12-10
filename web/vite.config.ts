import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

// The API: the real server or the mock server (bun run mock). Both listen on 8080 by default.
const API = process.env.AGENTPLANE_API ?? "http://127.0.0.1:8080";

export default defineConfig({
  base: "/",
  plugins: [react(), tailwindcss()],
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
