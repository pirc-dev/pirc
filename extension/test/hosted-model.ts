// A computer in a hosted account whose sessions pircd serves on the
// session protocol v2, for the app's tests (app/test/hosted_model_test.dart):
// it joins as `/pirc join` does, starts a real pircd, and connects one
// stand-in agent over the local link at version 4, instance "pi-a", with a
// session "s-a" titled "first" whose log holds entries enough to page, each
// the one before's child: i1 to i200 the agent's "old 0" to "old 199", then
// 200 tool calls each with its result, then the agent's "latest". It prints the code's text on one
// line, then "joined", then "ready" once its session is in pircd, and
// "prompt <text>" for each prompt, which it answers with the user's entry
// and an agent's "echo <text>". From stdin it takes "say <text>", an agent
// message as the log's next entry, "move <id>", the leaf moved to an entry
// written before (a rewind), "ask <title>", a permission request, and
// "shell <title>", a background shell "sh1" running beside the session,
// which a stop (ChildCommand change 1) ends, printing "stop sh1", and
// "restart <ms>", pircd stopped and started again, the agent connecting
// to the new one <ms> later, as pis do after a pircd hands over; it
// prints "reconnected" once the new pircd has the session.
//
//   node --experimental-transform-types --no-warnings extension/test/hosted-model.ts <origin>
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { create } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ManifestSchema, type PircdFrame } from "@pirc/protocol/local";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { writeAccount } from "../src/account.ts";
import { pircdSettings } from "../src/config.ts";
import { ComputerJoin } from "../src/join.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
import { ModelAdapter } from "../src/model/adapter.ts";
import { ModelSession } from "../src/model/session.ts";
import { decodePircd, encodePi, readFrames, type PiFrameKind } from "../src/pircd/wire.ts";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const [origin] = process.argv.slice(2);
const out = (s: string) => process.stdout.write(`${s}\n`);
const e2e = await loadE2e();
const noise = await loadNoise();
const j = new ComputerJoin({ origin, e2e, noise, open: wsSocket, random: (n) => new Uint8Array(randomBytes(n)), log: () => {} });
out(j.text);
let joined;
try {
  joined = await j.start();
} catch (e) {
  out(`failed: ${(e as Error).message}`);
  process.exit(0);
}
const folder = mkdtempSync(join(tmpdir(), "pirc-pircd-"));
writeAccount(join(folder, "account"), joined.secrets, joined.info, joined.lists);
const config = join(folder, "host.json");
writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "model box", model: true, launcher: true }));
const paths = pircdPaths(config, pircdSettings(config));
out("joined");

const startPircd = (): ChildProcess => spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(SRC, "pircd-cli.ts")], {
  env: { PATH: process.env.PATH!, HOME: process.env.HOME!, PIRC_CONFIG: config },
  stdio: "ignore",
});
let pircd = startPircd();

async function connectWhenUp(): Promise<Socket> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const s = await new Promise<Socket | undefined>((resolve) => {
      const c = connect(readRecord(join(paths.stateDir, PID_FILE))?.socket || paths.socket);
      c.once("connect", () => resolve(c));
      c.once("error", () => resolve(undefined));
    });
    if (s) return s;
    if (Date.now() > deadline) throw new Error("pircd did not listen");
    await new Promise((r) => setTimeout(r, 50));
  }
}

let socket = await connectWhenUp();
let welcomed = () => out("ready");
const send = (k: PiFrameKind) => socket.write(encodePi(k));
const adapter = new ModelAdapter(
  { sendFrame: (f) => (send(f as PiFrameKind), true) },
  () => create(ManifestSchema, { agent: { id: "stand-in", name: "Stand-in", version: "1", adapterVersion: "1" }, minor: 6 }),
);
let n = 0;
const id = () => `i${++n}`;
const session: ModelSession = new ModelSession({
  sessionId: "s-a",
  emit: adapter.emitter("s-a"),
  handler: {
    async prompt(p, client, idempotencyKey) {
      out(`prompt ${p.text}`);
      const [u] = session.write([
        { id: id(), kind: { case: "user", value: { text: p.text, from: 2, client, idempotencyKey } } },
        { id: id(), kind: { case: "agent", value: { blocks: [{ kind: 1, text: `echo ${p.text}` }] } } },
      ]);
      session.flush();
      return u!.id;
    },
    async answer(a, r) {
      out(`answer ${r.title} ${a.optionId}`);
    },
    async setSetting() {},
    async action() {},
    async other(c) {
      if (c.body.case !== "child" || c.body.value.change !== 1) return;
      out(`stop ${c.body.value.childId}`);
      session.child({ id: c.body.value.childId, kind: 3, title: "npm test", state: { status: 1, stopReason: 2 } });
      session.flush();
    },
  },
});
session.info({ agent: { id: "stand-in", name: "Stand-in", version: "1", adapterVersion: "1" }, title: "first", folder: "/work", state: { status: 1 } });
session.write(Array.from({ length: 200 }, (_, i) => ({ id: id(), kind: { case: "agent" as const, value: { blocks: [{ kind: 1, text: `old ${i}` }] } } })));
for (let i = 0; i < 200; i++) {
  const call = id();
  session.write([
    { id: call, kind: { case: "call", value: { name: "Bash", input: `{"command":"echo ${i}"}` } } },
    { id: id(), kind: { case: "result", value: { callId: call, status: 3, output: `${i}` } } },
  ]);
}
session.write([{ id: id(), kind: { case: "agent", value: { blocks: [{ kind: 1, text: "latest" }] } } }]);
session.flush();
adapter.add(session);
const link = () => {
  readFrames(socket, decodePircd, (f: PircdFrame) => {
    if (f.kind.case === "ping") return send({ case: "pong", value: { id: f.kind.value.id } });
    if (f.kind.case === "welcome") {
      adapter.onConnected();
      return welcomed();
    }
    adapter.onFrame(f);
  }, () => {});
  send({ case: "hello", value: { minVersion: 1, maxVersion: 4, instanceId: "pi-a", extensionVersion: "test", pid: process.pid } });
};
link();

// pircd stopped and started again; the agent back <ms> after it.
async function restart(ms: number): Promise<void> {
  const was = pircd;
  const gone = new Promise((r) => was.once("exit", r));
  socket.destroy();
  was.kill("SIGTERM");
  await gone;
  pircd = startPircd();
  await new Promise((r) => setTimeout(r, ms));
  socket = await connectWhenUp();
  welcomed = () => out("reconnected");
  link();
}

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const [cmd, ...rest] = line.split(" ");
    if (cmd === "say") session.write([{ id: id(), kind: { case: "agent", value: { blocks: [{ kind: 1, text: rest.join(" ") }] } } }]);
    if (cmd === "move") session.move(rest[0]!);
    if (cmd === "shell") session.child({ id: "sh1", kind: 3, title: rest.join(" "), state: { status: 2 }, canStop: true });
    if (cmd === "restart") return void restart(Number(rest[0]) || 0).catch((e) => out(`failed: ${(e as Error).message}`));
    if (cmd === "ask") session.request({ id: id(), title: rest.join(" "), blocking: true, kind: { case: "permission", value: { subject: 1, target: "make", options: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] } } });
    session.flush();
  })
  .on("close", () => {
    pircd.kill("SIGTERM");
    process.exit(0);
  });
