// The web app's Client against a computer's host endpoint, end to end:
// two real pis with pircd on, the Go relay, and the Client with the hosted
// sessions (web/core/hosted/sessions.ts) as the browser. One channel, to
// pircd, carries both pis' sessions: the viewed one streams its reply, a
// prompt to the other is answered, and viewing that one shows its reply
// too, asked again once it is watched. Needs go, tmux and pi on PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { load as loadE2e } from "@pirc/e2e";
import { SessionCommandSchema } from "@pirc/protocol/v2";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ClientChannel } from "@pirc/relay-client/channel";
import { HostedConnection } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { boxSecrets } from "../../e2e/test/make.ts";
import { accountFolder, accountId, alice, computer, phone, v1, version } from "../../extension/test/account-fixture.ts";
import { signer, signUp, until } from "../../extension/test/hosted-kit.ts";
import { Harness, startHostedRelay, startPi } from "../../test/harness.ts";
import { Client } from "../core/client.ts";
import { HostedSessions } from "../core/hosted/sessions.ts";
import { UPLOADED } from "../core/api.ts";
import { joined, readFile } from "../core/files.ts";
import { upload } from "../core/upload.ts";

const tools = (() => {
  try {
    for (const [c, a] of [["pi", "--version"], ["tmux", "-V"], ["go", "version"]]) execFileSync(c!, [a!], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const h = new Harness();
after(() => h.close());

test("one channel to pircd carries two pis' sessions to the web app's Client", { skip: tools ? false : "needs go, tmux and pi" }, async () => {
  const e2e = await loadE2e();
  const noise = await loadNoise();
  const v2 = version(2n, [phone, computer, alice]);
  const relay = await startHostedRelay(h);
  const phoneDev = await signUp(relay.origin, v2);
  const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], relay.origin);
  const config = join(folder, "host.json");
  writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "web-pircd" }));
  const pi1 = await startPi(h, undefined, "", "pi1", [], { config });
  const pi2 = await startPi(h, undefined, "", "pi2", [], { config });

  const r = e2e.checkList({ bytes: v2, phoneKey: phone.signingKey, mode: "later", accountId, highest: 0n });
  assert.equal(r.result, "accepted");
  const body = r.result === "accepted" ? r.list : undefined!;
  const secrets = boxSecrets("alice");
  const opened: string[] = [];
  let sessions: HostedSessions | undefined = undefined;
  const conn = new HostedConnection({
    origin: relay.origin,
    accountId,
    signer: signer("alice"),
    listCounter: () => 2n,
    open: wsSocket,
    onFrame: (f) => sessions!.onFrame(f),
    onState: (s) => sessions!.onState(s),
    minBackoffMs: 50,
  });
  const client = new Client({ send: (f) => sessions!.fromClient(f), onEvent: () => {}, publicKey: alice.signingKey });
  sessions = new HostedSessions({
    e2e,
    noise,
    list: { accountId, phoneKey: phone.signingKey, newest: () => ({ counter: 2n, bytes: v2, body }), listed: () => true, take: async () => "old" },
    channelKey: noise.staticKey(secrets.channel),
    boxSecret: secrets.box,
    sendRelay: (f) => conn.send(f),
    toClient: (f) => client.onFrame(f),
    relayState: (s) => client.onState(s),
    resync: (ref) => client.resync(ref),
    channel: (o) => (opened.push(o.instanceId), new ClientChannel(o)),
  });
  conn.start();
  try {
    const [a, b] = await until(
      "both sessions",
      () => {
        const s = client.snapshot().sessions.filter((x) => x.cwd !== "");
        return s.length === 2 && s;
      },
      30_000,
    );
    sessions.view(a.id);
    const reply = await client.ask(a.id, { case: "prompt", value: { requestId: client.id(), text: "hello a" } });
    assert.equal(reply.body.case, "accepted", JSON.stringify(reply.body));
    await until("a's reply, streamed", () => client.chat(a.id)?.items.some((i) => i.kind === "assistant"), 30_000);

    // The other, not viewed: its prompt is answered through the same channel.
    const replyB = await client.ask(b.id, { case: "prompt", value: { requestId: client.id(), text: "hello b" } });
    assert.equal(replyB.body.case, "accepted", JSON.stringify(replyB.body));
    await until("pi2's model asked", () => pi2.modelRequests.length > 0 || pi1.modelRequests.length > 1, 30_000);
    assert.equal(new Set(opened).size, 1, `one channel, to pircd: ${opened.join(", ")}`);

    // Not watched, none of its turn's events come.
    await new Promise((res) => setTimeout(res, 3000));
    assert.ok(!client.chat(b.id)?.items.some((i) => i.kind === "assistant"), "no events of a session not watched");
    // Viewed, it is watched and catches up: the reply shows.
    sessions.view(b.id);
    await until("b's reply", () => client.chat(b.id)?.items.some((i) => i.kind === "assistant"), 30_000);
    assert.ok(client.chat(b.id)!.items.some((i) => i.kind === "user" && JSON.stringify(i).includes("hello b")));
    assert.equal(new Set(opened).size, 1);

    // A file sent ahead as Upload parts (core/upload.ts), several at once,
    // then a prompt naming it by its ref: the agent gets it whole.
    const ref = client.refOf(a.id)!;
    const link = sessions.modelOf(ref)!;
    const size = 3 * 1024 * 1024 + 17;
    const bytes = Uint8Array.from({ length: size }, (_, i) => (i * 7) % 256);
    const upRef = "0123456789abcdef0123456789abcdef";
    const helds: number[] = [];
    const up = await upload(
      { ref: upRef, name: "big.bin", mediaType: "application/octet-stream", size, read: async (at, end) => bytes.slice(at, end) },
      {
        send: async (part) => {
          const r = await link.command(ref.instanceId, ref.sessionId, create(SessionCommandSchema, { body: { case: "upload", value: part } }));
          return r.body.case === "rejection" ? { ok: false, code: r.body.value.code, message: r.body.value.message } : { ok: true };
        },
        online: async () => {},
        held: (n) => helds.push(n),
      },
    );
    assert.deepEqual(up, { ok: true });
    assert.equal(helds.at(-1), size);
    // Either pi may be a's.
    const asked = () => [...pi1.modelRequests, ...pi2.modelRequests];
    const withFile = await client.ask(a.id, { case: "prompt", value: { requestId: client.id(), text: "read the file", attachments: [{ id: `${UPLOADED}${upRef}`, name: "big.bin", mimeType: "application/octet-stream", size: BigInt(size) }] } });
    assert.equal(withFile.body.case, "accepted", JSON.stringify(withFile.body));
    await until("the prompt with the file reaches the model", () => JSON.stringify(asked()).includes("big.bin"), 30_000);

    // A link to a file on the computer: pircd reads it, pieces several at
    // once through the channel (core/files.ts), whole.
    const onDisk = join(mkdtempSync(join(tmpdir(), "pirc-linked-")), "linked.bin");
    writeFileSync(onDisk, bytes);
    const read = await readFile(async (offset) => {
      const r = await link.command(ref.instanceId, ref.sessionId, create(SessionCommandSchema, { body: { case: "detail", value: { ref: onDisk, part: 6, offset: BigInt(offset) } } }));
      if (r.body.case === "rejection") return { ok: false, code: r.body.value.code, message: r.body.value.message };
      assert.equal(r.body.case, "detail");
      const d = r.body.value as { data: Uint8Array; size: bigint; mediaType: string; more: boolean; modifiedAt: bigint };
      assert.ok(d.modifiedAt > 0n, "the file's time comes with each piece");
      return { ok: true, data: d.data, size: Number(d.size), mediaType: d.mediaType, more: d.more, modifiedAt: Number(d.modifiedAt) };
    });
    assert.ok(read.ok, JSON.stringify(read));
    assert.deepEqual(joined(read.pieces), bytes);
  } finally {
    sessions.dispose();
    conn.stop();
    phoneDev.conn.stop();
  }
});
