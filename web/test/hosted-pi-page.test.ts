// The hosted web client's page with a real pi, in Chromium, Firefox and
// WebKit: pi with the extension joins the account by `/pirc join`, the
// test phone adds it, then the page by its code, and the page lists pi's
// session, opens it, sends a prompt with a file and shows pi's reply, all through the
// relay end to end encrypted. Needs tmux and pi on PATH, and Playwright's
// browsers.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize } from "node:path";
import { after, before, test } from "node:test";

import { ROLE_CLIENT, ROLE_COMPUTER } from "@pirc/e2e";
import { chromium, firefox, webkit, type BrowserType } from "playwright";

import { phone, v1, version } from "../../extension/test/account-fixture.ts";
import { nextCounter, phoneJoins, relay, until } from "../../extension/test/join-phone.ts";
import { Harness, sleep, startPi } from "../../test/harness.ts";

const page = join(import.meta.dirname, "..", "page");
// Built afresh for this file, apart from any other test file building it at once.
const dist = mkdtempSync(join(tmpdir(), "pirc-hosted-page-"));
const engines: [string, BrowserType][] = [
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
];
const tools = (() => {
  try {
    execFileSync("pi", ["--version"], { stdio: "ignore" });
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const missing = engines.filter(([, e]) => !existsSync(e.executablePath())).map(([n]) => n);
const skip = !tools ? "needs pi and tmux" : missing.length ? `Playwright's ${missing.join(", ")} not installed` : false;

const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png" };
const h = new Harness();
let server: Server;
let url = "";
let latest = v1;
let computer: Awaited<ReturnType<typeof phoneJoins>>;
let folder = "";
let pi: Awaited<ReturnType<typeof startPi>>;

before(async () => {
  if (skip) return;
  execFileSync(join(page, "..", "node_modules", ".bin", "vite"), ["build", "--config", "vite.hosted.config.ts", "--outDir", dist, "--emptyOutDir", "--logLevel", "error"], { cwd: page, stdio: "inherit" });
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/hosted.json") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ relay: relay.origin }));
    }
    let file = normalize(join(dist, path));
    if (!file.startsWith(dist) || path.startsWith("/assets/") && !existsSync(file)) {
      res.writeHead(404);
      return res.end();
    }
    if (path === "/" || !existsSync(file)) file = join(dist, "hosted.html");
    res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
    // The test relay is plain ws://, which the page's policy allows only here.
    res.end(file.endsWith(".html") ? readFileSync(file, "utf8").replace("connect-src 'self' wss:", "connect-src 'self' wss: ws:") : readFileSync(file));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  // pi joins by its code; the phone adds it.
  pi = await startPi(h, undefined, "", "pi");
  folder = basename(pi.work);
  await until("pi", () => (pi.screen().trim().length > 0 ? true : undefined), 20_000);
  await sleep(1000);
  pi.keys(`/pirc join ${relay.origin}`, "Enter");
  const text = await until("the code's text", () => /PIRC1[0-9A-Z]{60}/.exec(pi.screen())?.[0], 20_000);
  computer = await phoneJoins(text, { role: ROLE_COMPUTER, list: (c) => (latest = version(nextCounter(), [phone, c])) });
  assert.ok(computer);
  await until("joined", () => (/joined the account/.test(pi.screen()) ? true : undefined), 60_000);
});
after(async () => {
  server?.close();
  rmSync(dist, { recursive: true, force: true });
  await h.close();
});

for (const [name, engine] of engines) {
  test(`${name}: the page lists a hosted pi's session, opens it, sends a prompt with a file, and shows the reply; pi has the file`, { skip, timeout: 120_000 }, async () => {
    const browser = await engine.launch();
    try {
      const pg = await (await browser.newContext()).newPage();
      await pg.setViewportSize({ width: 1000, height: 800 });
      await pg.goto(url);
      await pg.waitForFunction(() => (document.querySelector('[data-testid="join-text"]')?.textContent ?? "").length > 0, undefined, { timeout: 15_000 });
      const code = (await pg.getByTestId("join-text").textContent())!;
      const added = await phoneJoins(code, { role: ROLE_CLIENT, list: (c) => (latest = version(nextCounter(), [phone, computer!, c], undefined, latest)) });
      assert.ok(added);

      // The session, opened: by its folder until pi names it from the
      // first prompt (an earlier browser's).
      const row = pg.getByRole("button", { name: new RegExp(`${folder}|hello from`) }).first();
      await row.waitFor({ timeout: 30_000 }).catch(async (e) => {
        throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}`);
      });
      await row.click();
      const box = pg.getByRole("textbox", { name: "Message" });
      await box.waitFor({ timeout: 15_000 });
      // A file with the prompt: its bytes go through the channel ahead of
      // it, and pi is told where the extension saved it.
      await pg.locator('input[type="file"]').setInputFiles({ name: `notes-${name}.txt`, mimeType: "text/plain", buffer: Buffer.from(`notes from ${name}\n`) });
      await pg.getByText(`notes-${name}.txt`).first().waitFor({ timeout: 10_000 });
      await box.fill(`hello from ${name}`);
      await pg.getByRole("button", { name: "Send", exact: true }).click();
      await pg.getByText(`hello from ${name}`).first().waitFor({ timeout: 15_000 });
      await pg.getByText("Hi there, from the fake model.").last().waitFor({ timeout: 30_000 }).catch(async (e) => {
        throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}`);
      });
      // pi has the file, as the extension saved it, with its bytes.
      const saved = await until("the file in pi's prompt", () => new RegExp(`\\[pirc attachment\\] (\\S*notes-${name}\\.txt)`).exec(pi.screen().replace(/\n/g, ""))?.[1], 15_000);
      assert.equal(readFileSync(saved, "utf8"), `notes from ${name}\n`);
    } finally {
      await browser.close();
    }
  });
}
