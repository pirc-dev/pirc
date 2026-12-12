// A Claude Code session through pircd on the session model, in one
// process: the plugin's lines into ClaudeSession, its frames through
// ModelAdapter into pircd's ModelHost, and a v2 client subscribed on a
// channel that holds the same state, and whose prompt reaches the plugin.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ErrorCode } from "@pirc/protocol";
import { PiFrameSchema, PircdFrameSchema } from "@pirc/protocol/local";
import { ClientFrameSchema, ComputerSchema, conversation, type HostFrame } from "@pirc/protocol/v2";
import { applyEvent, emptyState, type SessionState } from "@pirc/protocol/session";

import { ClaudeSession } from "../src/claude/model.ts";
import { ModelAdapter } from "../src/model/adapter.ts";
import { ModelHost, type AdapterLink, type ModelChannel } from "../src/pircd/model.ts";
import { alice } from "./account-fixture.ts";

const settle = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

test("a Claude Code session reaches a v2 client through pircd, and the client's prompt reaches the plugin", async () => {
  const pircd = new ModelHost({ pircdVersion: "0.6.0", computer: () => create(ComputerSchema, { name: "laptop" }), computerRequest: async () => ({}) as never, catalogue: () => false, log: () => {}, invalidCode: ErrorCode.INVALID });
  // The link, both ways, through the wire encoding.
  let adapter!: ModelAdapter;
  const link: AdapterLink = { instance: "i1", send: (k) => void adapter.onFrame(fromBinary(PircdFrameSchema, toBinary(PircdFrameSchema, create(PircdFrameSchema, { kind: k as never })))) };
  adapter = new ModelAdapter({ sendFrame: (f) => (pircd.adapterFrame(link, fromBinary(PiFrameSchema, toBinary(PiFrameSchema, create(PiFrameSchema, { kind: f as never })))), true) }, () => ({ $typeName: "pirc.local.v1alpha1.Manifest", agent: { $typeName: "pirc.v2alpha1.Agent", id: "claude-code", name: "Claude Code", version: "", adapterVersion: "1.0.0" }, launchCommand: [], launchEnv: {}, nameArgs: [], resumeArgs: [], catalogueCommand: [], minor: 5, headless: false }));
  pircd.adapterConnected(link);
  adapter.onConnected();

  const plugin: Record<string, unknown>[] = [];
  const claude = new ClaudeSession({
    version: "1.0.0",
    models: [{ provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5", reasoning: true, contextWindow: 1_000_000, input: ["text"] }],
    command: async (c) => (plugin.push(c), { ok: true, text: "" }),
    emit: (b) => adapter.emitter(claude.model.sessionId)(b),
    savePhoto: () => "/tmp/x.png",
    title: () => "the build",
  });
  claude.onLine({ t: "hello", sessionId: "s1", cwd: "/w", transcript: "", model: "claude-sonnet-5-5", history: [{ role: "user", text: "earlier" }] });
  adapter.add(claude.model);
  await settle();

  // A client: hello, then subscribe to the session.
  const frames: HostFrame[] = [];
  const ch: ModelChannel = { state: "open", client: { signingKey: alice.signingKey }, sendV2: (_k, f) => (frames.push(f), true), close: (code) => assert.fail(`closed ${code}`) };
  pircd.clientFrame(ch, create(ClientFrameSchema, { body: { case: "hello", value: { models: [2], minor: 5 } } }));
  const ref = { instance: "i1", session: "s1" };
  pircd.clientFrame(ch, create(ClientFrameSchema, { body: { case: "send", value: { clientSeq: 1n, ref, body: { case: "subscribe", value: {} } } } }));
  await settle();

  // The session streams on.
  claude.onLine({ t: "user", text: "fix it" });
  claude.onLine({ t: "turn_start" });
  claude.onLine({ t: "step_start", model: "claude-sonnet-5-5" });
  claude.onLine({ t: "delta", kind: "text", block: 0, text: "On " });
  claude.onLine({ t: "delta", kind: "text", block: 0, text: "it." });
  claude.onLine({ t: "step_end", stopReason: "end_turn", usage: {}, toolUses: [] });
  claude.onLine({ t: "turn_end" });
  await settle();

  // The client's copy: its snapshot, then the changes after it.
  let held: SessionState = emptyState();
  for (const f of frames) {
    if (f.body.case === "snapshot" && f.body.value.state) held = f.body.value.state;
    if (f.body.case === "changes") for (const e of f.body.value.events) applyEvent(held, e, { allChildren: false });
  }
  assert.ok(frames.some((f) => f.body.case === "session"), "the session is listed");
  assert.deepEqual(conversation(held).entries.map((e) => e.kind.case), ["user", "user", "agent"]);
  assert.deepEqual(conversation(held).entries, conversation(claude.model.state).entries);
  assert.equal(held.info?.name, "the build");

  // The client's prompt reaches the plugin, and its reply the client.
  pircd.clientFrame(ch, create(ClientFrameSchema, { body: { case: "send", value: { clientSeq: 2n, ref, body: { case: "command", value: { idempotencyKey: "k1", body: { case: "prompt", value: { text: "and the tests" } } } } } } }));
  await settle();
  assert.deepEqual(plugin.at(-1), { c: "prompt", text: "and the tests", wait: undefined });
  const reply = frames.find((f) => f.body.case === "reply" && f.body.value.clientSeq === 2n);
  assert.ok(reply?.body.case === "reply" && reply.body.value.result.case === "command" && reply.body.value.result.value.body.case === "accepted");
});
