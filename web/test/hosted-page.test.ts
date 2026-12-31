// The hosted web client's page (web/page/src/hosted) in Chromium, Firefox
// and WebKit, against the Go relay and the test phone
// (extension/test/join-phone.ts): it joins by its code, keeps its keys and
// account across a reload, learns from the relay that the phone removed
// it, joins again, leaves, and says plainly when the browser lacks the
// keys it needs; and the build serves as it should. Skipped where Playwright's browsers are not installed
// (`pnpm exec playwright install chromium firefox webkit`).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { ROLE_CLIENT } from "@pirc/e2e";
import { FrameSchema } from "@pirc/protocol/v1alpha2";
import { chromium, firefox, webkit, type Browser, type BrowserType, type Page } from "playwright";

import { phone, v1, version } from "../../extension/test/account-fixture.ts";
import { nextCounter, nextRequest, p, phoneJoins, relay } from "../../extension/test/join-phone.ts";
import { forThisPlatform } from "./engines.ts";
import { serveHosted, type Served } from "./hosted-serve.ts";

const engines: [string, BrowserType][] = forThisPlatform([
  ["chromium", chromium],
  ["firefox", firefox],
  ["webkit", webkit],
]);
const missing = engines.filter(([, e]) => !existsSync(e.executablePath())).map(([n]) => n);
const skip = missing.length ? `Playwright's ${missing.join(", ")} not installed` : false;

let served: Served | undefined;
let url = "";

before(async () => {
  if (skip) return;
  served = await serveHosted(relay.origin);
  url = served.url;
});
after(() => {
  served?.close();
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
  await pg.getByText("Add your first computer").waitFor({ timeout: 15_000 }).catch(async (e) => {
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

test("the build: the page at the root with its policy also as a header, which refuses framing by other sites; the licences beside it; no service worker", { skip }, async () => {
  const r = await fetch(url);
  const csp = r.headers.get("content-security-policy") ?? "";
  assert.match(csp, /frame-ancestors 'self'/);
  assert.match(csp, /script-src 'self' 'wasm-unsafe-eval';/);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  const html = await r.text();
  assert.ok(html.includes(`content="${csp.replace("; frame-ancestors 'self'", "")}"`), "the meta tag's policy is the header's");
  assert.match(await (await fetch(new URL("third-party-licenses.txt", url))).text(), /react/);
  // Gone from the build, so the address is the page's.
  assert.equal(await (await fetch(new URL("sw.js", url))).text(), html);
  const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
  assert.ok(asset, html);
  assert.match((await fetch(new URL(asset, url))).headers.get("cache-control") ?? "", /immutable/);
});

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
      // The relay was told: the phone hears that it left, and removes it.
      p.conn.send(create(FrameSchema, { body: { case: "watchDevices", value: {} } }));
      const leftKey = Buffer.from(again.signingKey);
      await p.next("Devices with the browser left", (f) => (f.body.case === "devices" && f.body.value.devices.some((d) => d.left && leftKey.equals(d.publicKey)) ? f : undefined));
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
