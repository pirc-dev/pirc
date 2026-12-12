// The session protocol v2's shared self-hosted cases of the host side
// (cases/v2alpha1/selfhosted/, README "Self-hosted cases"), run against
// pircd's model (pircd/model.ts) behind its self-hosted relay
// (pircd/selfrelay.ts), with stand-ins for the relay's connections: what
// reaches pircd's connections in, and the v2 frames they send checked
// exactly. Today's broadcasts ({"derived": true}) are checked by the
// session/ cases; the cases of a client's side ("client") are the
// clients'.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { create, fromBinary, fromJson, toBinary, toJson, type JsonValue } from "@bufbuild/protobuf";
import { FrameSchema, SessionMessageSchema, type Frame } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, HostFrameSchema } from "@pirc/protocol/v2";
import type { ConnectionOptions } from "@pirc/relay-client";

import type { HostConfig } from "../src/config.ts";
import { clientName, ModelHost } from "../src/pircd/model.ts";
import { SelfRelay } from "../src/pircd/selfrelay.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "cases", "v2alpha1", "selfhosted");
const COMPUTER = { name: "laptop", models: [2], pircdVersion: "0.6.0" };
// The cases' clients by name, for their keys and the names pircd gives them.
const CLIENTS: Record<string, Uint8Array> = { cA: new Uint8Array(32).fill(0xca), cB: new Uint8Array(32).fill(0xcb) };
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

type J = Record<string, JsonValue>;

function run(path: string): void {
  const c = JSON.parse(readFileSync(path, "utf8")) as { steps: J[] };
  const model = new ModelHost({ pircdVersion: COMPUTER.pircdVersion, computer: () => fromJson(ComputerSchema, COMPUTER), log: () => {}, invalidCode: 4, epoch: "e1" });
  const out: { instance: string; frame: Frame }[] = [];
  const connect = (instance: () => string) => (o: ConnectionOptions) => {
    const ready = { kind: "ready" as const, maxFrameBytes: 1 << 20 };
    return {
      start: () => o.onState?.(ready),
      stop: () => {},
      send: (f: Frame) => (out.push({ instance: instance(), frame: f }), true),
      get current() {
        return ready;
      },
    };
  };
  // Connections are opened in order: the computer's first.
  const opened: string[] = [];
  const keyFile = join(mkdtempSync(join(tmpdir(), "pirc-selfhosted-")), "key");
  const relay = new SelfRelay(
    { relay: "ws://relay.invalid", keyFile, label: "laptop" } as unknown as HostConfig,
    COMPUTER.pircdVersion,
    { instanceId: "pircd", computerSession: () => "computer", lives: () => [], announce() {}, request() {}, onStatus() {}, model, log() {} },
    (o) => {
      const n = opened.length;
      opened.push("pircd");
      return connect(() => opened[n]!)(o);
    },
  );
  // The cases describe v2 on a self-hosted relay, which pircd serves only
  // once turned on (SelfRelay.v2On).
  relay.v2On = true;
  relay.start();
  const hostKey = (relay as unknown as { key: { publicKey: Uint8Array } }).key.publicKey;
  const links = new Map<string, { instance: string; send: () => void }>();
  const adapter = (instance: string) => {
    let a = links.get(instance);
    if (!a) {
      a = { instance, send: () => {} };
      links.set(instance, a);
      model.adapterConnected(a);
    }
    return a;
  };
  const named = (s: string) => {
    for (const [n, k] of Object.entries(CLIENTS)) s = s.replaceAll(`"${b64(k)}"`, `"${n}"`).replaceAll(`"${clientName(k)}"`, `"${n}"`);
    return s;
  };
  // A frame as the cases give it: the routed payload decoded, its v2 too,
  // the host key left out, clients by name.
  const caseOut = (f: Frame): JsonValue => {
    const j = toJson(FrameSchema, f) as J;
    const r = j.routed as J | undefined;
    if (r && f.body.case === "routed") {
      const m = fromBinary(SessionMessageSchema, f.body.value.payload);
      const mj = (m.body.case === "v2" ? { v2: toJson(HostFrameSchema, fromBinary(HostFrameSchema, m.body.value)) } : m.body.case === "error" || m.requestId ? toJson(SessionMessageSchema, m) : { derived: true }) as J;
      delete r.payload;
      delete (r.session as J).hostKey;
      r.message = mj;
    }
    return JSON.parse(named(JSON.stringify(j)));
  };
  for (const [i, step] of c.steps.entries()) {
    const at = `${path} step ${i}`;
    if ("adapter" in step) {
      const { instance, ...frame } = step.adapter as J;
      const [kind, v] = Object.entries(frame)[0] as [string, J];
      const pi: J = kind === "snapshot" ? { snapshot: { sessionId: v.session!, state: v.state! } } : { events: { sessionId: v.session!, events: v.events! } };
      model.adapterFrame(adapter(instance as string), fromJson(PiFrameSchema, pi));
    } else if ("relay" in step) {
      const r = (step.relay as J).routed as J;
      const s = r.session as J;
      const m = r.message as J;
      const message = m.v2
        ? create(SessionMessageSchema, { requestId: (m.requestId as string) ?? "", body: { case: "v2", value: toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, m.v2)) } })
        : fromJson(SessionMessageSchema, m);
      const f = create(FrameSchema, { body: { case: "routed", value: { session: { hostKey, instanceId: s.instanceId as string, sessionId: s.sessionId as string }, clientKey: CLIENTS[r.clientKey as string]!, payload: toBinary(SessionMessageSchema, message) } } });
      (relay as unknown as { onFrame: (i: string, f: Frame) => void }).onFrame(s.instanceId as string, f);
    } else if ("relayOut" in step) {
      const got = out.splice(0).map((o) => ({ instance: o.instance, frame: caseOut(o.frame) })).filter((o) => !((o.frame as J).routed as J | undefined)?.message || !(((o.frame as J).routed as J).message as J).derived);
      const want = (step.relayOut as J[]).filter((o) => !(((o.frame as J).routed as J | undefined)?.message as J | undefined)?.derived);
      assert.deepEqual(got, want, `${at}: what pircd's connections sent`);
    } else throw new Error(`${at}: a step of ${Object.keys(step)[0]}`);
  }
  relay.stop();
}

for (const file of readdirSync(ROOT).filter((f) => f.endsWith(".json")).sort()) {
  const c = JSON.parse(readFileSync(join(ROOT, file), "utf8")) as { steps: J[] };
  // A client's side is the clients' to run.
  if (c.steps.some((s) => "client" in s || "clientIn" in s)) continue;
  test(`cases/v2alpha1/selfhosted/${file}`, () => run(join(ROOT, file)));
}
