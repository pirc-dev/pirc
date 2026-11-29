// The page is sent to every browser, and with it the third-party code it
// carries: their licences go with it, at /third-party-licenses.txt. Both
// builds of the page use it (vite.config.ts, vite.hosted.config.ts).
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { Plugin } from "vite";

import { licenses, packageRoots } from "../../sh/licenses.ts";

export function thirdPartyLicenses(what: string): Plugin {
  return {
    name: "third-party-licenses",
    apply: "build",
    generateBundle() {
      const roots = packageRoots([...this.getModuleIds()].map((id) => id.replace(/^\0/, "").split("?")[0]));
      // Tailwind writes its CSS outside the module graph, so it is not
      // among the modules; the page's CSS carries its code.
      roots.push(dirname(createRequire(import.meta.url).resolve("tailwindcss/package.json")));
      this.emitFile({ type: "asset", fileName: "third-party-licenses.txt", source: licenses(what, roots) });
    },
  };
}
