// The session protocol v2's shared cases of the host side
// (cases/v2alpha1/channel/, README "Channel and computer cases"), run
// against pircd's model (pircd/model.ts) behind real channels (channel.ts)
// with real Noise: the adapters' local frames in, the clients' frames in,
// and what the computer sends each channel, what it passes the adapters and
// how channels end checked exactly.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { create, fromBinary, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ErrorCode } from "@pirc/protocol";
import { PiFrameSchema, PircdFrameSchema, type PircdFrame } from "@pirc/protocol/local";
import { ChannelFrameSchema, FrameSchema, type ChannelFrame, type Frame } from "@pirc/protocol/v1alpha2";
import { ClientFrameSchema, ComputerSchema, HostFrameSchema, type Computer } from "@pirc/protocol/v2";

import { keysOf, ListFolder, listsSelf, selfDevice } from "../src/account.ts";
import { Channels, type ChannelHost } from "../src/channel.ts";
import { checkFolder, ComputerService } from "../src/pircd/computer.ts";
import { clientName, ModelHost, type AdapterLink } from "../src/pircd/model.ts";
import { accountFolder, accountId, alice, bob, channelSecret, computer, computerSecrets, info, phone, version } from "./account-fixture.ts";
import { ChannelClient } from "./channel-client.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cases", "v2alpha1");
const noise = await loadNoise();
const e2e = await loadE2e();
const keys = keysOf(computerSecrets, (s) => noise.staticKey(s).publicKey);
const list = version(2n, [phone, computer, alice, bob]);
const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};
const DEVICES: Record<string, { name: string; secret: string; key: Uint8Array }> = {
  "dev-a": { name: clientName(alice.signingKey), secret: "alice", key: alice.signingKey },
  "dev-b": { name: clientName(bob.signingKey), secret: "bob", key: bob.signingKey },
};
const COMPUTER = { name: "laptop", models: [2], pircdVersion: "0.6.0" };
// A home with the one folder the cases launch in.
const HOME = mkdtempSync(join(tmpdir(), "pirc-model-home-"));
mkdirSync(join(HOME, "src", "app"), { recursive: true });

type J = Record<string, JsonValue>;

// The cases' shorthands, both ways: "filler": n for n "x"s of an item's
// text, and devices by their names in the cases.
function caseIn(j: JsonValue): JsonValue {
  let s = JSON.stringify(j);
  for (const [short, d] of Object.entries(DEVICES)) s = s.replaceAll(`"${short}"`, `"${d.name}"`);
  return JSON.parse(s, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v) && typeof v.filler === "number") {
      const { filler, ...rest } = v;
      return { ...rest, text: "x".repeat(filler) };
    }
    return v;
  });
}

function caseOut(j: JsonValue): JsonValue {
  let s = JSON.stringify(j, (_k, v) => {
    if (v && typeof v === "object" && !Array.isArray(v) && typeof v.text === "string" && v.text.length >= 1024 && /^x+$/.test(v.text)) {
      const { text, ...rest } = v;
      return { ...rest, filler: text.length };
    }
    return v;
  });
  for (const [short, d] of Object.entries(DEVICES)) s = s.replaceAll(`"${d.name}"`, `"${short}"`);
  return JSON.parse(s);
}

// A computer's frame as the cases give it: v2 decoded, a snapshot's parts joined.
function framesOut(fs: ChannelFrame[]): JsonValue[] {
  const out: JsonValue[] = [];
  let part: J | undefined;
  for (const f of fs) {
    if (f.body.case !== "v2") {
      out.push(toJson(ChannelFrameSchema, f));
      continue;
    }
    const h = toJson(HostFrameSchema, fromBinary(HostFrameSchema, f.body.value)) as J;
    const snap = h.snapshot as J | undefined;
    if (part) {
      const st = part.state as J;
      const more = (snap!.state ?? {}) as J;
      st.items = [...((st.items as JsonValue[]) ?? []), ...((more.items as JsonValue[]) ?? [])];
      for (const [id, l] of Object.entries((more.childItems ?? {}) as Record<string, J>)) {
        const into = (((st.childItems ??= {}) as J)[id] ??= {}) as J;
        into.items = [...((into.items as JsonValue[]) ?? []), ...((l.items as JsonValue[]) ?? [])];
      }
      if (!snap!.more) {
        delete part.more;
        if (!(st.items as JsonValue[]).length) delete st.items;
        out.push(caseOut(norm({ snapshot: part })));
        part = undefined;
      }
      continue;
    }
    if (snap?.more) {
      part = snap;
      continue;
    }
    out.push(caseOut(norm(h)));
  }
  return out.map((x) => (x && typeof x === "object" && !Array.isArray(x) && ("listState" in x || "closeChannel" in x) ? x : { v2: x }));
}

const norm = (h: JsonValue) => toJson(HostFrameSchema, fromJson(HostFrameSchema, h));

function expectedFrames(fs: JsonValue[]): JsonValue[] {
  return fs.map((f) => {
    const j = f as J;
    if (j.v2) return { v2: caseOut(norm(caseIn(j.v2))) };
    return toJson(ChannelFrameSchema, fromJson(ChannelFrameSchema, j));
  });
}

interface Conn {
  id: bigint;
  client: ChannelClient;
  delivered: number;
  seen: number;
}

async function run(path: string): Promise<void> {
  const c = JSON.parse(readFileSync(path, "utf8")) as { about: string; steps: J[] };
  const { dir } = accountFolder([{ counter: 2n, bytes: list }]);
  const folder = new ListFolder(dir, e2e, info(), () => {});
  folder.scan();
  const self = selfDevice(keys);
  const sent: Frame[] = [];
  let computerIs: Computer = create(ComputerSchema, COMPUTER);
  let epoch = 1;
  let model!: ModelHost;
  const toAdapter: JsonValue[] = [];
  let seenAdapter = 0;
  const ids: Record<string, bigint[]> = { command: [], history: [], past: [] };
  let adapters = new Map<string, AdapterLink>();
  const launched: JsonValue[] = [];
  let seenLaunched = 0;
  let launches = 0;
  const fresh = () => {
    let service!: ComputerService;
    model = new ModelHost({
      pircdVersion: "0.6.0",
      computer: () => service.computer(),
      computerRequest: (r, client) => service.request(r, client),
      catalogue: (agent) => {
        // The catalogue connects and says which agent it lists.
        setImmediate(() => model.adapterFrame(adapterOf(`catalogue:${agent}`), fromJson(PiFrameSchema, { manifest: { agent: { id: agent } } })));
        return true;
      },
      log: () => {},
      epoch: `e${epoch}`,
      invalidCode: ErrorCode.INVALID,
    });
    service = new ComputerService({
      name: "laptop",
      hostname: "laptop.local",
      pircdVersion: "0.6.0",
      model,
      launchers: () => computerIs.launchers.map((l) => ({ id: l.id, name: l.name })),
      launcher: () => computerIs.launcher,
      folder: (g) => checkFolder(g, HOME),
      launch: async (l) => void launched.push({ agent: l.agent, folder: l.folder, launcher: l.launcher, ...(l.name ? { name: l.name } : {}), ...(l.resume ? { resume: l.resume } : {}), launchId: l.launchId }),
      newLaunchId: () => `L${++launches}`,
      describe: () => computerIs,
    });
    adapters = new Map();
  };
  fresh();
  const adapterOf = (instance: string) => {
    let a = adapters.get(instance);
    if (!a) {
      a = { instance, send: (k) => toAdapter.push(adapterOut(instance, create(PircdFrameSchema, { kind: k as never }))) };
      adapters.set(instance, a);
      model.adapterConnected(a);
    }
    return a;
  };
  const adapterOut = (instance: string, f: PircdFrame): JsonValue => {
    const k = f.kind;
    if (k.case === "command") {
      ids.command.push(k.value.id);
      const j = toJson(PircdFrameSchema, f) as J;
      const cmd = j.command as J;
      return caseOut({ instance, command: { session: cmd.sessionId, client: cmd.client, command: cmd.command } });
    }
    if (k.case === "historyRequest") {
      ids.history.push(k.value.id);
      const { id: _id, sessionId, ...rest } = (toJson(PircdFrameSchema, f) as J).historyRequest as J;
      return caseOut({ instance, history: { session: sessionId, ...rest } });
    }
    if (k.case === "pastSessionsRequest") {
      ids.past.push(k.value.id);
      return { instance, pastSessions: (toJson(PircdFrameSchema, f) as J).pastSessionsRequest ? ((toJson(PircdFrameSchema, f) as J).pastSessionsRequest as J).list ?? {} : {} };
    }
    return { instance, ...(toJson(PircdFrameSchema, f) as J) };
  };
  const host: ChannelHost = {
    accountId,
    staticKey: noise.staticKey(computerSecrets.channel),
    noise,
    hostEndpoint: true,
    carried: () => 0,
    refreshList: () => void folder.scan(),
    newestList: () => folder.newest,
    offerList: (b) => folder.offer(b),
    listed: () => !!folder.newest && listsSelf(folder.newest.body, self),
    sendFrame: (f) => (sent.push(f), true),
    ready: () => {},
    session: () => {},
    log: () => {},
    models: [2],
    v2: (ch, f) => model.clientFrame(ch, f),
    v2Stale: (ch, i, s, r) => model.stale(ch, i, s, r),
  };
  let channels = new Channels(host);
  const conns = new Map<string, Conn>();
  let nextId = 1n;
  const deliver = async () => {
    for (let round = 0; round < 50; round++) {
      await settle();
      let moved = false;
      for (const conn of conns.values()) {
        const msgs = sent.filter((f) => f.body.case === "channelMessage" && f.body.value.channelId === conn.id);
        for (; conn.delivered < msgs.length; conn.delivered++) {
          moved = true;
          await conn.client.take((msgs[conn.delivered].body.value as { message: Uint8Array }).message);
        }
      }
      if (!moved) return;
    }
  };
  // The device a channel's client is: from the welcome a check expects on it.
  const deviceOf = (on: string) => {
    for (const st of c.steps) {
      if ((st.on ?? "a") !== on || !st.computer) continue;
      for (const f of st.computer as J[]) {
        const w = (f.v2 as J | undefined)?.welcome as J | undefined;
        if (w) return w.client as string;
      }
    }
    return "dev-a";
  };
  const open = async (on: string) => {
    const d = DEVICES[deviceOf(on)]!;
    const id = nextId++;
    const client = new ChannelClient(noise, channelSecret(d.secret), computer.channelKey, accountId, (m) => {
      channels.onFrame(create(FrameSchema, { body: { case: "channelMessage", value: { channelId: id, message: m } } }));
    });
    const conn: Conn = { id, client, delivered: 0, seen: 0 };
    conns.set(on, conn);
    channels.onFrame(create(FrameSchema, { body: { case: "openChannel", value: { channelId: id, message: await client.message1(), requestedInstanceId: "" } } }));
    await deliver();
    client.sendList(list);
    await deliver();
  };
  const closed = (conn: Conn) => {
    const f = sent.find((f) => f.body.case === "closeChannel" && f.body.value.channelId === conn.id);
    return f?.body.case === "closeChannel" ? ErrorCode[f.body.value.code] : null;
  };
  await open("a");
  for (const [i, step] of c.steps.entries()) {
    const at = `${path} step ${i}`;
    const conn = () => conns.get((step.on as string) ?? "a")!;
    if ("open" in step) await open(step.open as string);
    else if ("adapter" in step) {
      const { instance, ...frame } = caseIn(step.adapter) as J;
      const a = adapterOf(instance as string);
      const [kind, v] = Object.entries(frame)[0] as [string, J];
      let pi: J;
      if (kind === "snapshot") {
        const state = (v.state ?? {}) as J;
        if (v.moreBefore) state.moreBefore = true;
        pi = { snapshot: { sessionId: v.session, state } };
      } else if (kind === "events") pi = { events: { sessionId: v.session, events: v.events } };
      else if (kind === "reply") pi = { commandReply: { id: String(ids.command[(v.command as number) - 1]), reply: v.reply } };
      else if (kind === "historyPage") {
        const { request, ...rest } = v;
        pi = { historyPage: { id: String(ids.history[(request as number) - 1]), ...rest } };
      } else if (kind === "pastSessions") pi = { pastSessionsReply: { id: String(ids.past.shift()), sessions: v } };
      else throw new Error(`${at}: an adapter frame ${kind}`);
      model.adapterFrame(a, fromJson(PiFrameSchema, pi));
      await deliver();
    } else if ("client" in step || "clients" in step) {
      // Several at once: sent before any is taken in, as in one burst.
      for (const one of "clients" in step ? (step.clients as JsonValue[]) : [step.client]) {
        const f = caseIn(one) as J;
        const cf = f.v2 ? create(ChannelFrameSchema, { body: { case: "v2", value: toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, f.v2)) } }) : fromJson(ChannelFrameSchema, f);
        conn().client.send(cf);
      }
      await deliver();
    } else if ("hold" in step) conn().client.counts = false;
    else if ("take" in step) {
      const cl = conn().client;
      cl.counts = true;
      cl.send(create(ChannelFrameSchema, { body: { case: "received", value: cl.received } }));
      await deliver();
    } else if ("computer" in step) {
      const k = conn();
      const got = framesOut(k.client.frames.slice(k.seen));
      k.seen = k.client.frames.length;
      assert.deepEqual(got, expectedFrames(step.computer as JsonValue[]), `${at}: the frames the computer sent`);
    } else if ("toAdapter" in step) {
      const got = toAdapter.slice(seenAdapter);
      seenAdapter = toAdapter.length;
      assert.deepEqual(got, step.toAdapter, `${at}: what pircd passed the adapters`);
    } else if ("closed" in step) {
      assert.equal(closed(conn()), step.closed, `${at}: how the channel ended`);
    } else if ("launched" in step) {
      const got = launched.slice(seenLaunched);
      seenLaunched = launched.length;
      assert.deepEqual(got, step.launched === null ? [] : [step.launched], `${at}: what pircd launched`);
    } else if ("computerIs" in step) {
      computerIs = fromJson(ComputerSchema, step.computerIs);
      model.computerChanged();
      await deliver();
    } else if ("restart" in step) {
      channels.closeAll(ErrorCode.SESSION_GONE, false);
      channels = new Channels(host);
      for (const k of conns.values()) k.seen = k.client.frames.length;
      conns.clear();
      epoch++;
      fresh();
    } else throw new Error(`${at}: an unknown step ${Object.keys(step)}`);
  }
  for (const [on, k] of conns) assert.equal(k.client.frames.length, k.seen, `${path}: frames sent on ${on} that no check saw`);
  assert.equal(toAdapter.length, seenAdapter, `${path}: frames passed to adapters that no check saw`);
  assert.equal(launched.length, seenLaunched, `${path}: launches that no check saw`);
}

for (const sub of ["channel", "computer"]) {
  const dir = join(ROOT, sub);
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) test(`cases/v2alpha1/${sub}/${file}`, () => run(join(dir, file)));
}
