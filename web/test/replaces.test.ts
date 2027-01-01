// A session that took another's place (SessionGone.replaced_by: a clear or
// New chat that started another process's session) is given with its view
// as `replaces`, the ended one's view ID, so that a chat showing that one
// can follow: the v2 link (web/core/hosted/model.ts) keeps it for the new
// session whether it came before or after the gone, and the Client keeps
// it on the view while the process runs that session.
import { create, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HostFrameSchema } from "@pirc/protocol/v2";
import type { ClientChannel } from "@pirc/relay-client/channel";

import { Client } from "../core/client.ts";
import { ModelLink } from "../core/hosted/model.ts";
import type { SessionView } from "../core/view.ts";
import { frameIn } from "./exchange.ts";

type Init = Parameters<typeof create<typeof HostFrameSchema>>[1];

function rig() {
  const channel = { sendV2: () => true, close: () => {} } as unknown as ClientChannel;
  const changed: string[] = [];
  const link = new ModelLink({ channel, frame: () => {}, changed: (i, s) => changed.push(`${i} ${s}`) });
  const host = (f: Init) => link.receive(toBinary(HostFrameSchema, create(HostFrameSchema, f)));
  link.start();
  const session = (instance: string, session: string) => host({ body: { case: "session", value: { ref: { instance, session }, info: { title: session } } } });
  const gone = (instance: string, session: string, by?: { instance: string; session: string }) =>
    host({ body: { case: "gone", value: { ref: { instance, session }, reason: 1, ...(by ? { replacedBy: by } : {}) } } });
  return { link, changed, session, gone };
}

test("a session already held when the gone comes replaces the ended one, and is told as changed", () => {
  const r = rig();
  r.session("codex-a", "t1");
  r.session("codex-b", "t2");
  r.changed.splice(0);
  r.gone("codex-a", "t1", { instance: "codex-b", session: "t2" });
  assert.equal(r.link.replaces("codex-b", "t2"), "codex-a");
  assert.ok(r.changed.includes("codex-b t2"));
});

test("a session that comes after the gone replaces the ended one once it comes", () => {
  const r = rig();
  r.session("codex-a", "t1");
  r.gone("codex-a", "t1", { instance: "codex-b", session: "t2" });
  assert.equal(r.link.replaces("codex-b", "t2"), undefined);
  r.session("codex-b", "t2");
  assert.equal(r.link.replaces("codex-b", "t2"), "codex-a");
  // Another session of that process is not it.
  r.session("codex-b", "t3");
  assert.equal(r.link.replaces("codex-b", "t3"), undefined);
});

test("a gone without replaced_by, or replaced in the same process, replaces nothing", () => {
  const r = rig();
  r.session("codex-a", "t1");
  r.session("codex-b", "t2");
  r.gone("codex-a", "t1");
  assert.equal(r.link.replaces("codex-b", "t2"), undefined);
  // pi's /new: the same process, whose chat follows already.
  r.session("pi-a", "s1");
  r.session("pi-a", "s2");
  r.gone("pi-a", "s1", { instance: "pi-a", session: "s2" });
  assert.equal(r.link.replaces("pi-a", "s2"), undefined);
});

const HOST_KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const hostKey = Buffer.from(HOST_KEY, "base64");
const announced = (instanceId: string, sessionId: string, cwd = "/src/app") => ({ session: { hostKey: HOST_KEY, sessionId, instanceId }, hostLabel: "laptop", announcement: { cwd, hostname: "laptop.local", extensionVersion: "0.9.0" } });

test("the Client gives the replacing session's view `replaces`, the ended one's view ID, kept as it is announced again", () => {
  const views = new Map<string, SessionView>();
  const client = new Client({ send: () => true, onEvent: (e) => (e.type === "session" ? views.set(e.session.id, e.session) : undefined), newId: () => "id" });
  client.onState({ state: "ready" });
  client.onFrame(frameIn({ sessionList: { sessions: [announced("codex-a", "t1"), announced("codex-b", "t2")] } }));
  const was = "0101010101010101-codex-a";
  const now = "0101010101010101-codex-b";
  assert.equal(views.get(now)?.replaces, undefined);

  client.setReplaces(hostKey, "codex-b", "t2", "codex-a");
  assert.equal(views.get(now)?.replaces, was);
  // Announced again (its cwd changed): still the one it replaces.
  client.onFrame(frameIn({ sessionUpdated: { entry: announced("codex-b", "t2", "/src/other") } }));
  assert.equal(views.get(now)?.cwd, "/src/other");
  assert.equal(views.get(now)?.replaces, was);
  // Not for another session of that process.
  client.setReplaces(hostKey, "codex-b", "t9", "codex-a");
  assert.equal(views.get(now)?.replaces, was);
  // Told none: gone from the view.
  client.setReplaces(hostKey, "codex-b", "t2", undefined);
  assert.equal(views.get(now)?.replaces, undefined);
  // The same process replaces nothing.
  client.setReplaces(hostKey, "codex-b", "t2", "codex-b");
  assert.equal(views.get(now)?.replaces, undefined);
});

test("an action asked of a session that ended goes to the one in its place (a rename opened before an Antigravity /clear); a prompt does not", async () => {
  const sent: { body: { case?: string; value?: unknown } }[] = [];
  const client = new Client({ send: (f) => (sent.push(f as never), true), onEvent: () => {}, newId: () => "id" });
  client.onState({ state: "ready" });
  client.onFrame(frameIn({ sessionList: { sessions: [announced("agy-a", "c1"), announced("agy-b", "c2")] } }));
  client.setReplaces(hostKey, "agy-b", "c2", "agy-a");
  client.onFrame(frameIn({ sessionEnded: { session: { hostKey: HOST_KEY, sessionId: "c1", instanceId: "agy-a" } } }));
  const was = "0101010101010101-agy-a";
  const to = () => JSON.stringify(sent.at(-1)?.body.value, (_k, v) => (typeof v === "bigint" || v instanceof Uint8Array ? undefined : v));
  sent.splice(0);
  void client.ask(was, { case: "rename", value: { requestId: "r1", name: "worms" } });
  assert.equal(sent.length, 1);
  assert.match(to(), /"instanceId":"agy-b"/);
  assert.match(to(), /"sessionId":"c2"/);
  sent.splice(0);
  const r = await client.ask(was, { case: "prompt", value: { requestId: "p1", text: "hi" } });
  assert.equal(sent.length, 0);
  assert.equal(r.body.case === "error" && r.body.value.message, "the session has ended");
});
