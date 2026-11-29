// What a joined browser does with a version of the list from the relay
// (web/page/src/hosted/offer.ts): it takes only a newer one signed by the
// account's phone, keeps its own against an older one or a replay, ends as
// removed on a version without it (or when the version it holds already
// lacks it), and as a conflict on another version under its own counter.
import assert from "node:assert/strict";
import { test } from "node:test";

import { load, ROLE_COMPUTER } from "@pirc/e2e";

import { seed } from "../../e2e/test/make.ts";
import { accountId, alice, bob, computer, phone, v1, version } from "../../extension/test/account-fixture.ts";
import { decide, holdsSelf } from "../page/src/hosted/offer.ts";

const e2e = await load();
// This browser is alice.
const v2 = version(2n, [phone, alice]);
const v3 = version(3n, [phone, alice, computer], undefined, v2);
const held = (counter: bigint, bytes: Uint8Array) => ({ accountId, phoneKey: phone.signingKey, list: { counter, bytes }, self: alice });

test("a newer version signed by the phone, holding this browser, is taken", () => {
  const r = decide(e2e, held(2n, v2), v3);
  assert.equal(r.result, "newer");
  assert.ok(r.result === "newer" && r.counter === 3n && r.bytes.length === v3.length);
});

test("an older version, or the one held again, changes nothing", () => {
  assert.deepEqual(decide(e2e, held(3n, v3), v2), { result: "old" });
  assert.deepEqual(decide(e2e, held(3n, v3), v3), { result: "old" });
  assert.equal(decide(e2e, held(2n, v2), v1).result, "refused");
});

test("a newer version without this browser ends it as removed, the version kept", () => {
  const v4 = version(4n, [phone, bob], undefined, v3);
  const r = decide(e2e, held(3n, v3), v4);
  assert.equal(r.result, "ended");
  assert.ok(r.result === "ended" && r.ended === "removed" && r.counter === 4n);
});

test("a version held that already lacks this browser ends it as removed when any version arrives", () => {
  const v4 = version(4n, [phone, bob], undefined, v3);
  assert.ok(!holdsSelf(v4, alice));
  assert.ok(holdsSelf(v3, alice));
  const r = decide(e2e, held(4n, v4), v4);
  assert.ok(r.result === "ended" && r.ended === "removed");
});

test("this browser listed as a computer is not this browser", () => {
  const v4 = version(4n, [phone, { ...alice, role: ROLE_COMPUTER, readOnlyKey: new Uint8Array(0), notificationKey: new Uint8Array(0) }], undefined, v3);
  const r = decide(e2e, held(3n, v3), v4);
  assert.ok(r.result === "ended" && r.ended === "removed");
});

test("another version under the counter held, signed by the phone, is a conflict", () => {
  const other = version(3n, [phone, alice, bob], undefined, v2);
  const r = decide(e2e, held(3n, v3), other);
  assert.ok(r.result === "ended" && r.ended === "conflict");
});

test("a version not signed by the account's phone is refused", () => {
  const forged = version(4n, [phone, alice, bob], seed("someone else"), v3);
  assert.equal(decide(e2e, held(3n, v3), forged).result, "refused");
});
