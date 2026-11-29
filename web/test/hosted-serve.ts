// The hosted page for the browser tests: built afresh into a directory of
// its own (apart from any other test file building it at once) and served
// as Cloudflare Pages serves it: its files, the headers its _headers names
// for each path, hosted.json naming the test relay, and index.html for any
// address it does not have but under /assets/.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";

const page = join(import.meta.dirname, "..", "page");
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png", ".txt": "text/plain" };

export interface Served {
  url: string;
  dist: string;
  close(): void;
}

// _headers as Pages reads it: a path pattern (`*` for any run of
// characters), then its headers, indented.
function rules(text: string): { pattern: RegExp; headers: [string, string][] }[] {
  const out: { pattern: RegExp; headers: [string, string][] }[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      out.push({ pattern: new RegExp(`^${line.trim().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`), headers: [] });
      continue;
    }
    const at = line.indexOf(":");
    out.at(-1)!.headers.push([line.slice(0, at).trim(), line.slice(at + 1).trim()]);
  }
  return out;
}

// The test relay is plain ws://, which the page's policy allows only here.
const withWs = (s: string) => s.replace("connect-src 'self' wss:", "connect-src 'self' wss: ws:");

export async function serveHosted(relayOrigin: string): Promise<Served> {
  const dist = mkdtempSync(join(tmpdir(), "pirc-hosted-page-"));
  execFileSync(join(page, "..", "node_modules", ".bin", "vite"), ["build", "--config", "vite.hosted.config.ts", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], { cwd: page, stdio: "inherit" });
  const headers = rules(readFileSync(join(dist, "_headers"), "utf8"));
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const named = headers.filter((r) => r.pattern.test(path)).flatMap((r) => r.headers.map(([k, v]): [string, string] => [k, k.toLowerCase() === "content-security-policy" ? withWs(v) : v]));
    if (path === "/hosted.json") {
      res.writeHead(200, [...named, ["content-type", "application/json"]]);
      return res.end(JSON.stringify({ relay: relayOrigin }));
    }
    let file = normalize(join(dist, path));
    if (!file.startsWith(dist) || path === "/_headers") {
      res.writeHead(404);
      return res.end();
    }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      if (path.startsWith("/assets/")) {
        res.writeHead(404);
        return res.end();
      }
      file = join(dist, "index.html");
    }
    res.writeHead(200, [...named, ["content-type", TYPES[extname(file)] ?? "application/octet-stream"]]);
    res.end(file.endsWith(".html") ? withWs(readFileSync(file, "utf8")) : readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    dist,
    close() {
      server.close();
      rmSync(dist, { recursive: true, force: true });
    },
  };
}
