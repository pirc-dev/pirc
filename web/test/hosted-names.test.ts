// The names a browser keeps (web/core/hosted/sessions.ts): after a reload,
// the names kept with the highest ordering show at once, and a copy the
// relay gives that does not open, as the same ordering again or an older
// one would not, leaves them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import type { Frame as V1Frame } from "@pirc/protocol";
import { FrameSchema } from "@pirc/protocol/v1alpha2";

import { boxSecrets } from "../../e2e/test/make.ts";
import { accountId, alice, computer, phone, version } from "../../extension/test/account-fixture.ts";
import { HostedSessions } from "../core/hosted/sessions.ts";

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

test("after a reload the names kept show, and a copy that does not open leaves them", async () => {
  const e2e = await loadE2e();
  const noise = await loadNoise();
  const bytes = version(2n, [phone, computer, alice]);
  const r = e2e.checkList({ bytes, phoneKey: phone.signingKey, mode: "later", accountId, highest: 0n });
  assert.equal(r.result, "accepted");
  const body = r.result === "accepted" ? r.list : undefined!;
  const secrets = boxSecrets("alice");
  const kept = { ordering: 1000n, names: { [hex(computer.signingKey)]: "Desk" } };
  const sets: bigint[] = [];
  const toClient: V1Frame[] = [];
  const sessions = new HostedSessions({
    e2e,
    noise,
    list: {
      accountId,
      phoneKey: phone.signingKey,
      newest: () => ({ counter: 2n, bytes, body }),
      listed: () => true,
      take: async () => "old",
    },
    channelKey: noise.staticKey(secrets.channel),
    boxSecret: secrets.box,
    sendRelay: () => true,
    toClient: (f) => toClient.push(f),
    relayState: () => {},
    seen: { get: async () => kept, set: async (o) => void sets.push(o) },
  });
  try {
    sessions.onFrame(create(FrameSchema, { body: { case: "devices", value: { devices: [], names: new Uint8Array(80) } } }));
    let label: string | undefined;
    for (let i = 0; i < 100 && label === undefined; i++) {
      await new Promise((res) => setTimeout(res, 10));
      const keys = toClient.findLast((f) => f.body.case === "keys");
      if (keys?.body.case === "keys") label = keys.body.value.keys.find((k) => hex(k.publicKey) === hex(computer.signingKey))?.label;
    }
    assert.equal(label, "Desk");
    assert.deepEqual(sets, []);
  } finally {
    sessions.dispose();
  }
});
