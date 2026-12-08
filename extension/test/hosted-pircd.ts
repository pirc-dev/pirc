// A computer in a hosted account whose pis pircd carries, for the app's
// tests (app/test/hosted_pircd_test.dart): it joins as `/pirc join` does,
// starts a real pircd, and connects two stand-in pis over the local link,
// "pi-a" and "pi-b", each with one session, "s-a" and "s-b". It prints the
// code's text on one line, then "joined", "carried <pircd's instance>" once
// pircd is the computer's host endpoint, and "request <instance> <session>
// <case>" for each request a pi gets, which it answers with an error naming
// it ("echo <case>"), but for a history, answered with the session's seq.
// From stdin it takes "broadcast <instance> <session> <text>", an
// assistant delta as the session's next event. Its launcher is on, with a
// command that starts nothing (/usr/bin/true) as the way to launch.
//
//   node --experimental-transform-types --no-warnings extension/test/hosted-pircd.ts <origin>
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { SessionAnnouncementSchema, SessionMessageSchema } from "@pirc/protocol";
import { RelayMode, type PircdFrame } from "@pirc/protocol/local";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { writeAccount } from "../src/account.ts";
import { pircdSettings } from "../src/config.ts";
import { ComputerJoin } from "../src/join.ts";
import { PID_FILE, pircdPaths, readRecord } from "../src/pircd/files.ts";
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
writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "build box", launcher: true, launch: ["/usr/bin/true"] }));
const paths = pircdPaths(config, pircdSettings(config));
out("joined");

const pircd: ChildProcess = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", join(SRC, "pircd-cli.ts")], {
  env: { PATH: process.env.PATH!, HOME: process.env.HOME!, PIRC_CONFIG: config },
  stdio: "ignore",
});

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

let pircdInstance = "";
type Pi = { send(k: PiFrameKind): void; seq: Map<string, bigint> };
const pis = new Map<string, Pi>();

async function fakePi(instanceId: string, sessionId: string, name: string): Promise<void> {
  const socket = await connectWhenUp();
  const pi: Pi = { send: (k) => socket.write(encodePi(k)), seq: new Map([[sessionId, 0n]]) };
  pis.set(instanceId, pi);
  readFrames(socket, decodePircd, (f: PircdFrame) => {
    switch (f.kind.case) {
      case "ping":
        return pi.send({ case: "pong", value: { id: f.kind.value.id } });
      case "welcome":
        pircdInstance = f.kind.value.instanceId;
        return pi.send({ case: "announce", value: { sessionId, announcement: toBinary(SessionAnnouncementSchema, create(SessionAnnouncementSchema, { name, cwd: "/work", hostname: "build-box", working: true, ...(sessionId === "s-b" ? { latestMessage: { fromUser: false, text: "It builds.", at: { seconds: 1_800_000_000n, nanos: 0 } } } : {}) })), pushed: 0n } });
      case "relay":
        if (instanceId === "pi-a" && f.kind.value.mode === RelayMode.CARRIED && f.kind.value.state === "ready") out(`carried ${pircdInstance}`);
        return;
      case "request": {
        const r = f.kind.value;
        const m = fromBinary(SessionMessageSchema, r.message);
        out(`request ${instanceId} ${r.sessionId} ${m.body.case}`);
        const requestId = (m.body.value as { requestId?: string } | undefined)?.requestId ?? "";
        const answer =
          m.body.case === "historyRequest"
            ? create(SessionMessageSchema, { body: { case: "history", value: { requestId, seq: pi.seq.get(r.sessionId) ?? 0n } } })
            : create(SessionMessageSchema, { body: { case: "error", value: { requestId, message: `echo ${m.body.case}` } } });
        return pi.send({ case: "reply", value: { id: r.id, message: toBinary(SessionMessageSchema, answer) } });
      }
    }
  }, () => {});
  pi.send({ case: "hello", value: { minVersion: 1, maxVersion: 2, instanceId, extensionVersion: "test", pid: process.pid } });
}

await fakePi("pi-a", "s-a", "first");
await fakePi("pi-b", "s-b", "second");

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const [cmd, instanceId, sessionId, ...rest] = line.split(" ");
    const pi = pis.get(instanceId);
    if (cmd !== "broadcast" || !pi) return;
    const seq = (pi.seq.get(sessionId) ?? 0n) + 1n;
    pi.seq.set(sessionId, seq);
    const event = create(SessionMessageSchema, { body: { case: "event", value: { seq, body: { case: "assistantDelta", value: { body: { case: "text", value: rest.join(" ") } } } } } });
    pi.send({ case: "broadcast", value: { sessionId, message: toBinary(SessionMessageSchema, event) } });
  })
  .on("close", () => {
    pircd.kill("SIGTERM");
    process.exit(0);
  });
