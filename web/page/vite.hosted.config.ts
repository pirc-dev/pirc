// Builds the hosted web client's page into dist-hosted/, as fixed files
// apart from the relay (docs/e2e.md, section 7): hosted.html, served as
// the site's index, and hosted.json beside it naming the relay. public/
// comes too, for the icons and the manifest that installing it needs;
// its service worker is the self-hosted page's and stays unregistered.
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  base: "./",
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist-hosted", emptyOutDir: true, assetsInlineLimit: 0, rollupOptions: { input: "hosted.html" } },
});
