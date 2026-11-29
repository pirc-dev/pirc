// Builds the page into dist/, which pirc-web serves. In development,
// `vite` here serves it with /api proxied to a pirc-web started with
// --origin http://localhost:5173 --listen 127.0.0.1:7402 --plaintext.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { thirdPartyLicenses } from "./licenses-plugin.ts";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react(), tailwindcss(), thirdPartyLicenses("PiRC's web app: the page")],
  // Nothing inlined as a data: URI, which the CSP (the page's own files
  // only) would refuse: a small font file among them.
  build: { outDir: "dist", emptyOutDir: true, assetsInlineLimit: 0 },
  server: {
    port: 5173,
    strictPort: true,
    proxy: { "/api": { target: process.env.PIRC_WEB_DEV_SERVER ?? "http://127.0.0.1:7402", changeOrigin: false } },
  },
});
