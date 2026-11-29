// What a joined browser does with a version of the account's list from
// the relay (docs/e2e.md, section 3), apart from its storage so that Node
// tests it: checked against the account's phone, taken only if newer, and
// another version under the counter held, signed by the phone too, a
// conflict. No DOM and no I/O.
import { ROLE_CLIENT, type DeviceKeys, type E2e } from "@pirc/e2e";
import type { ListBody } from "@pirc/protocol/v1alpha2";

export type Offered =
  | { result: "newer"; counter: bigint; body: ListBody }
  | { result: "old" }
  | { result: "conflict"; counter: bigint }
  | { result: "refused"; reason: string }
  | { result: "gone" };

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export interface HeldList {
  accountId: Uint8Array;
  phoneKey: Uint8Array;
  list: { counter: bigint; bytes: Uint8Array };
}

export function decide(e2e: E2e, held: HeldList, bytes: Uint8Array): Exclude<Offered, { result: "gone" }> {
  const { accountId, phoneKey } = held;
  const r = e2e.checkList({ bytes, phoneKey, mode: "later", accountId, highest: held.list.counter });
  if (r.result === "refused" || r.result === "unsupported") return { result: "refused", reason: `${r.result} (${r.reason})` };
  if (r.result === "old") {
    if (r.counter === held.list.counter && !sameBytes(bytes, held.list.bytes)) return { result: "conflict", counter: r.counter };
    return { result: "old" };
  }
  return { result: "newer", counter: r.counter, body: r.list };
}

/** Whether `list` holds this browser, its keys and role exactly. */
export function listsSelf(list: ListBody, self: DeviceKeys): boolean {
  return list.devices.some((d) => d.role === ROLE_CLIENT && sameBytes(d.signingKey, self.signingKey) && sameBytes(d.channelKey, self.channelKey) && sameBytes(d.boxKey, self.boxKey));
}
