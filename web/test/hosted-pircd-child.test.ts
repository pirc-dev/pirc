// The hosted web client's page with a real pi under pircd, in Chromium:
// a session made beside the served one in the same process, with every
// extension bound onto it as pi-subagents does for each subagent
// (extension/test/child-session.ts), takes nothing from it: a background
// task stays listed through it, and its Stop still reaches the extension
// running it. PiRC is installed as a package, so that the child session
// finds and loads it. Needs tmux and pi on PATH, and Playwright's Chromium.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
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
let url = "";
let latest = v1;
let computer: Awaited<ReturnType<typeof phoneJoins>>;
let folder = "";
let pi: Awaited<ReturnType<typeof startPi>>;

before(async () => {
  if (skip) return;
  served = await serveHosted(relay.origin);
  url = served.url;
  pi = await startPi(h, undefined, "", "pi", [join(repo, "extension/test/background-task.ts"), join(repo, "extension/test/child-session.ts")], { pircd: true, asPackage: true });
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
  served?.close();
  await h.close();
});

test("a session pi-subagents would run beside the served one leaves its background tasks and their Stop alone", { skip, timeout: 120_000 }, async () => {
  const browser = await chromium.launch();
  try {
    const pg = await (await browser.newContext()).newPage();
    await pg.setViewportSize({ width: 400, height: 760 });
    await pg.goto(url);
    await pg.waitForFunction(() => (document.querySelector('[data-testid="join-text"]')?.textContent ?? "").length > 0, undefined, { timeout: 15_000 });
    const code = (await pg.getByTestId("join-text").textContent())!;
    assert.ok(await phoneJoins(code, { role: ROLE_CLIENT, list: (c) => (latest = version(nextCounter(), [phone, computer!, c], undefined, latest)) }));
    const row = pg.getByRole("button", { name: new RegExp(folder) }).first();
    await row.waitFor({ timeout: 30_000 });
    await row.click();
    const box = pg.getByRole("textbox", { name: "Message" });
    await box.waitFor({ timeout: 15_000 });
    const shows = async () => `\nthe page shows: ${await pg.locator("body").innerText()}\npi shows: ${pi.screen()}`;

    await box.fill(`call start_background {"seconds":300}`);
    await pg.getByRole("button", { name: "Send", exact: true }).click();
    const line = pg.getByRole("button", { name: /1 background task running/ });
    await line.waitFor({ timeout: 30_000 });
    await pg.getByRole("button", { name: "Stop turn" }).waitFor({ state: "detached", timeout: 30_000 });

    // The child session loads PiRC too, and ends.
    await box.fill("call child_session {}");
    await pg.getByRole("button", { name: "Send", exact: true }).click();
    await until("the child session ran", () => (/a child session ran and ended/.test(pi.screen()) ? true : undefined), 30_000).catch(async (e) => {
      throw new Error(`${(e as Error).message}${await shows()}`);
    });
    await pg.getByRole("button", { name: "Stop turn" }).waitFor({ state: "detached", timeout: 30_000 });
    // Past the 3 seconds in which a task not sent again is dropped.
    await sleep(5000);
    await line.waitFor({ timeout: 1000 }).catch(async (e) => {
      throw new Error(`the task is no longer listed: ${(e as Error).message}${await shows()}`);
    });
    await line.click();
    const stop = pg.getByRole("button", { name: /^Stop (?!turn$)/ });
    await stop.waitFor({ timeout: 10_000 });
    const pid = Number(/pid (\d+)/.exec(await pg.getByRole("dialog").innerText())?.[1]);
    assert.ok(pid > 0);
    await stop.click();
    await pg.getByRole("button", { name: /background task/ }).waitFor({ state: "detached", timeout: 20_000 });
    await until("its process ended", () => {
      try {
        process.kill(pid, 0);
        return undefined;
      } catch {
        return true;
      }
    }, 10_000);
  } finally {
    await browser.close();
  }
});
