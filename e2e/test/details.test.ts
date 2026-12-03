// An announcement's details (sealed.ts): with every field at its cap a copy
// still fits what the relay stores, and longer details are left out.
import assert from "node:assert/strict";
import { test } from "node:test";

import { CAPS, DETAILS_MAX_BYTES, load, ROLE_CLIENT, ROLE_COMPUTER } from "../index.ts";
import { boxSecrets, device } from "./make.ts";

// The relay's cap on a sealed copy (relay/internal/hosted, MaxSealedBytes).
const RELAY_SEALED_MAX = 8192;

test("an announcement with every field at its cap fits the relay's cap; longer details are left out", async () => {
  const e2e = await load();
  const computer = device("computer", ROLE_COMPUTER, false);
  const alice = device("alice", ROLE_CLIENT, false);
  const list = { counter: 2n, devices: [computer, alice] };
  const accountId = new Uint8Array(32).fill(7);
  const at = (n: number) => "é".repeat(n / 2);
  const seal = (sessionId: Uint8Array, details: Uint8Array, text: (n: number) => string) =>
    e2e.seal({
      list,
      boxSecretKey: boxSecrets("computer").box,
      slot: { accountId, computerKey: computer.signingKey, sessionId, kind: "announcement" },
      ordering: 1n,
      body: {
        sessionName: text(CAPS.announcement.sessionName),
        folder: text(CAPS.announcement.folder),
        model: text(CAPS.announcement.model),
        computerName: text(CAPS.announcement.computerName),
        notice: text(CAPS.announcement.notice),
        details,
      },
    });
  const full = seal(new Uint8Array(128).fill(97), new Uint8Array(DETAILS_MAX_BYTES).fill(1), at);
  assert.equal(full.copies.length, 1);
  assert.ok(full.copies[0]!.sealed.length <= RELAY_SEALED_MAX, `${full.copies[0]!.sealed.length} bytes`);

  const open = (sealed: Uint8Array, sessionId: Uint8Array) =>
    e2e.openAnnouncement({ sealed, slot: { accountId, computerKey: computer.signingKey, sessionId }, recipientSecretKey: boxSecrets("alice").box, list, highest: null, now: 10n ** 15n });
  const kept = seal(new Uint8Array([97]), new Uint8Array([1, 2, 3]), () => "x");
  const k = open(kept.copies[0]!.sealed, new Uint8Array([97]));
  assert.equal(k.result, "accepted");
  assert.deepEqual(k.result === "accepted" ? k.body.details : undefined, new Uint8Array([1, 2, 3]));

  const longer = seal(new Uint8Array([97]), new Uint8Array(DETAILS_MAX_BYTES + 1).fill(1), () => "x");
  const l = open(longer.copies[0]!.sealed, new Uint8Array([97]));
  assert.equal(l.result, "accepted");
  assert.equal(l.result === "accepted" ? l.body.details : "x", undefined);
});
