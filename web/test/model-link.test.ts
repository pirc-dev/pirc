// The web's v2 link (web/core/hosted/model.ts) paging older items for a
// history, against frames as pircd sends them: a page asked for before a
// snapshot cut the list is not taken (channel.proto, OlderPage), and the
// history asks again from the list as it is now.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionMessageSchema, type SessionMessage } from "@pirc/protocol";
import { ClientFrameSchema, HostFrameSchema, type ClientFrame } from "@pirc/protocol/v2";
import type { ClientChannel } from "@pirc/relay-client/channel";
import { SessionFrameSchema, type SessionFrame } from "@pirc/protocol/v1alpha2";

import { ModelLink } from "../core/hosted/model.ts";

type Init = Parameters<typeof create<typeof HostFrameSchema>>[1];
const item = (id: string, order: number) => ({ id, order: BigInt(order), kind: { case: "agent" as const, value: { blocks: [{ kind: 1, text: id }], stopReason: 1 } } });

test("a page of older items asked for before a snapshot is not taken; the history asks again from the new list", async () => {
  const sent: ClientFrame[] = [];
  const frames: SessionFrame[] = [];
  const channel = { sendV2: (b: Uint8Array) => (sent.push(fromBinary(ClientFrameSchema, b)), true), close: () => {} } as unknown as ClientChannel;
  const link = new ModelLink({ channel, frame: (f) => frames.push(create(SessionFrameSchema, f)) });
  const host = (f: Init) => link.receive(toBinary(HostFrameSchema, create(HostFrameSchema, f)));
  const ref = { instance: "pi-a", session: "s1" };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const last = () => sent.at(-1)!.body;
  const sendOf = (b: ClientFrame["body"]) => (b.case === "send" ? b.value : assert.fail(`not a send: ${b.case}`));

  link.start();
  host({ body: { case: "session", value: { ref, info: { title: "one" } } } });
  link.watch("pi-a", "s1");
  host({ body: { case: "snapshot", value: { ref, epoch: "e1", seq: 1n, state: { run: "r1", moreBefore: true, floorOrder: 10n, items: [item("i10", 10), item("i11", 11)] } } } });

  const m = create(SessionMessageSchema, { body: { case: "historyRequest", value: { requestId: "h1", limit: 0 } } });
  assert.ok(link.sendSession("pi-a", "s1", toBinary(SessionMessageSchema, m)));
  await tick();
  const first = sendOf(last());
  assert.equal(first.body.case, "older");
  assert.equal(first.body.value.beforeOrder, 10n);

  // A snapshot cuts the list before the page comes: from 20 now.
  host({ body: { case: "snapshot", value: { ref, epoch: "e1", seq: 2n, state: { run: "r1", moreBefore: true, floorOrder: 20n, items: [item("i20", 20)] } } } });
  host({ body: { case: "reply", value: { clientSeq: first.clientSeq, result: { case: "older", value: { run: "r1", beforeOrder: 10n, items: [item("i5", 5)] } } } } });
  await tick();
  const again = sendOf(last());
  assert.notEqual(again.clientSeq, first.clientSeq, "asked again");
  assert.equal(again.body.case, "older");
  assert.equal(again.body.value.beforeOrder, 20n);

  // A page that does not end where it was asked from: not taken either.
  host({ body: { case: "reply", value: { clientSeq: again.clientSeq, result: { case: "older", value: { run: "r1", beforeOrder: 15n, items: [item("i14", 14)] } } } } });
  await tick();
  const third = sendOf(last());
  assert.notEqual(third.clientSeq, again.clientSeq);
  host({ body: { case: "reply", value: { clientSeq: third.clientSeq, result: { case: "older", value: { run: "r1", beforeOrder: 20n, items: [item("i12", 12), item("i13", 13)] } } } } });
  await tick();

  const answers = frames
    .filter((f) => f.body.case === "message")
    .map((f) => fromBinary(SessionMessageSchema, f.body.value as Uint8Array))
    .filter((x: SessionMessage) => x.body.case === "history");
  assert.equal(answers.length, 1);
  const ids = JSON.stringify(answers[0]!.body.value, (_k, v) => (typeof v === "bigint" ? String(v) : v));
  for (const gone of ["i5", "i10", "i11", "i14"]) assert.ok(!ids.includes(`"${gone}`) && !ids.includes(gone + '"'), `${gone} is not in the history: ${ids}`);
  for (const kept of ["i12", "i13", "i20"]) assert.ok(ids.includes(kept), `${kept} is in the history: ${ids}`);
});

test("a page not taken is not asked again when the list has nothing older now: the history is answered from it", async () => {
  const sent: ClientFrame[] = [];
  const frames: SessionFrame[] = [];
  const channel = { sendV2: (b: Uint8Array) => (sent.push(fromBinary(ClientFrameSchema, b)), true), close: () => {} } as unknown as ClientChannel;
  const link = new ModelLink({ channel, frame: (f) => frames.push(create(SessionFrameSchema, f)) });
  const host = (f: Init) => link.receive(toBinary(HostFrameSchema, create(HostFrameSchema, f)));
  const ref = { instance: "pi-a", session: "s1" };
  const tick = () => new Promise((r) => setTimeout(r, 0));
  link.start();
  host({ body: { case: "session", value: { ref, info: { title: "one" } } } });
  link.watch("pi-a", "s1");
  host({ body: { case: "snapshot", value: { ref, epoch: "e1", seq: 1n, state: { run: "r1", moreBefore: true, floorOrder: 10n, items: [item("i10", 10)] } } } });
  link.sendSession("pi-a", "s1", toBinary(SessionMessageSchema, create(SessionMessageSchema, { body: { case: "historyRequest", value: { requestId: "h1", limit: 0 } } })));
  await tick();
  const ask = sent.at(-1)!.body;
  assert.ok(ask.case === "send" && ask.value.body.case === "older");
  host({ body: { case: "snapshot", value: { ref, epoch: "e1", seq: 2n, state: { run: "r1", items: [item("i1", 1), item("i2", 2)] } } } });
  const asks = sent.length;
  host({ body: { case: "reply", value: { clientSeq: ask.value.clientSeq, result: { case: "older", value: { run: "r1", beforeOrder: 10n, items: [item("i5", 5)] } } } } });
  await tick();
  assert.equal(sent.length, asks, "not asked again");
  const answers = frames.filter((f) => f.body.case === "message").map((f) => fromBinary(SessionMessageSchema, f.body.value as Uint8Array)).filter((x) => x.body.case === "history");
  assert.equal(answers.length, 1);
  const ids = JSON.stringify(answers[0]!.body.value, (_k, v) => (typeof v === "bigint" ? String(v) : v));
  assert.ok(ids.includes("i1") && ids.includes("i2") && !ids.includes("i5"), ids);
});
