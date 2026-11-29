// The hosted web client's page (web/page/src/hosted) in Chromium, Firefox
// and WebKit, against the Go relay and the test phone
// (extension/test/join-phone.ts): it joins by its code, keeps its keys and
// account across a reload, learns from the relay that the phone removed
// it, joins again, leaves, and says plainly when the browser lacks the
// keys it needs. Skipped where Playwright's browsers are not installed
// (`pnpm exec playwright install chromium firefox webkit`).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { ROLE_CLIENT } from "@pirc/e2e";
import { FrameSchema } from "@pirc/protocol/v1alpha2";
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from "playwright";

import { phone, v1, version } from "../../extension/test/account-fixture.ts";
import { nextCounter, nextRequest, p, phoneJoins, relay } from "../../extension/test/join-phone.ts";

const page = join(import.meta.dirname, "..", "page");
// Built afresh for this file, apart from any other test file building it at once.
const dist = mkdtempSync(join(tmpdir(), "pirc-hosted-page-"));
const engines: [string, BrowserType][] = [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
];
const missing = engines.filter(([, e]) => !existsSync(e.executablePath())).map(([n]) => n);
const skip = missing.length ? `Playwright's ${missing.join(", ")} not installed` : false;

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".wasm": "application/wasm", ".json": "application/json" };
let server: Server;
let url = "";

before(async () => {
  if (skip) return;
  execFileSync(join(page, "..", "node_modules", ".bin", "vite"), ["build", "--config", "vite.hosted.config.ts", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], { cwd: page, stdio: "inherit" });
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/hosted.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ relay: relay.origin }));
    }
    // Any other path is the page's own, as on Cloudflare Pages: it routes in the browser.
    let file = normalize(join(dist, path));
    if (!file.startsWith(dist)) {
      res.writeHead(404);
      return res.end();
    }
    if (path === "/" || !existsSync(file)) {
      if (path.startsWith("/assets/")) {
        res.writeHead(404);
        return res.end();
      }
      file = join(dist, "hosted.html");
    }
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    // The test relay is plain ws://, which the page's policy allows only here.
    res.end(file.endsWith(".html") ? readFileSync(file, "utf8").replace("connect-src 'self' wss:", "connect-src 'self' wss: ws:") : readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
after(() => {
  server?.close();
  rmSync(dist, { recursive: true, force: true });
});

// The newest version the relay holds: each is built on it.
let latest = v1;

async function publish(list: Uint8Array): Promise<void> {
  const id = `w${nextRequest()}`;
  p.conn.send(create(FrameSchema, { body: { case: "publishList", value: { requestId: id, list } } }));
  await p.next("Done", (f) => (f.body.case === "done" && f.body.value.requestId === id ? f : undefined));
  latest = list;
}

const text = (pg: Page, testId: string) => pg.getByTestId(testId).textContent({ timeout: 15_000 });

async function joinText(pg: Page): Promise<string> {
  await pg.waitForFunction(() => (document.querySelector('[data-testid="join-text"]')?.textContent ?? "").length > 0, undefined, { timeout: 15_000 });
  return (await text(pg, "join-text"))!;
}

// The phone scans the page's code and adds the browser on top of the
// newest version.
async function approve(pg: Page) {
  const code = await joinText(pg);
  const offered = await phoneJoins(code, { role: ROLE_CLIENT, list: (c) => (latest = version(nextCounter(), [phone, c], undefined, latest)) });
  assert.ok(offered);
  assert.equal(offered.role, ROLE_CLIENT);
  return offered;
}

// Joined: the web app's own screens, over the account's sessions, none yet,
// and connected to the relay: no banner saying otherwise.
async function connected(pg: Page) {
  await pg.getByText("No pi sessions are running.").waitFor({ timeout: 15_000 }).catch(async (e) => {
    throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}`);
  });
  await pg.getByText(/Reconnecting to the relay|Connecting to the server/).waitFor({ state: "hidden", timeout: 15_000 });
}

// Leaving, from Settings.
async function leave(pg: Page) {
  await pg.getByRole("button", { name: "Settings" }).click();
  await pg.getByText("Leave this account").waitFor();
  await pg.getByRole("button", { name: "Leave", exact: true }).click();
  await pg.getByText("Leave your account?").waitFor();
  await pg.getByRole("button", { name: "Leave", exact: true }).click();
}

for (const [name, engine] of engines) {
  test(`${name}: joins by its code, keeps it across a reload, learns of its removal closed and open, and leaves`, { skip }, async () => {
    const browser: Browser = await engine.launch();
    try {
      const ctx = await browser.newContext();
      ctx.on("weberror", (e) => console.error(`${name}: ${e.error().message}`));
      const pg = await ctx.newPage();
      await pg.goto(url);
      await pg.getByText("Add this browser").waitFor();
      await pg.getByRole("img", { name: "QR code to join this browser to your account" }).waitFor();
      await approve(pg);
      await connected(pg);

      // The keys and the account are kept: a reload logs in again. The
      // signing key's private half cannot be read out; the channel and box
      // keys are kept only sealed.
      await pg.reload();
      await connected(pg);
      const kept = await pg.evaluate(
        () =>
          new Promise<string[]>((resolve, reject) => {
            const r = indexedDB.open("pirc-hosted");
            r.onsuccess = () => {
              const g = r.result.transaction("state").objectStore("state").get("browser");
              g.onsuccess = () => {
                const k = g.result.keys;
                resolve([String(k.signing.privateKey.extractable), String(k.wrap.extractable), Object.keys(k.channel).sort().join(","), Object.keys(k.box).sort().join(",")]);
              };
              g.onerror = () => reject(g.error);
            };
            r.onerror = () => reject(r.error);
          }),
      );
      assert.deepEqual(kept, ["false", "false", "iv,sealed", "iv,sealed"]);

      // Removed while the page is closed: the relay gives it the version
      // without it at its next login, then refuses it.
      await pg.close();
      await publish(version(nextCounter(), [phone], undefined, latest));
      const pg2 = await ctx.newPage();
      await pg2.goto(url);
      await pg2.getByText("Your phone removed this browser").waitFor({ timeout: 15_000 });
      await pg2.reload();
      await pg2.getByText("Your phone removed this browser").waitFor();

      // Joining again makes new keys and a new code; removed while open,
      // it learns at once.
      await pg2.getByRole("button", { name: "Join again" }).click();
      await approve(pg2);
      await connected(pg2);
      await publish(version(nextCounter(), [phone], undefined, latest));
      await pg2.getByText("Your phone removed this browser").waitFor({ timeout: 15_000 });

      // A third time, and then it leaves.
      await pg2.getByRole("button", { name: "Join again" }).click();
      const again = await approve(pg2);
      await connected(pg2);

      // Leaving forgets it: a reload shows a new code.
      await leave(pg2);
      await pg2.getByText("Add this browser").waitFor();
      await pg2.reload();
      await joinText(pg2);
      const stored = await pg2.evaluate(
        () =>
          new Promise<number>((resolve, reject) => {
            const r = indexedDB.open("pirc-hosted");
            r.onsuccess = () => {
              const c = r.result.transaction("state").objectStore("state").count();
              c.onsuccess = () => resolve(c.result);
              c.onerror = () => reject(c.error);
            };
            r.onerror = () => reject(r.error);
          }),
      );
      assert.equal(stored, 0);
      // Still on the phone's list until the phone removes it.
      assert.ok(again.signingKey.length === 32);
      await publish(version(nextCounter(), [phone], undefined, latest));
    } finally {
      await browser.close();
    }
  });

  test(`${name}: tabs share one browser: a removal, a new join and leaving reach the others; a tab that missed them keeps the newer join`, { skip }, async () => {
    const browser = await engine.launch();
    try {
      const ctx = await browser.newContext();
      const a = await ctx.newPage();
      await a.goto(url);
      await approve(a);
      await connected(a);
      const b = await ctx.newPage();
      await b.goto(url);
      await connected(b);
      // C hears of no other tab's change, as a browser without
      // BroadcastChannel, or a message missed.
      const c = await ctx.newPage();
      await c.addInitScript(() => delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel);
      await c.goto(url);
      await connected(c);

      await publish(version(nextCounter(), [phone], undefined, latest));
      for (const pg of [a, b, c]) await pg.getByText("Your phone removed this browser").waitFor({ timeout: 15_000 });

      // A joins again: B follows at once; C, which missed it, shows the
      // removal still, and its Join again keeps A's new keys.
      await a.getByRole("button", { name: "Join again" }).click();
      await approve(a);
      await connected(a);
      await connected(b);
      await c.getByText("Your phone removed this browser").waitFor();
      await c.getByRole("button", { name: "Join again" }).click();
      await connected(c);
      await connected(a);

      // Leaving in A ends B at once.
      await leave(a);
      await joinText(a);
      await joinText(b);
      await publish(version(nextCounter(), [phone], undefined, latest));
    } finally {
      await browser.close();
    }
  });

  test(`${name}: a browser without WebCrypto's Ed25519 is told so`, { skip }, async () => {
    const browser = await engine.launch();
    try {
      const ctx = await browser.newContext();
      await ctx.addInitScript(() => {
        const generate = crypto.subtle.generateKey.bind(crypto.subtle);
        crypto.subtle.generateKey = ((alg: AlgorithmIdentifier, ...rest: [boolean, KeyUsage[]]) =>
          (typeof alg === "string" ? alg : alg.name) === "Ed25519" ? Promise.reject(new DOMException("unsupported", "NotSupportedError")) : generate(alg, ...rest)) as typeof crypto.subtle.generateKey;
      });
      const pg = await ctx.newPage();
      await pg.goto(url);
      await pg.getByText("This browser can't hold PiRC's keys").waitFor({ timeout: 15_000 });
      await pg.getByText("It lacks Ed25519 keys.", { exact: false }).waitFor();
    } finally {
      await browser.close();
    }
  });
}
