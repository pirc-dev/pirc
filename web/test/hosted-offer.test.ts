// What a joined browser does with a version of the list from the relay
// (web/page/src/hosted/offer.ts): it takes only a newer one signed by the
// account's phone, keeps its own against an older one or a replay, calls
// another version under its own counter a conflict, and tells whether a
// version still holds it.
import assert from "node:assert/strict";
import { test } from "node:test";

import { load, ROLE_CLIENT, ROLE_COMPUTER } from "@pirc/e2e";

import { accountId, alice, bob, computer, phone, v1, version } from "../../extension/test/account-fixture.ts";
import { seed } from "../../e2e/test/make.ts";
import { decide, listsSelf } from "../page/src/hosted/offer.ts";

const e2e = await load();
const v2 = version(2n, [phone, alice]);
const v3 = version(3n, [phone, alice, computer], undefined, v2);
const held = (counter: bigint, bytes: Uint8Array) => ({ accountId, phoneKey: phone.signingKey, list: { counter, bytes } });

test("a newer version signed by the phone is taken", () => {
  const r = decide(e2e, held(2n, v2), v3);
  assert.equal(r.result, "newer");
  assert.equal(r.result === "newer" && r.counter, 3n);
  assert.ok(r.result === "newer" && listsSelf(r.body, alice));
});

test("an older version, or the one held again, changes nothing", () => {
  assert.deepEqual(decide(e2e, held(3n, v3), v2), { result: "old" });
  assert.deepEqual(decide(e2e, held(3n, v3), v3), { result: "old" });
  assert.equal(decide(e2e, held(2n, v2), v1).result, "refused");
});

test("another version under the counter held, signed by the phone, is a conflict", () => {
  const other = version(3n, [phone, alice, bob], undefined, v2);
  assert.deepEqual(decide(e2e, held(3n, v3), other), { result: "conflict", counter: 3n });
});

test("a version not signed by the account's phone is refused", () => {
  const forged = version(4n, [phone, alice, bob], seed("someone else"), v3);
  assert.equal(decide(e2e, held(3n, v3), forged).result, "refused");
});

test("a version without this browser, or with it as a computer, does not hold it", () => {
  const r = decide(e2e, held(2n, v2), version(3n, [phone, bob], undefined, v2));
  assert.ok(r.result === "newer" && !listsSelf(r.body, alice));
  assert.ok(!listsSelf({ ...r, devices: [{ ...alice, role: ROLE_COMPUTER }] } as never, { ...alice, role: ROLE_CLIENT }));
});
