// A hosted account's devices for tests, against a test relay: the phone
// that signs it up, a client's connection, and a client's channel to a
// computer with the test client's end (channel-client.ts).
import { create } from "@bufbuild/protobuf";
import type { Noise } from "@pirc/e2e/noise";
import type { ErrorCode } from "@pirc/protocol";
import { FrameSchema, type Frame } from "@pirc/protocol/v1alpha2";
import { HostedConnection, type OpenSocket, type Signer } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";
import { signingPair } from "../../e2e/test/make.ts";

import { accountId, channelSecret, computer, v1 } from "./account-fixture.ts";
import { ChannelClient } from "./channel-client.ts";

export async function until<T>(what: string, find: () => T | undefined | false | null, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const got = find();
    if (got !== undefined && got !== false && got !== null) return got;
    if (Date.now() > deadline) throw new Error(`waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function signer(name: string): Signer {
  const p = signingPair(name);
  return { publicKey: p.publicKey, sign: async (m) => p.sign(m) };
}

export type Device = ReturnType<typeof device>;

/** A device's connection, every frame it gets kept; stopped by the caller. */
// `open` reaches the relay another way than its origin says (past a proxy in front of it).
export function device(origin: string, name: string, account = accountId, open: OpenSocket = wsSocket) {
  const frames: Frame[] = [];
  const conn = new HostedConnection({ origin, accountId: account, signer: signer(name), open, onFrame: (f) => frames.push(f), minBackoffMs: 50 });
  conn.start();
  return { conn, frames, ready: () => until(`${name} ready`, () => conn.current.kind === "ready") };
}

/** The phone signs the account up with version 1, then publishes `list`. */
export async function signUp(origin: string, list: Uint8Array, open?: OpenSocket): Promise<Device> {
  const p = device(origin, "phone", new Uint8Array(0), open);
  await p.ready();
  p.conn.send(create(FrameSchema, { body: { case: "signUp", value: { requestId: "s", attestation: { kind: { case: "test", value: new Uint8Array([1]) } }, list: v1 } } }));
  await until("signed up", () => p.frames.some((f) => f.body.case === "signedUp"));
  p.conn.switchAccount(accountId);
  await p.ready();
  p.conn.send(create(FrameSchema, { body: { case: "publishList", value: { requestId: "p2", list } } }));
  await until("the list published", () => p.frames.some((f) => f.body.case === "done"));
  return p;
}

/** A client's channel to the computer's instance, its list sent and answered. */
export async function channel(noise: Noise, d: Device, instanceId: string, list: Uint8Array, name = "alice") {
  let channelId = 0n;
  const client = new ChannelClient(noise, channelSecret(name), computer.channelKey, accountId, (m) =>
    d.conn.send(create(FrameSchema, { body: { case: "channelMessage", value: { channelId, message: m } } })),
  );
  const requestId = `o${Math.random()}`;
  d.conn.send(create(FrameSchema, { body: { case: "openChannel", value: { requestId, hostKey: computer.signingKey, instanceId, message: await client.message1() } } }));
  channelId = await until("ChannelOpened", () => {
    const f = d.frames.find((f) => (f.body.case === "channelOpened" && f.body.value.requestId === requestId) || (f.body.case === "error" && f.body.value.requestId === requestId));
    if (f?.body.case === "error") throw new Error(`the open was refused: ${f.body.value.message}`);
    return f?.body.case === "channelOpened" ? f.body.value.channelId : undefined;
  });
  let delivered = 0;
  const pump = async () => {
    const msgs = d.frames.filter((f) => f.body.case === "channelMessage" && f.body.value.channelId === channelId);
    for (; delivered < msgs.length; delivered++) await client.take((msgs[delivered].body.value as { message: Uint8Array }).message);
  };
  const wait = async <T>(what: string, find: () => T | undefined | false, ms = 10_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      await pump();
      const v = find();
      if (v !== undefined && v !== false) return v;
      if (Date.now() > deadline) throw new Error(`waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  await wait("message 2", () => delivered > 0);
  client.sendList(list);
  await wait("list state", () => client.frames.length > 0);
  const closed = () => d.frames.find((f) => f.body.case === "closeChannel" && f.body.value.channelId === channelId)?.body.value as { code: ErrorCode } | undefined;
  return { client, wait, pump, closed, id: () => channelId };
}
