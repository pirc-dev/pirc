// v2 clients on a self-hosted relay (pircd/selfrelay.ts): refused unless
// turned on (SelfRelay.v2On); turned on, one forgotten
// after an hour unheard, or whose frames could not reach it, is told to
// say hello again, and a relay whose frames are too small for v2 refuses
// its hello.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";

import { create, fromBinary, fromJson, toBinary, type JsonValue } from "@bufbuild/protobuf";
import { SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { PiFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, HostFrameSchema } from "@pirc/protocol/v2";

import type { HostConfig } from "../src/config.ts";
import { ModelHost } from "../src/pircd/model.ts";
import { SelfRelay } from "../src/pircd/selfrelay.ts";

function rig() {
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = { instance: "i", send() {} };
  model.adapterConnected(a);
  model.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  const relay = new SelfRelay({ relay: "ws://unused", keyFile: "/nonexistent", label: "x" } as unknown as HostConfig, "dev", { instanceId: "pircd", computerSession: () => "computer", lives: () => [], announce() {}, request() {}, onStatus() {}, model, log() {} });
  relay.v2On = true;
  const out: Record<string, string[]> = { A: [], B: [] };
  const r = relay as unknown as { toClient: (k: Uint8Array, m: SessionMessage) => boolean; v2: (k: Uint8Array, b: Uint8Array, m: SessionMessage, reply: (m: SessionMessage) => void) => void };
  r.toClient = (key, m) => {
    out[key[0] === 1 ? "A" : "B"]!.push(m.body.case === "v2" ? String(fromBinary(HostFrameSchema, m.body.value).body.case) : `error ${m.body.case === "error" ? m.body.value.message : ""}`);
    return true;
  };
  const replies: string[] = [];
  const v2 = (key: Uint8Array, j: JsonValue) => r.v2(key, toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, j)), create(SessionMessageSchema), (m) => void replies.push(m.body.case === "error" ? m.body.value.message : String(m.body.case)));
  const ev = (n: number) => model.adapterFrame(a, fromJson(PiFrameSchema, { events: { sessionId: "s", events: [{ appended: { entries: [{ id: `x${n}`, user: { text: "t" } }] } }] } }));
  return { relay, out, v2, ev, replies };
}

const keyA = new Uint8Array(32).fill(1);
const keyB = new Uint8Array(32).fill(2);

test("a client unheard for an hour is forgotten, and told to say hello again", () => {
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
  try {
    const { out, v2, ev } = rig();
    v2(keyA, { hello: { models: [2] } });
    v2(keyA, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
    out.A!.length = 0;
    mock.timers.tick(61 * 60_000);
    v2(keyB, { hello: { models: [2] } });
    ev(1);
    assert.equal(out.A!.length, 1);
    assert.match(out.A![0]!, /^error .*say hello again/);
  } finally {
    mock.timers.reset();
  }
});

test("by default a self-hosted relay refuses a v2 hello: today's protocol only", () => {
  const fresh = new SelfRelay({ relay: "ws://unused", keyFile: "/nonexistent", label: "x" } as unknown as HostConfig, "dev", {} as never);
  assert.equal(fresh.v2On, false);
  const { relay, out, v2, replies } = rig();
  relay.v2On = false;
  v2(keyA, { hello: { models: [2] } });
  v2(keyA, { send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  assert.deepEqual(out.A, []);
  assert.deepEqual(replies, ["this relay carries today's protocol only", "say hello first"]);
});

test("a relay with frames too small for v2 refuses its hello", () => {
  const { relay, out, v2, replies } = rig();
  Object.defineProperty(relay, "maxPayloadBytes", { get: () => 60 * 1024 });
  v2(keyA, { hello: { models: [2] } });
  assert.deepEqual(out.A, []);
  assert.match(replies[0]!, /too small for v2/);
});

test("the computer's connection goes and comes back: its clients ended, then told to say hello again", () => {
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const a = { instance: "i", send() {} };
  model.adapterConnected(a);
  model.adapterFrame(a, fromJson(PiFrameSchema, { snapshot: { sessionId: "s", state: { info: { sessionId: "s" } } } }));
  let state: (s: { kind: "ready"; maxFrameBytes: number } | { kind: "offline"; reason: string }) => void = () => {};
  let up = true;
  const sent: string[] = [];
  const keyFile = join(mkdtempSync(join(tmpdir(), "pirc-selfrelay-")), "key");
  const relay = new SelfRelay({ relay: "ws://relay.invalid", keyFile, label: "x" } as unknown as HostConfig, "dev", { instanceId: "pircd", computerSession: () => "computer", lives: () => [], announce() {}, request() {}, onStatus() {}, model, log() {} }, (o) => {
    state = (s) => o.onState?.(s);
    return {
      start: () => o.onState?.({ kind: "ready", maxFrameBytes: 1 << 20 }),
      stop: () => {},
      send: (f) => {
        if (!up) return false;
        const m = f.body.case === "routed" ? fromBinary(SessionMessageSchema, f.body.value.payload) : undefined;
        sent.push(m?.body.case === "v2" ? String(fromBinary(HostFrameSchema, m.body.value).body.case) : `error ${m?.body.case === "error" ? m.body.value.message : ""}`);
        return true;
      },
      get current() {
        return { kind: "ready" as const, maxFrameBytes: 1 << 20 };
      },
    };
  });
  relay.v2On = true;
  relay.start();
  const r = relay as unknown as { v2: (k: Uint8Array, b: Uint8Array, m: SessionMessage, reply: (m: SessionMessage) => void) => void };
  const v2 = (j: JsonValue) => r.v2(keyA, toBinary(ClientFrameSchema, fromJson(ClientFrameSchema, j)), create(SessionMessageSchema), () => {});
  v2({ hello: { models: [2] } });
  v2({ send: { clientSeq: "1", ref: { instance: "i", session: "s" }, subscribe: {} } });
  sent.length = 0;
  up = false;
  state({ kind: "offline", reason: "gone" });
  model.adapterFrame(a, fromJson(PiFrameSchema, { events: { sessionId: "s", events: [{ appended: { entries: [{ id: "x", user: { text: "t" } }] } }] } }));
  up = true;
  state({ kind: "ready", maxFrameBytes: 1 << 20 });
  model.adapterFrame(a, fromJson(PiFrameSchema, { events: { sessionId: "s", events: [{ appended: { entries: [{ id: "y", user: { text: "t" } }] } }] } }));
  assert.equal(sent.length, 1, "no changes after the gap");
  assert.match(sent[0]!, /^error .*say hello again/);
  relay.stop();
});

test("the relay taking the computer's key away is recorded, then said as removed", () => {
  const model = new ModelHost({ pircdVersion: "dev", computer: () => create(ComputerSchema), log: () => {}, invalidCode: 4, epoch: "E" });
  const keyFile = join(mkdtempSync(join(tmpdir(), "pirc-selfrelay-")), "key");
  const seen: string[] = [];
  let state: (s: { kind: "refused"; code: number; reason: string; removed?: boolean }) => void = () => {};
  const relay = new SelfRelay({ relay: "ws://relay.invalid", keyFile, label: "x" } as unknown as HostConfig, "dev", { instanceId: "pircd", computerSession: () => "computer", lives: () => [], announce() {}, request() {}, onStatus: (s) => void seen.push(`status ${s.kind}`), removed: () => void seen.push("recorded"), model, log() {} }, (o) => {
    state = (s) => o.onState?.(s as never);
    return { start: () => {}, stop: () => {}, send: () => true, get current() { return { kind: "connecting" as const }; } } as never;
  });
  relay.start();
  state({ kind: "refused", code: 3, reason: "unknown key" });
  assert.deepEqual(seen, ["status refused"], "a refusal alone is no removal");
  state({ kind: "refused", code: 3, reason: "removed", removed: true });
  assert.deepEqual(seen, ["status refused", "recorded", "status removed"]);
  relay.stop();
});
