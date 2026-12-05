// A computer in a hosted account with pis connected directly and a host
// endpoint, for the app's end to end test of the relay's host endpoints
// (app/test/hosted_endpoint_test.dart). It joins as `/pirc join` does and
// prints the code's text, then "joined". Then, from stdin:
//
//   pi <instance> <session> <name>   a pi connected directly: the
//                                    extension's Hosted with that instance
//                                    and one session; "pi <instance> ready"
//   pi-stop <instance>               it stops without ending its session,
//                                    as a pi that quits or crashes
//   endpoint <instance> <session>@<pi instance>=<name> ...
//                                    a host endpoint: one connection with
//                                    Hello.host_endpoint, announcing each
//                                    session for its pi under the
//                                    computer's key; "endpoint ready"
//   endpoint-add <session>@<pi instance>=<name>
//                                    it announces one more
//   endpoint-stop                    it closes without ending its sessions
//
// It prints "request <instance> <case> <session>" for each request to a
// direct pi (answered with an error naming it, but for a history,
// answered empty), and for each channel opened to the host endpoint
// "open <channel ID> <requested instance>", "-" when none: the host
// endpoint answers no channel.
//
// pircd does not yet carry pis' sessions to the relay: the host endpoint
// here is the least one that shows the relay's part, the real HostedConnection with host_endpoint
// set in its Hello, sealing as Hosted does.
//
//   node --experimental-transform-types --no-warnings extension/test/hosted-endpoint.ts <origin>
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { SessionAnnouncementSchema, SessionMessageSchema } from "@pirc/protocol";
import { FrameSchema, type Frame } from "@pirc/protocol/v1alpha2";
import { HostedConnection, type OpenSocket } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { writeAccount } from "../src/account.ts";
import { details, Hosted } from "../src/hosted.ts";
import { ComputerJoin } from "../src/join.ts";
import type { Live } from "../src/live.ts";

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
const dir = join(mkdtempSync(join(tmpdir(), "pirc-endpoint-")), "account");
writeAccount(dir, joined.secrets, joined.info, joined.lists);
out("joined");

const fail = (where: string, e: unknown) => out(`fail ${where}: ${e}`);
const announcementOf = (name: string) => create(SessionAnnouncementSchema, { name, cwd: "/work", hostname: "build-box", model: { provider: "p", id: "m1", name: "Model One" } });

// Pis connected directly, by instance.
const pis = new Map<string, Hosted>();

async function startPi(instance: string, sessionId: string, name: string): Promise<void> {
  const announcement = announcementOf(name);
  const live = { sessionId, announcement: () => announcement } as unknown as Live;
  let hosted: Hosted | undefined;
  hosted = await Hosted.open(dir, {
    instanceId: instance,
    computerName: "build box",
    lives: () => [live],
    announce: (l) => void hosted!.announce(l),
    request: (sid, _clientKey, m, deliver) => {
      out(`request ${instance} ${m.body.case} ${sid}`);
      const requestId = (m.body.value as { requestId?: string } | undefined)?.requestId ?? "";
      if (m.body.case === "historyRequest") return deliver(create(SessionMessageSchema, { body: { case: "history", value: { requestId, seq: 0n } } }));
      deliver(create(SessionMessageSchema, { body: { case: "error", value: { requestId, message: `echo ${m.body.case}` } } }));
    },
    onStatus: (s) => {
      if (s.kind === "ready" && hosted!.announce(live)) out(`pi ${instance} ready`);
    },
    log: () => {},
    fail,
  });
  pis.set(instance, hosted);
  hosted.start();
}

// The host endpoint: the account's keys and list from a Hosted opened and
// never started, and its own connection.
const keyring = await Hosted.open(dir, { instanceId: "keys", computerName: "", lives: () => [], announce: () => {}, request: () => {}, onStatus: () => {}, log: () => {}, fail });
keyring.lists.scan();
// The announcements' ordering, as Hosted's: the time, in milliseconds,
// rising.
let ordering = 0n;
const nextOrdering = () => (ordering = BigInt(Date.now()) > ordering ? BigInt(Date.now()) : ordering + 1n);

// wsSocket, with Hello.host_endpoint set in the Hello the connection
// writes: the one change a host endpoint makes to the login.
const endpointSocket: OpenSocket = (url, on) => {
  const s = wsSocket(url, on);
  return new Proxy(s, {
    get(t, p) {
      if (p === "send")
        return (bytes: Uint8Array) => {
          const f = fromBinary(FrameSchema, bytes);
          if (f.body.case === "hello") {
            f.body.value.hostEndpoint = true;
            bytes = toBinary(FrameSchema, f);
          }
          t.send(bytes);
        };
      const v = Reflect.get(t, p);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
};

type Carried = { sessionId: string; instance: string; name: string };
let endpoint: { conn: HostedConnection; instance: string; carried: Carried[] } | undefined;

function sealAndAnnounce(conn: HostedConnection, c: Carried): boolean {
  const newest = keyring.lists.newest!;
  const a = announcementOf(c.name);
  const slot = { accountId: keyring.accountId, computerKey: keyring.keys.signingKey, sessionId: new TextEncoder().encode(c.sessionId) };
  const sealed = e2e.seal({
    list: { counter: newest.counter, devices: newest.body.devices },
    boxSecretKey: keyring.keys.boxSecret,
    slot: { ...slot, kind: "announcement" },
    ordering: nextOrdering(),
    body: { sessionName: c.name, folder: a.cwd, model: "Model One", computerName: "build box", notice: "", details: details(a) },
  });
  return conn.send(
    create(FrameSchema, {
      body: {
        case: "sessionAnnounce",
        value: {
          session: { hostKey: keyring.keys.signingKey, sessionId: c.sessionId, instanceId: c.instance },
          announcements: sealed.copies.map((x) => ({ recipientKey: x.recipientKey, sealed: x.sealed })),
        },
      },
    }),
  );
}

function startEndpoint(instance: string, carried: Carried[]): void {
  const e = {
    instance,
    carried,
    conn: new HostedConnection({
      origin: keyring.info.origin,
      accountId: keyring.accountId,
      signer: { publicKey: keyring.keys.signingKey, sign: async (m) => keyring.keys.sign(m) },
      listCounter: () => keyring.listCounter,
      instanceId: instance,
      open: endpointSocket,
      onFrame: (f: Frame) => {
        if (f.body.case === "openChannel") out(`open ${f.body.value.channelId} ${f.body.value.requestedInstanceId || "-"}`);
      },
      onState: (s) => {
        if (s.kind !== "ready") return;
        if (!s.welcome.hostEndpoints) return out("endpoint refused: the relay takes no host endpoints");
        if (e.carried.every((c) => sealAndAnnounce(e.conn, c))) out("endpoint ready");
      },
      onError: fail,
    }),
  };
  endpoint = e;
  e.conn.start();
}

const carriedOf = (spec: string): Carried => {
  const [ids, name] = spec.split("=");
  const [sessionId, instance] = ids.split("@");
  return { sessionId, instance, name };
};

createInterface({ input: process.stdin })
  .on("line", (line) => {
    const [cmd, ...args] = line.split(" ");
    if (cmd === "pi") void startPi(args[0], args[1], args.slice(2).join(" ")).catch((e) => fail("pi", e));
    else if (cmd === "pi-stop") {
      pis.get(args[0])?.stop();
      pis.delete(args[0]);
      out(`pi ${args[0]} stopped`);
    } else if (cmd === "endpoint") startEndpoint(args[0], args.slice(1).map(carriedOf));
    else if (cmd === "endpoint-add" && endpoint) {
      const c = carriedOf(args[0]);
      endpoint.carried.push(c);
      if (sealAndAnnounce(endpoint.conn, c)) out(`endpoint added ${c.sessionId}`);
    } else if (cmd === "endpoint-stop") {
      endpoint?.conn.stop();
      endpoint = undefined;
      out("endpoint stopped");
    }
  })
  .on("close", () => {
    for (const p of pis.values()) p.stop();
    endpoint?.conn.stop();
    process.exit(0);
  });
