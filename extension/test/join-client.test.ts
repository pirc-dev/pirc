// The new device's side of a join (relay-client/join.ts) for a client: a
// browser, its keys in WebCrypto, joined by the test phone (join-phone.ts)
// over the Go relay; and each role refused where the list holds the other.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";

import { ROLE_CLIENT, ROLE_COMPUTER, type DeviceKeys } from "@pirc/e2e";
import { webCryptoStaticKey } from "@pirc/e2e/noise";
import { fromBinary } from "@bufbuild/protobuf";
import { FrameSchema } from "@pirc/protocol/v1alpha2";
import type { OpenSocket } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";
import { DeviceJoin } from "@pirc/relay-client/join";

import { device as keysOf } from "../../e2e/test/make.ts";
import { accountId, phone, version } from "./account-fixture.ts";
import { computerJoin, e2e, nextCounter, noise, phoneJoins, relay, running } from "./join-phone.ts";

// A browser's keys as a page holds them: signing and channel keys in
// WebCrypto, their private halves not exportable.
async function browserJoin(open: OpenSocket = wsSocket) {
  const subtle = globalThis.crypto.subtle;
  const signing = (await subtle.generateKey({ name: "Ed25519" }, false, ["sign", "verify"])) as CryptoKeyPair;
  const channel = (await subtle.generateKey({ name: "X25519" }, false, ["deriveBits"])) as CryptoKeyPair;
  const staticKey = await webCryptoStaticKey(channel);
  const self: DeviceKeys = {
    role: ROLE_CLIENT,
    signingKey: new Uint8Array(await subtle.exportKey("raw", signing.publicKey)),
    channelKey: staticKey.publicKey,
    boxKey: keysOf("browser", ROLE_CLIENT, false).boxKey,
    readOnlyKey: new Uint8Array(0),
    notificationKey: new Uint8Array(0),
  };
  const sign = async (m: Uint8Array) => new Uint8Array(await subtle.sign("Ed25519", signing.privateKey, m as Uint8Array<ArrayBuffer>));
  const j = new DeviceJoin({ origin: relay.origin, e2e, noise, open, random: (n) => new Uint8Array(randomBytes(n)), log: () => {}, self, staticKey, sign });
  running.push({ stop: () => j.cancel() });
  return { j, self };
}

// The version the relay holds, and the next built on it, adding c.
let held: Uint8Array | undefined;
const adding = (c: DeviceKeys) => (held = version(nextCounter(), [phone, c], undefined, held));

test("a browser joins as a client: its keys in WebCrypto, the list holding it as a client", async () => {
  const { j, self } = await browserJoin();
  const done = j.start();
  const offered = await phoneJoins(j.text, { role: ROLE_CLIENT, list: adding });
  assert.deepEqual(offered, self);
  const joined = await done;
  assert.deepEqual(joined.accountId, accountId);
  assert.deepEqual(joined.phoneKey, phone.signingKey);
  assert.equal(joined.phoneName, "Pixel 9");
});

// A socket that loses the connection once, at a step: the step that came
// in (lose "in"), or the one going out (lose "out"), goes with it, as when
// the page is put in the background on a phone.
function losingOnce(lose: "in" | "out"): OpenSocket {
  let lost = false;
  const isStep = (d: Uint8Array) => fromBinary(FrameSchema, d).body.case === "joinMessage";
  return (url, on) => {
    let s: ReturnType<OpenSocket>;
    const drop = () => {
      lost = true;
      s.close();
      setTimeout(() => on.close(1006, ""), 10);
    };
    s = wsSocket(url, {
      ...on,
      message: (d) => {
        if (!lost && lose === "in" && isStep(d)) return drop();
        on.message(d);
      },
    });
    return {
      ...s,
      send: (d) => {
        if (!lost && lose === "out" && isStep(d)) return drop();
        s.send(d);
      },
      get bufferedAmount() {
        return s.bufferedAmount;
      },
    };
  };
}

for (const lose of ["in", "out"] as const) {
  test(`a browser joins though its connection goes with a step ${lose === "in" ? "coming in" : "going out"}: back in the join, the step is sent again`, async () => {
    const { j, self } = await browserJoin(losingOnce(lose));
    const done = j.start();
    const offered = await phoneJoins(j.text, { role: ROLE_CLIENT, list: adding });
    assert.deepEqual(offered, self);
    assert.deepEqual((await done).accountId, accountId);
  });
}

test("refused: a browser listed as a computer, a computer listed as a client", async () => {
  const b = await browserJoin();
  const done = b.j.start().then(
    () => assert.fail("the browser joined as a computer"),
    (e: Error) => assert.match(e.message, /refused \(self\)/),
  );
  await phoneJoins(b.j.text, { role: ROLE_CLIENT, publish: false, list: (c) => version(nextCounter(), [phone, { ...c, role: ROLE_COMPUTER }]) });
  await done;

  const cj = computerJoin();
  const settled = cj.start().then(
    () => assert.fail("the computer joined as a client"),
    (e: Error) => assert.match(e.message, /refused \(self\)/),
  );
  await phoneJoins(cj.text, { publish: false, list: (c) => version(nextCounter(), [phone, { ...c, role: ROLE_CLIENT }]) });
  await settled;
});
