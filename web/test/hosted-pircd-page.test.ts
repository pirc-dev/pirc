// The hosted web client's page with a real pi under pircd, in Chromium: a
// file past what a message carries goes ahead as Upload parts, read a
// part at a time (web/core/upload.ts), its progress in the bubble and on
// the session's row, and the prompt names it; pi has it whole. A reply's
// link to a file on the computer opens it from there (FileView.tsx). Needs tmux
// and pi on PATH, and Playwright's Chromium.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { after, before, test } from "node:test";

import { ROLE_CLIENT, ROLE_COMPUTER } from "@pirc/e2e";
import { chromium, type BrowserType } from "playwright";

import { phone, v1, version } from "../../extension/test/account-fixture.ts";
import { nextCounter, phoneJoins, relay, until } from "../../extension/test/join-phone.ts";
import { Harness, sleep, startPi } from "../../test/harness.ts";
import { serveHosted, type Served } from "./hosted-serve.ts";

const engines: [string, BrowserType][] = [["chromium", chromium]];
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

  // pi joins by its code; the phone adds it.
  pi = await startPi(h, undefined, "", "pi", [], { pircd: true });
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

for (const [name, engine] of engines) {
  test(`${name}: a file past what a message carries goes ahead as parts, saying how far, and pi has it whole`, { skip, timeout: 120_000 }, async () => {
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
      // A file with the prompt: sent ahead as parts, and pi is told where
      // it was saved.
      // Past FILES_BYTES_MAX, which a message carries with it.
      const big = Buffer.alloc(30 * 1024 * 1024 + 3, 7);
      big.write(`notes from ${name}\n`);
      await pg.locator('input[type="file"]').setInputFiles({ name: `notes-${name}.txt`, mimeType: "text/plain", buffer: big });
      await pg.getByText(`notes-${name}.txt`).first().waitFor({ timeout: 10_000 });
      await box.fill(`hello from ${name}`);
      await pg.getByRole("button", { name: "Send", exact: true }).click();
      // On its way: the bubble and the row say how far.
      await pg.getByText("Keep this tab open").first().waitFor({ timeout: 10_000 });
      await pg.getByText(/Sending notes-.*\.txt/).first().waitFor({ timeout: 10_000 });
      await pg.getByText(`hello from ${name}`).first().waitFor({ timeout: 15_000 });
      await pg.getByText("Hi there, from the fake model.").last().waitFor({ timeout: 30_000 }).catch(async (e) => {
        throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}`);
      });
      // pi has the file, as the extension saved it, with its bytes.
      const saved = await until("the file in pi's prompt", () => new RegExp(`\\[pirc attachment\\] (\\S*notes-${name}\\.txt)`).exec(pi.screen().replace(/\n/g, ""))?.[1], 15_000);
      const got = readFileSync(saved);
      assert.equal(got.length, big.length);
      assert.ok(got.equals(big));

      // A reply's link to a file on the computer, by its absolute path as
      // agents write it: opened from there, its Markdown drawn; a link in
      // it to a file beside it opens that one; one that is not there says so.
      const notes = join(pi.work, "MERGE-INSTRUCTIONS-README-AND-DELETE.md");
      writeFileSync(notes, `# Merge notes for ${name}\n\nMerge \`work\` into \`main\`, then see [the plan](plan.ts) and [the old one](gone.md).\n`);
      writeFileSync(join(pi.work, "plan.ts"), "export const step = 1;\n");
      await box.fill(`link to ${notes}`);
      await pg.getByRole("button", { name: "Send", exact: true }).click();
      await pg.getByRole("button", { name: "the merge notes" }).last().click({ timeout: 30_000 });
      const sheet = pg.getByRole("dialog", { name: "MERGE-INSTRUCTIONS-README-AND-DELETE.md" });
      await sheet.getByRole("heading", { name: `Merge notes for ${name}` }).waitFor({ timeout: 15_000 }).catch(async (e) => {
        throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}`);
      });
      if (process.env.PIRC_SHOTS) await pg.screenshot({ path: join(process.env.PIRC_SHOTS, `file-link-${name}.png`) });
      await sheet.getByRole("button", { name: "the plan" }).click();
      const plan = pg.getByRole("dialog", { name: "plan.ts" });
      await plan.getByText("export const step = 1;").waitFor({ timeout: 15_000 });
      if (process.env.PIRC_SHOTS) await pg.screenshot({ path: join(process.env.PIRC_SHOTS, `file-link-code-${name}.png`) });
      await plan.getByRole("button", { name: "Close" }).click();
      await pg.getByRole("button", { name: "the merge notes" }).last().click();
      await pg.getByRole("dialog").getByRole("button", { name: "the old one" }).click();
      await pg.getByRole("dialog").getByText(`No such file: ${join(pi.work, "gone.md")}`).waitFor({ timeout: 15_000 });
      await pg.getByRole("dialog").getByRole("button", { name: "Close" }).click();

      // Reloaded on the chat's own address, the page comes back to it.
      assert.match(new URL(pg.url()).pathname, /^\/s\//);
      await pg.reload();
      await pg.getByText("Hi there, from the fake model.").last().waitFor({ timeout: 30_000 }).catch(async (e) => {
        throw new Error(`${(e as Error).message}\nthe page shows: ${await pg.locator("body").innerText()}`);
      });
    } finally {
      await browser.close();
    }
  });
}
