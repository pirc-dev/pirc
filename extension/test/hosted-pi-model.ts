// A real pi in tmux, with the extension from the tree and the fake model
// (fake-model.ts), whose sessions pircd serves on the session protocol v2,
// in a hosted account it joins as `/pirc join` does, for the app's test of
// its v2 screens (app/test/hosted_model_app_test.dart). It prints the code's
// text on one line, then "joined", then "ready" once pi runs. A line
// "keys <text>" on stdin types the text into pi's terminal, then Enter.
// stdin closing ends pi, pircd and its tmux server. pi has show-things.ts,
// whose /notify-turn starts a turn as an extension's message does.
//
//   node --experimental-transform-types --no-warnings extension/test/hosted-pi-model.ts <origin>
//
// Needs tmux and pi on PATH.
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { Harness, startPi } from "../../test/harness.ts";
import { writeAccount } from "../src/account.ts";
import { ComputerJoin } from "../src/join.ts";

const [origin] = process.argv.slice(2);
const out = (s: string) => process.stdout.write(`${s}\n`);
const h = new Harness();
const end = () => void h.close().then(() => process.exit(0));
process.once("SIGTERM", end);
process.once("SIGINT", end);
const lines = createInterface({ input: process.stdin });
lines.on("close", end);
let typeInto: ((text: string) => void) | undefined;
lines.on("line", (l) => {
  if (l.startsWith("keys ")) typeInto?.(l.slice(5));
});

const e2e = await loadE2e();
const noise = await loadNoise();
const j = new ComputerJoin({ origin: origin!, e2e, noise, open: wsSocket, random: (n) => new Uint8Array(randomBytes(n)), log: () => {} });
out(j.text);
let joined;
try {
  joined = await j.start();
} catch (e) {
  out(`failed: ${(e as Error).message}`);
  process.exit(0);
}
const folder = mkdtempSync(join(tmpdir(), "pirc-pi-model-"));
writeAccount(join(folder, "account"), joined.secrets, joined.info, joined.lists);
const config = join(folder, "host.json");
writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "pi box", model: true }));
out("joined");
const pi = await startPi(h, undefined, "", "pi", [join(import.meta.dirname, "show-things.ts")], { config });
typeInto = (text) => pi.keys(text, "Enter");
out("ready");
