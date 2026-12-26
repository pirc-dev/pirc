// Builds the hosted web client's page into dist-hosted/ (docs/web.md,
// section 7), as fixed files apart from the relay, for a static host such
// as Cloudflare Pages:
//   index.html               the page (hosted.html), at the site's root
//   assets/                  its code, named by content
//   _headers                 the HTTP headers: the page's Content Security
//                            Policy, with what only a header can say
//   third-party-licenses.txt the licences of the third-party code in it
// and the icons and manifests (light and dark) from public/ that installing
// it needs. The deployment adds hosted.json, naming its relay. Every address
// the host does not have serves index.html, as a chat's (/s/...) must.
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { thirdPartyLicenses } from "./licenses-plugin.ts";

// The policy the page states in its meta tag, and as a header what a meta
// tag cannot: no framing by any other site. 'self', not 'none': a frame
// of the page's own blobs (a PDF in FileView.tsx) takes on the page's
// policy, and WebKit refuses it under 'none'.
export function headers(html: string): string {
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1];
  if (!csp) throw new Error("hosted.html states no Content Security Policy");
  return [
    "/*",
    `  Content-Security-Policy: ${csp}; frame-ancestors 'self'`,
    "  X-Frame-Options: DENY",
    "  X-Content-Type-Options: nosniff",
    "  Referrer-Policy: no-referrer",
    "  Cross-Origin-Opener-Policy: same-origin",
    "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "  Strict-Transport-Security: max-age=31536000; includeSubDomains",
    "/assets/*",
    "  Cache-Control: public, max-age=31536000, immutable",
    "",
  ].join("\n");
}

function hostedFiles(): Plugin {
  let out = "";
  return {
    name: "hosted-files",
    apply: "build",
    configResolved(c) {
      out = resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      renameSync(resolve(out, "hosted.html"), resolve(out, "index.html"));
      // The self-hosted page's service worker, which this one never registers.
      rmSync(resolve(out, "sw.js"), { force: true });
      writeFileSync(resolve(out, "_headers"), headers(readFileSync(resolve(out, "index.html"), "utf8")));
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  // From the root, whatever the address: a chat's is /s/<id>.
  base: "/",
  plugins: [react(), tailwindcss(), thirdPartyLicenses("PiRC's hosted web client: the page"), hostedFiles()],
  build: { outDir: "dist-hosted", emptyOutDir: true, assetsInlineLimit: 0, rollupOptions: { input: "hosted.html" } },
});
