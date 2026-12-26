// The hosted web client's page with a real pi under pircd, in Chromium: a
// task another extension runs beside the session, by the background:*
// contract on pi's bus (extension/test/background-task.ts), shows above
// the box as a background task, its Stop ends it, and it goes. The
// extension to load is PIRC_TASKS_EXTENSION's, when set: another that
// follows the contract, its tool called with PIRC_TASKS_CALL's arguments
// ({pid} the process to watch) and its task named by PIRC_TASKS_TITLE;
// PIRC_TASKS_KEPT says its tasks outlive a /reload.
// Needs tmux and pi on PATH, and Playwright's Chromium.
import assert from "node:assert/strict";
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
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

const extension = process.env.PIRC_TASKS_EXTENSION ?? join(repo, "extension/test/background-task.ts");
const call = process.env.PIRC_TASKS_CALL ?? `start_background {"seconds":300}`;
const title = new RegExp(process.env.PIRC_TASKS_TITLE ?? "^Sleep for 300 seconds$");

const h = new Harness();
let served: Served | undefined;
let url = "";
let latest = v1;
let computer: Awaited<ReturnType<typeof phoneJoins>>;
let folder = "";
let pi: Awaited<ReturnType<typeof startPi>>;
let watched: ChildProcess | undefined;

before(async () => {
  if (skip) return;
  served = await serveHosted(relay.origin);
  url = served.url;
  pi = await startPi(h, undefined, "", "pi", [extension], { pircd: true });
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
  watched?.kill("SIGKILL");
  served?.close();
  await h.close();
});

test("a task another extension runs beside the session shows as a background task, and its Stop ends it", { skip, timeout: 120_000 }, async () => {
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

    // A process for a watcher to watch, if the call names one.
    watched = spawn("sleep", ["300"], { stdio: "ignore" });
    await box.fill(`call ${call.replace("{pid}", String(watched.pid))}`);
    await pg.getByRole("button", { name: "Send", exact: true }).click();
    const line = pg.getByRole("button", { name: /1 background task running/ });
    await line.waitFor({ timeout: 30_000 }).catch(async (e) => {
      throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}\npi shows: ${pi.screen()}`);
    });
    if (process.env.PIRC_SHOTS) await pg.screenshot({ path: join(process.env.PIRC_SHOTS, "task-line.png") });
    await line.click();
    const stop = pg.getByRole("button", { name: /^Stop (?!turn$)/ });
    await stop.waitFor({ timeout: 10_000 });
    assert.match((await stop.getAttribute("aria-label"))!.replace(/^Stop /, ""), title);
    if (process.env.PIRC_SHOTS) await pg.screenshot({ path: join(process.env.PIRC_SHOTS, "task-sheet.png") });
    // What the task runs, by the pid it shows (the test extension's), or
    // the process given to watch.
    const shown = /pid (\d+)/.exec(await pg.getByRole("dialog").innerText());
    const pid = process.env.PIRC_TASKS_CALL ? watched.pid! : Number(shown?.[1]);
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
    if (process.env.PIRC_SHOTS) await pg.screenshot({ path: join(process.env.PIRC_SHOTS, "task-stopped.png") });

    // Across a /reload: a task its owner sends again stays (PIRC_TASKS_KEPT,
    // for one that hands its tasks over, as a watcher may); the test
    // extension's ends with its session, and goes once the reloaded
    // session has asked and it was not sent.
    watched = spawn("sleep", ["300"], { stdio: "ignore" });
    await box.fill(`call ${call.replace("{pid}", String(watched.pid))}`);
    await pg.getByRole("button", { name: "Send", exact: true }).click();
    const again = pg.getByRole("button", { name: /1 background task running/ });
    await again.waitFor({ timeout: 30_000 });
    // pi refuses a /reload while a turn runs.
    await pg.getByRole("button", { name: "Stop turn" }).waitFor({ state: "detached", timeout: 30_000 });
    pi.keys("/reload", "Enter");
    await sleep(8000);
    if (process.env.PIRC_TASKS_KEPT) {
      await again.waitFor({ timeout: 5000 });
      await again.click();
      await pg.getByRole("button", { name: /^Stop (?!turn$)/ }).click();
    }
    await pg.getByRole("button", { name: /background task/ }).waitFor({ state: "detached", timeout: 20_000 });
  } finally {
    await browser.close();
  }
});
