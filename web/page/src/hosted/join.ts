// Joining a browser to an account (docs/e2e.md, section 6): new keys, a
// code shown as a QR code and its text for the account's phone to scan,
// and, once the phone approves, the keys and the account written in one
// record. Nothing is stored before then, so a join that fails or is left
// leaves nothing behind.
import type { E2e } from "@pirc/e2e";
import type { Noise } from "@pirc/e2e/noise";
import { browserSocket, type OpenSocket } from "@pirc/relay-client/hosted";
import { DeviceJoin } from "@pirc/relay-client/join";

import { makeKeys, secretOf, signWith, writeJoined, type Held } from "./store.ts";

export interface BrowserJoin {
  /** The text the QR code holds, and shown under it. */
  text: string;
  /** The account, once the phone approved and the record is written. */
  done: Promise<Held>;
  cancel(): void;
}

export interface JoinOptions {
  origin: string;
  e2e: E2e;
  noise: Noise;
  open?: OpenSocket;
  onPaired?(): void;
  log?(msg: string): void;
}

export async function startJoin(o: JoinOptions): Promise<BrowserJoin> {
  const keys = await makeKeys();
  const secret = await secretOf(keys, "channel");
  const staticKey = o.noise.staticKey(secret);
  secret.fill(0);
  const j = new DeviceJoin({
    origin: o.origin,
    e2e: o.e2e,
    noise: o.noise,
    open: o.open ?? browserSocket,
    random: (n) => globalThis.crypto.getRandomValues(new Uint8Array(n)),
    log: o.log ?? (() => {}),
    self: keys.self,
    staticKey,
    sign: (m) => signWith(keys, m),
    onPaired: o.onPaired,
  });
  const done = j.start().finally(() => staticKey.dispose()).then(async (joined) => {
    const newest = joined.lists[joined.lists.length - 1];
    const held: Held = {
      keys,
      account: { origin: o.origin, accountId: joined.accountId, phoneKey: joined.phoneKey, phoneName: joined.phoneName, joinedAt: Date.now() },
      list: { counter: newest.counter, bytes: newest.bytes.slice() },
    };
    await writeJoined(held);
    return held;
  });
  // A join cancelled before anyone waits on it is not an error to report.
  done.catch(() => {});
  return { text: j.text, done, cancel: () => j.cancel() };
}
