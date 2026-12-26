// The hosted web client's page with a real pi under pircd, in Chromium: an
// agent launched from the page that stops at a question in its terminal
// before it connects (extension/test/startup-question.ts) shows as a card
// with its terminal's screen, as plain text; the card's keys answer it,
// and the new session then takes the card's place. One that exits at the
// question shows as ended, with its last screen, until dismissed. Needs
// tmux and pi on PATH, and Playwright's Chromium.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { ROLE_CLIENT, ROLE_COMPUTER } from "@pirc/e2e";
import { chromium } from "playwright";

import { phone, v1, version } from "../../extension/test/account-fixture.ts";
import { nextCounter, phoneJoins, relay, until } from "../../extension/test/join-phone.ts";
import { Harness, repo, sleep, startPi } from "../../test/harness.ts";
import { serveHosted, type Served } from "./hosted-serve.ts";

const tools = (() => {
  try {
    execFileSync("pi", ["--version"], { stdio: "ignore" });
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = !tools ? "needs pi and tmux" : !existsSync(chromium.executablePath()) ? "Playwright's chromium not installed" : false;

const h = new Harness();
let served: Served | undefined;
let latest = v1;
let computer: Awaited<ReturnType<typeof phoneJoins>>;
let pi: Awaited<ReturnType<typeof startPi>>;
const tmuxDir = join(h.dir, "tmux");

before(async () => {
  if (skip) return;
  served = await serveHosted(relay.origin);
  // PiRC as a package, in every pi of the agent folder; the agents it
  // launches ask the question first, in a tmux window beside this pi.
  const config = join(h.dir, "pi-host", "host.json");
  mkdirSync(join(h.dir, "pi-host"));
  writeFileSync(config, JSON.stringify({ label: "e2e-pi", keyFile: join(h.dir, "pi-host.key"), pircd: true, launch: "tmux", agents: { pi: { args: ["-e", join(repo, "extension/test/startup-question.ts")] } } }));
  // A launch with no pi's group to open beside opens in the tmux session
  // "pirc" of the default server: the test's own, in its folder.
  mkdirSync(tmuxDir);
  pi = await startPi(h, undefined, "", "pi", [], { config, asPackage: true, env: { TMUX_TMPDIR: tmuxDir } });
  await until("pi", () => (pi.screen().trim().length > 0 ? true : undefined), 20_000);
  await sleep(1000);
  pi.keys(`/pirc join ${relay.origin}`, "Enter");
  const text = await until("the code's text", () => /PIRC1[0-9A-Z]{60}/.exec(pi.screen())?.[0], 20_000);
  computer = await phoneJoins(text, { role: ROLE_COMPUTER, list: (c) => (latest = version(nextCounter(), [phone, c])) });
  assert.ok(computer);
  await until("joined", () => (/joined the account/.test(pi.screen()) ? true : undefined), 60_000);
});
after(async () => {
  served?.close();
  // The test's own default tmux server, by its socket, if a launch made it.
  const socket = join(tmuxDir, `tmux-${userInfo().uid}`, "default");
  if (existsSync(socket)) {
    try {
      execFileSync("tmux", ["-S", socket, "kill-server"], { stdio: "pipe" });
    } catch (e) {
      console.error(`the test's tmux server at ${socket}: ${(e as Error).message}`);
    }
  }
  await h.close();
});

test("an agent waiting at a question at startup shows its terminal; its keys answer it, and its session takes the card's place", { skip, timeout: 180_000 }, async () => {
  const browser = await chromium.launch();
  try {
    const pg = await (await browser.newContext()).newPage();
    await pg.setViewportSize({ width: 430, height: 900 });
    await pg.goto(served!.url);
    await pg.waitForFunction(() => (document.querySelector('[data-testid="join-text"]')?.textContent ?? "").length > 0, undefined, { timeout: 15_000 });
    const code = (await pg.getByTestId("join-text").textContent())!;
    assert.ok(await phoneJoins(code, { role: ROLE_CLIENT, list: (c) => (latest = version(nextCounter(), [phone, computer!, c], undefined, latest)) }));
    const shows = async () => `\nthe page shows: ${await pg.locator("body").innerText()}`;
    // The session, opened, so the page has its computer.
    const row = pg.getByRole("button", { name: /pi-work/ }).first();
    await row.waitFor({ timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${(e as Error).message}${await shows()}`);
    });
    await row.click();
    await pg.getByRole("textbox", { name: "Message" }).waitFor({ timeout: 15_000 });
    const launch = async () => {
      await pg.getByRole("button", { name: "Sessions" }).click();
      await pg.getByRole("button", { name: "New agent" }).last().click();
      await pg.getByRole("button", { name: "Start pi" }).click();
    };

    // Answered from the card: Down, Up, then Enter takes "Yes".
    await launch();
    // The sheet's own card, for the launch it made (the list shows one too).
    const card = pg.getByRole("dialog").getByRole("region", { name: "pi is waiting at startup" });
    await card.waitFor({ timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${(e as Error).message}${await shows()}`);
    });
    const screen = card.getByLabel("pi's terminal");
    await screen.getByText("Do you trust this folder?").waitFor();
    assert.equal(await screen.evaluate((e) => e.tagName), "PRE", "a plain block");
    assert.match((await screen.innerText()) ?? "", /❯ 1\. Yes, go on/);
    if (process.env.PIRC_SHOTS) await pg.screenshot({ path: join(process.env.PIRC_SHOTS, "pending-launch.png") });
    await card.getByRole("button", { name: "Down" }).click();
    await screen.getByText("❯ 2. No, exit").waitFor({ timeout: 15_000 });
    await card.getByRole("button", { name: "Up" }).click();
    await screen.getByText("❯ 1. Yes, go on").waitFor({ timeout: 15_000 });
    await card.getByRole("button", { name: "Enter" }).click();
    // The new session opens in the card's place.
    await pg.getByRole("textbox", { name: "Message" }).waitFor({ timeout: 30_000 });
    await pg.getByRole("region", { name: /waiting at startup/ }).first().waitFor({ state: "detached", timeout: 15_000 }).catch(async (e) => {
      throw new Error(`${(e as Error).message}${await shows()}`);
    });

    // Refused at the question with a typed "2" and its Enter: the agent
    // exits, shown ended with its last screen until dismissed.
    await launch();
    const next = pg.getByRole("dialog").getByRole("region", { name: "pi is waiting at startup" });
    await next.waitFor({ timeout: 30_000 });
    await next.getByRole("textbox", { name: "Text to type, then Enter" }).fill("2");
    await next.getByRole("button", { name: "Send" }).click();
    const ended = pg.getByRole("dialog").getByRole("region", { name: "pi ended at startup" });
    await ended.waitFor({ timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${(e as Error).message}${await shows()}`);
    });
    await ended.getByRole("button", { name: "Dismiss" }).click();
    await pg.getByRole("region", { name: "pi ended at startup" }).first().waitFor({ state: "detached", timeout: 15_000 });
  } finally {
    await browser.close();
  }
});
