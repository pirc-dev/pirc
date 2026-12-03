// The channels a browser opens (web/core/hosted/sessions.ts): none for the
// list, which the sealed announcements fill; one for a request, while a
// slot is free; and one at once for the session the page shows, which
// takes the slot of the channel used longest ago.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { FrameSchema as V1FrameSchema, hex, SessionAnnouncementSchema, SessionMessageSchema, type Frame as V1Frame } from "@pirc/protocol";
import { FrameSchema, WelcomeSchema, type Frame } from "@pirc/protocol/v1alpha2";
import { MAX_CLIENT_CHANNELS } from "@pirc/relay-client/channel";

import { boxSecrets } from "../../e2e/test/make.ts";
import { accountId, alice, computer, computerSecrets, phone, version } from "../../extension/test/account-fixture.ts";
import { HostedSessions } from "../core/hosted/sessions.ts";

const utf8 = new TextEncoder();

test("channels open for requests and the viewed session, never more than the cap", async () => {
  const e2e = await loadE2e();
  const noise = await loadNoise();
  const bytes = version(2n, [phone, computer, alice]);
  const r = e2e.checkList({ bytes, phoneKey: phone.signingKey, mode: "later", accountId, highest: 0n });
  assert.equal(r.result, "accepted");
  const body = r.result === "accepted" ? r.list : undefined!;
  const secrets = boxSecrets("alice");
  const sent: Frame[] = [];
  const resynced: string[] = [];
  const toClient: V1Frame[] = [];
  const sessions = new HostedSessions({
    e2e,
    noise,
    list: { accountId, phoneKey: phone.signingKey, newest: () => ({ counter: 2n, bytes, body }), listed: () => true, take: async () => "old" },
    channelKey: noise.staticKey(secrets.channel),
    boxSecret: secrets.box,
    sendRelay: (f) => (sent.push(f), true),
    toClient: (f: V1Frame) => toClient.push(f),
    relayState: () => {},
    resync: (ref) => resynced.push(ref.instanceId),
  });
  const opens = () => sent.flatMap((f) => (f.body.case === "openChannel" ? [f.body.value] : []));
  const closes = () => sent.flatMap((f) => (f.body.case === "closeChannel" ? [f.body.value] : []));
  try {
    sessions.onState({ kind: "ready", welcome: create(WelcomeSchema, { listCounter: 2n }) });
    await new Promise((res) => setTimeout(res, 10));
    // More processes than the cap, each with a session.
    const n = MAX_CLIENT_CHANNELS + 4;
    const refs = Array.from({ length: n }, (_, i) => ({ hostKey: computer.signingKey, sessionId: `s${i}`, instanceId: `i${i}` }));
    const entries = refs.map((ref, i) => {
      const sealed = e2e.seal({
        list: { counter: 2n, devices: body.devices },
        boxSecretKey: computerSecrets.box,
        slot: { accountId, computerKey: computer.signingKey, sessionId: utf8.encode(ref.sessionId), kind: "announcement" },
        ordering: BigInt(i + 1),
        body: {
          sessionName: `n${i}`,
          folder: "/f",
          model: "M",
          computerName: "c",
          notice: "",
          details: toBinary(SessionAnnouncementSchema, create(SessionAnnouncementSchema, { model: { provider: "zai", id: "m", name: "M" }, launcher: i === 0 ? "pi" : "" })),
        },
      });
      const copy = sealed.copies.find((c) => hex(c.recipientKey) === hex(alice.boxKey));
      assert.ok(copy);
      return { session: ref, sealed: copy.sealed };
    });
    sessions.onFrame(create(FrameSchema, { body: { case: "sessionList", value: { sessions: entries } } }));
    assert.equal(opens().length, 0, "the list opens no channel");
    // Each shows the model's provider, and the launcher, from its details.
    const list = toClient.find((f) => f.body.case === "sessionList");
    assert.ok(list?.body.case === "sessionList");
    const first = fromBinary(SessionAnnouncementSchema, list.body.value.sessions[0]!.payload);
    assert.equal(first.model?.provider, "zai");
    assert.equal(first.launcher, "pi");
    assert.equal(first.cwd, "/f");

    // A request to each: as many channels as the cap, the rest wait.
    for (const ref of refs) {
      sessions.fromClient(create(V1FrameSchema, { body: { case: "routed", value: { session: { ...ref }, payload: new Uint8Array([1]) } } }));
      await new Promise((res) => setTimeout(res, 2));
    }
    assert.equal(opens().length, MAX_CLIENT_CHANNELS);
    opens().forEach((o, i) => sessions.onFrame(create(FrameSchema, { body: { case: "channelOpened", value: { requestId: o.requestId, channelId: BigInt(i + 1) } } })));

    // The page shows the last one: the channel used longest ago goes for it.
    const last = refs[n - 1]!;
    sessions.view(`${hex(computer.signingKey).slice(0, 16)}-${last.instanceId}`);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(opens().length, MAX_CLIENT_CHANNELS + 1);
    assert.equal(opens().at(-1)!.instanceId, last.instanceId);
    assert.deepEqual(closes().map((c) => c.channelId), [1n]);
    // Viewed again, nothing more opens.
    sessions.view(`${hex(computer.signingKey).slice(0, 16)}-${last.instanceId}`);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(opens().length, MAX_CLIENT_CHANNELS + 1);
    assert.deepEqual(resynced, []);

    // A prompt to a process still waiting takes a slot at once too, as a
    // new agent asked of a launcher does; the histories asked above waited.
    const waiting = refs[n - 2]!;
    const prompt = toBinary(SessionMessageSchema, create(SessionMessageSchema, { body: { case: "prompt", value: { requestId: "r", text: "hi" } } }));
    sessions.fromClient(create(V1FrameSchema, { body: { case: "routed", value: { session: { ...waiting }, payload: prompt } } }));
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(opens().length, MAX_CLIENT_CHANNELS + 2);
    assert.equal(opens().at(-1)!.instanceId, waiting.instanceId);
    assert.equal(closes().length, 2);
  } finally {
    sessions.dispose();
  }
});
