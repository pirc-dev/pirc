// What a joined browser does with a version of the account's list from
// the relay (docs/e2e.md, section 3), apart from its storage so that Node
// tests it: checked against the account's phone and taken only if newer;
// a version that leaves this browser out ends it as removed, and another
// version under the counter held, signed by the phone too, as a conflict.
// The list held is looked at too, so that a removal stored once is never
// missed. No DOM and no I/O.
import { fromBinary } from "@bufbuild/protobuf";
import { ROLE_CLIENT, type DeviceKeys, type E2e } from "@pirc/e2e";
import { ListBodySchema, type ListBody } from "@pirc/protocol/v1alpha2";

export type Ended = "removed" | "conflict";

export type Decision =
  | { result: "newer"; counter: bigint; bytes: Uint8Array; body: ListBody }
  | { result: "old" }
  | { result: "ended"; ended: Ended; counter: bigint; bytes: Uint8Array }
  | { result: "refused"; reason: string };

export const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export interface HeldList {
  accountId: Uint8Array;
  phoneKey: Uint8Array;
  list: { counter: bigint; bytes: Uint8Array };
  self: DeviceKeys;
}

/** Whether `list` holds this browser, its keys and role exactly. */
export function listsSelf(list: ListBody, self: DeviceKeys): boolean {
  return list.devices.some((d) => d.role === ROLE_CLIENT && sameBytes(d.signingKey, self.signingKey) && sameBytes(d.channelKey, self.channelKey) && sameBytes(d.boxKey, self.boxKey));
}

/** Whether a version already checked, as signed (the signature, then the body), holds this browser. */
export function holdsSelf(bytes: Uint8Array, self: DeviceKeys): boolean {
  try {
    return listsSelf(fromBinary(ListBodySchema, bytes.subarray(64)), self);
  } catch {
    return false;
  }
}

export function decide(e2e: E2e, held: HeldList, bytes: Uint8Array): Decision {
  const { accountId, phoneKey, list } = held;
  const r = e2e.checkList({ bytes, phoneKey, mode: "later", accountId, highest: list.counter });
  if (r.result === "refused" || r.result === "unsupported") return { result: "refused", reason: `${r.result} (${r.reason})` };
  if (r.result === "old") {
    if (r.counter === list.counter && !sameBytes(bytes, list.bytes)) return { result: "ended", ended: "conflict", counter: list.counter, bytes: list.bytes };
    if (!holdsSelf(list.bytes, held.self)) return { result: "ended", ended: "removed", counter: list.counter, bytes: list.bytes };
    return { result: "old" };
  }
  const copy = bytes.slice();
  if (!listsSelf(r.list, held.self)) return { result: "ended", ended: "removed", counter: r.counter, bytes: copy };
  return { result: "newer", counter: r.counter, bytes: copy, body: r.list };
}
