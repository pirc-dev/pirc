// The page's own behaviour in Chromium, on the design gallery's fixtures
// (page/src/gallery.tsx) served by Vite: what lives in the page's React
// files, which the other tests cannot load. Each test here covers a fault
// that came back or broke after it worked. Needs Playwright's Chromium.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";

const skip = !existsSync(chromium.executablePath()) ? "Playwright's chromium not installed" : false;

let server: ViteDevServer | undefined;
let browser: Browser | undefined;
let base = "";

before(async () => {
  if (skip) return;
  server = await createServer({
    configFile: join(import.meta.dirname, "..", "page", "vite.config.ts"),
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, strictPort: false },
  });
  await server.listen();
  base = `http://127.0.0.1:${(server.httpServer!.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});

after(async () => {
  await browser?.close();
  await server?.close();
});

// A phone-sized page of the gallery, loaded.
async function phone(query: string): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 400, height: 860 } });
  await page.goto(`${base}/gallery.html${query}`);
  await page.getByRole("button", { name: "Search sessions" }).or(page.getByRole("button", { name: "Back" })).first().waitFor();
  return page;
}

const layer = (page: Page) => page.evaluate(() => (history.state as { layer?: number } | null)?.layer ?? 0);

test("a subagent tapped in Background tasks opens its chat, the sheet's step back landing first", { skip, timeout: 60_000 }, async () => {
  const page = await phone("?screen=working");
  await page.getByRole("button", { name: /background tasks running/ }).click();
  const sheet = page.getByRole("dialog");
  await sheet.waitFor();
  await sheet.getByRole("button", { name: /Explore how the relay closes idle sockets/ }).click();
  await page.waitForFunction(() => new URLSearchParams(location.search).has("child"));
  // Long enough for a step back that lands late to have undone it.
  await page.waitForTimeout(500);
  assert.equal(await sheet.count(), 0);
  assert.ok(new URL(page.url()).searchParams.has("child"), "the subagent's step is still there");
  await page.getByText("Explore how the relay closes idle sockets").first().waitFor();
  await page.close();
});

test("a host's line folds when tapped, and its menu opens the host's own page", { skip, timeout: 60_000 }, async () => {
  const page = await phone("");
  const line = page.getByRole("button", { name: /^studio,/ });
  assert.equal(await line.getAttribute("aria-expanded"), "true");
  await line.click();
  assert.equal(await line.getAttribute("aria-expanded"), "false");
  await line.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Show only studio" }).or(page.getByRole("button", { name: "Show only studio" })).first().click();
  // Its page: studio's sessions alone, no other computer's line.
  await page.getByRole("button", { name: /^laptop,/ }).waitFor({ state: "detached" });
  assert.equal(await page.getByRole("button", { name: /^build-box,/ }).count(), 0);
  await page.close();
});

test("a search left open under a page pushed over it still closes on Escape", { skip, timeout: 60_000 }, async () => {
  const page = await phone("");
  await page.getByRole("button", { name: "Search sessions" }).click();
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.waitFor();
  assert.equal(await layer(page), 1);
  // A chat opened beside it, as the app's address does (App.tsx's go).
  await page.evaluate(() => history.pushState(null, "", "/gallery.html?beside"));
  await search.press("Escape");
  await search.waitFor({ state: "detached", timeout: 3000 });
  await page.close();
});

test("a layer's step that no layer owns, reached by Forward, is cleared and leaves the keys to the page", { skip, timeout: 60_000 }, async () => {
  const page = await phone("");
  await page.getByRole("button", { name: "Search sessions" }).click();
  const search = page.getByRole("searchbox", { name: "Search sessions" });
  await search.waitFor();
  await page.goBack();
  await search.waitFor({ state: "detached" });
  await page.goForward();
  await page.waitForTimeout(300);
  assert.equal(await layer(page), 0, "the search's old step no longer says a layer is open");
  assert.equal(await search.count(), 0);
  await page.close();
});

test("a session with no messages says where its agent runs, resumes the latest conversation in its folder in a tap, and opens the rest", { skip, timeout: 60_000 }, async () => {
  const page = await browser!.newPage({ viewport: { width: 400, height: 860 } });
  await page.goto(`${base}/gallery.html?screen=blank`);
  const fresh = page.getByRole("region", { name: "A new session" });
  await fresh.getByRole("heading", { name: "pi on studio" }).waitFor();
  await fresh.getByText("~/src/relay").waitFor();
  await fresh.getByText("Type / for pi’s commands").waitFor();
  await fresh.getByRole("button", { name: /^Resume an earlier conversation pi has 3 in this folder/ }).click();
  await page.getByRole("dialog").getByText("Why does the socket drop after sleep?").waitFor();
  await page.keyboard.press("Escape");
  await fresh.getByRole("button", { name: /^Why does the socket drop after sleep\? Latest in this folder/ }).click();
  await page.locator("#main").getByText("Resumed Why does the socket drop after sleep?").waitFor();
  await page.close();
});

test("a session with messages has no new session's lines", { skip, timeout: 60_000 }, async () => {
  const page = await phone("?screen=chat");
  await page.getByText("Message").first().waitFor();
  assert.equal(await page.getByRole("region", { name: "A new session" }).count(), 0);
  await page.close();
});

test("a session model's model setting opens the searched model picker, not a menu of every value", { skip, timeout: 60_000 }, async () => {
  const page = await phone("?screen=working&pi=settings");
  await page.getByRole("button", { name: /^Model: DeepSeek 4\.1 Flash 1214, deepinfra/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "All models" }).click();
  const search = page.getByPlaceholder("Search 7 models");
  await search.waitFor();
  await search.fill("kimi");
  await page.getByText("Kimi K3").first().waitFor();
  await page.close();
});

test("the model picker's providers show one provider's models, count a search's matches with each, and a row shows the ID after what all its provider's IDs start with", { skip, timeout: 60_000 }, async () => {
  const page = await phone("?screen=working&pi=settings");
  await page.getByRole("button", { name: /^Model: DeepSeek 4\.1 Flash 1214, deepinfra/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "All models" }).click();
  const providers = page.getByRole("group", { name: "Providers" });
  const chip = (name: RegExp) => providers.getByRole("button", { name });
  const rows = page.locator("#model-results [role=option]");
  await rows.first().waitFor();
  assert.equal(await rows.count(), 7);
  assert.match(await rows.nth(2).innerText(), /fireworks · …\/models\/kimi-k3$/m, "the ID after accounts/fireworks/");
  // What the agent's model list says of a model, where it lists it.
  await page.getByText("deepseek-ai/DeepSeek-V4.1-Flash-1214 · reasoning · images").waitFor();
  assert.match(await rows.first().innerText(), /160k/);
  assert.doesNotMatch(await rows.nth(2).innerText(), /reasoning|images/);
  await chip(/^fireworks, 3$/).click();
  assert.equal(await rows.count(), 3);
  assert.equal(await chip(/^fireworks/).getAttribute("aria-pressed"), "true");
  await page.getByPlaceholder("Search 3 fireworks models").waitFor();
  assert.doesNotMatch(await rows.first().innerText(), /fireworks ·/, "a row under one provider does not name it again");
  await page.getByRole("combobox").fill("kimi");
  await chip(/^All, 2$/).waitFor();
  await chip(/^deepinfra, 0$/).waitFor();
  assert.equal(await rows.count(), 2);
  // The same provider again shows every provider's matches.
  await chip(/^fireworks, 2$/).click();
  await page.getByRole("combobox").fill("deepseek");
  assert.equal(await rows.count(), 3, "every provider's DeepSeek");
  await page.close();
});

test("the model picker's list stays where it was scrolled when the page draws it again, as a session's updates do", { skip, timeout: 60_000 }, async () => {
  const page = await browser!.newPage({ viewport: { width: 1200, height: 500 } });
  await page.goto(`${base}/gallery.html?screen=chat&pi=settings`);
  await page.getByRole("button", { name: /^Model: DeepSeek 4\.1 Flash 1214, deepinfra/ }).click();
  const list = page.locator("#model-results");
  await list.getByRole("option").first().waitFor();
  const bottom = () => list.evaluate((e) => e.scrollHeight - e.clientHeight - e.scrollTop);
  await list.evaluate((e) => (e.scrollTop = e.scrollHeight));
  assert.ok((await list.evaluate((e) => e.scrollTop)) > 0, "the list scrolls");
  // A taller window draws the composer, and the picker in it, again.
  await page.setViewportSize({ width: 1200, height: 520 });
  await page.waitForTimeout(300);
  assert.ok((await bottom()) <= 1, `still at the end, ${await bottom()}px off`);
  // The arrows still bring the row they reach into view.
  await page.getByRole("combobox").press("ArrowUp");
  await page.waitForTimeout(100);
  const seen = await list.evaluate((e) => {
    const row = e.querySelector("[aria-selected=true]")!.getBoundingClientRect();
    const box = e.getBoundingClientRect();
    return row.top >= box.top - 1 && row.bottom <= box.bottom + 1;
  });
  assert.ok(seen, "the highlighted row is in view");
  await page.close();
});

test("Start closes the new agent sheet at once and opens the agent's own screen, starting, and its row in the list", { skip, timeout: 60_000 }, async () => {
  const page = await phone("?host=studio");
  await page.getByRole("button", { name: "New agent" }).last().click();
  const sheet = page.getByRole("dialog");
  await sheet.getByRole("button", { name: /^Start / }).click();
  await sheet.waitFor({ state: "detached", timeout: 5_000 });
  await page.getByRole("heading", { name: /^Starting / }).waitFor();
  await page.getByText(/Waiting for .* to connect · \d+s/).waitFor();
  await page.getByRole("button", { name: "Sessions" }).click();
  const rows = page.getByRole("list", { name: "Starting on studio" });
  await rows.getByText(/^Starting .*…$/).waitFor();
  await page.close();
});

// A start's own screen, opened by its link, on a phone.
async function start(query: string): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 400, height: 860 } });
  await page.goto(`${base}/gallery.html${query}`);
  await page.getByRole("button", { name: "Sessions" }).first().waitFor();
  return page;
}

test("an agent asking at startup shows its menu's choices as buttons, and a choice sends the keys that pick it", { skip, timeout: 60_000 }, async () => {
  const page = await start("?screen=start-asks");
  const card = page.getByRole("region", { name: "Codex asks before it starts" });
  await card.getByRole("heading", { name: "Hooks need review" }).waitFor();
  await page.locator("header").getByText("Codex · Asking you").waitFor();
  await card.getByRole("button", { name: /Continue without trusting/ }).click();
  await page.waitForFunction(() => (window as unknown as { asked: unknown[] }).asked.length >= 3);
  const asked = await page.evaluate(() => (window as unknown as { asked: { answerLaunch?: { launchId: string; key: number } }[] }).asked);
  assert.deepEqual(asked.map((x) => x.answerLaunch), [{ launchId: "L4", key: 4 }, { launchId: "L4", key: 4 }, { launchId: "L4", key: 1 }], "Down, Down, Enter");
  // Its terminal, raw, on asking.
  await card.getByRole("button", { name: "Show its terminal" }).click();
  await page.getByLabel("Codex's terminal").getByText("Trust all and continue").waitFor();
  await page.close();
});

test("a screen with no menu is a terminal to answer by hand; one that closed first offers Try again and leaves the list on Remove", { skip, timeout: 60_000 }, async () => {
  const page = await start("?screen=start-other");
  const card = page.getByRole("region", { name: "Codex has not connected yet" });
  await card.getByLabel("Codex's terminal").getByText("Press Enter when done").waitFor();
  await card.getByRole("textbox", { name: "Text to type, then Enter" }).waitFor();
  await page.close();
  const ended = await start("?screen=start-ended");
  await ended.getByRole("heading", { name: "Codex closed before it connected" }).waitFor();
  await ended.getByRole("button", { name: "Try again" }).waitFor();
  await ended.getByRole("button", { name: "Remove from the list" }).click();
  await ended.waitForFunction(() => (window as unknown as { asked: { forgetLaunch?: { launchId: string } }[] }).asked.some((x) => x.forgetLaunch?.launchId === "L6"));
  assert.equal(await ended.getByRole("list", { name: "Starting on studio" }).getByText("closed before it connected").count(), 0);
  await ended.close();
});
