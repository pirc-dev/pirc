// Every case in cases/v2alpha1/client-channel/: a client's channel to a
// computer (channel.ts ClientChannel), after the handshake and its list:
// the computer's frames in, the client saying v2's hello, and what the
// client was told and whether the channel ended. The app runs the same
// cases against hosted/channel.dart (app/test/client_channel_cases_test.dart).
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fromJson } from "@bufbuild/protobuf";
import { ChannelFrameSchema, type ChannelFrame } from "@pirc/protocol/v1alpha2";

import { ClientChannel } from "../channel.ts";

const dir = join(import.meta.dirname, "../../cases/v2alpha1/client-channel");

class Bare extends ClientChannel {
  protected override sendFrame(_f: ChannelFrame): boolean {
    return true;
  }
  feed(f: ChannelFrame): void {
    this.receiveFrame(f);
  }
}

for (const f of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
  const c = JSON.parse(readFileSync(join(dir, f), "utf8"));
  test(`client channel case ${f}: ${c.about}`, () => {
    const got: string[] = [];
    let closed = false;
    const ch = new Bare({
      noise: { ikInitiator: () => ({}) } as never, staticKey: {} as never, hostKey: new Uint8Array(32), hostChannelKey: new Uint8Array(32), instanceId: "i", accountId: new Uint8Array(16), list: new Uint8Array(0), send: () => true, openMs: 60_000,
      events: { listState: () => void got.push("listState"), session: (_c, s) => void got.push(`session ${s.sessionId}`), v2: () => void got.push("v2"), closed: () => void (closed = true) },
    });
    ch.phase = "waiting";
    c.steps.forEach((st: any, i: number) => {
      const at = `${f} step ${i}`;
      if (st.in) ch.feed(fromJson(ChannelFrameSchema, st.in));
      else if ("hello" in st) assert.equal(ch.sendV2(new Uint8Array(0)), st.hello, `${at}: hello`);
      else if (st.got) assert.deepEqual(got.splice(0), st.got, `${at}: got`);
      else if ("closed" in st) assert.equal(closed, st.closed, `${at}: closed`);
      else throw new Error(`${at}: unknown step`);
    });
    assert.deepEqual(got, [], `${f}: told the client what no check saw`);
  });
}
