// A hosted account's sessions through the web app's Client
// (web/core/hosted/sessions.ts): a real pi with the extension joins the
// account by `/pirc join`, the test phone adds it and a browser's keys,
// and the Client, as the browser, sees the session from its sealed
// announcement, opens a channel to the pi process, reads its history,
// sends a prompt and gets pi's reply and the turn's notice; and when the phone removes the
// browser, it stops. Needs tmux and pi on PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { after, test } from "node:test";

import { ROLE_COMPUTER } from "@pirc/e2e";
import { HostedConnection } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { boxSecrets } from "../../e2e/test/make.ts";
import { create } from "@bufbuild/protobuf";
import { FrameSchema } from "@pirc/protocol/v1alpha2";

import { accountId as ACCOUNT, alice, phone, v1, version } from "../../extension/test/account-fixture.ts";
import { e2e, nextCounter, noise, p, phoneJoins, relay, signer, until } from "../../extension/test/join-phone.ts";
import { Harness, sleep, startPi } from "../../test/harness.ts";
import { Client } from "../core/client.ts";
import { HostedSessions, type HostedList } from "../core/hosted/sessions.ts";
import type { RelayView } from "../core/view.ts";
import { decide, holdsSelf } from "../page/src/hosted/offer.ts";

const hasPi = (() => {
  try {
    execFileSync("pi", ["--version"], { stdio: "ignore" });
    execFileSync("tmux", ["-V"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

const h = new Harness();
after(() => h.close());

// This browser is alice: the fixture's keys, held in memory.
function memoryList(latest: { counter: bigint; bytes: Uint8Array }): HostedList & { latest: { counter: bigint; bytes: Uint8Array } } {
  const held = { counter: latest.counter, bytes: latest.bytes };
  const parse = () => {
    const r = e2e.checkList({ bytes: held.bytes, phoneKey: phone.signingKey, mode: "later", accountId: ACCOUNT, highest: 0n });
    if (r.result !== "accepted") throw new Error(`the list held: ${r.result}`);
    return r.list;
  };
  return {
    accountId: ACCOUNT,
    phoneKey: phone.signingKey,
    latest: held,
    newest: () => ({ counter: held.counter, bytes: held.bytes, body: parse() }),
    listed: () => holdsSelf(held.bytes, alice),
    async take(bytes) {
      const d = decide(e2e, { accountId: ACCOUNT, phoneKey: phone.signingKey, list: held, self: alice }, bytes);
      if (d.result === "refused") return "refused";
      if (d.result === "old") return "old";
      held.counter = d.counter;
      held.bytes = d.bytes;
      return d.result === "ended" ? "ended" : "newer";
    },
  };
}

test("the browser's Client sees a hosted pi's session, prompts it and gets the reply; removed, it stops", { skip: hasPi ? false : "needs pi and tmux" }, async () => {
  // pi joins by its code; the phone adds it, and this browser beside it.
  // pircd off: the pi connects directly (hosted-pircd.test.ts has pircd's).
  const pi = await startPi(h, undefined, "", "pi", [], { pircd: false });
  await until("pi", () => (pi.screen().trim().length > 0 ? true : undefined), 20_000);
  await sleep(1000);
  pi.keys(`/pirc join ${relay.origin}`, "Enter");
  const text = await until("the code's text", () => /PIRC1[0-9A-Z]{60}/.exec(pi.screen())?.[0], 20_000);
  let latest = v1;
  const computer = await phoneJoins(text, { role: ROLE_COMPUTER, list: (c) => (latest = version(nextCounter(), [phone, c, alice])) });
  assert.ok(computer);
  await until("joined", () => (/joined the account/.test(pi.screen()) ? true : undefined), 60_000);

  const list = memoryList({ counter: nextCounter() - 1n, bytes: latest });
  const secrets = boxSecrets("alice");
  const events: RelayView[] = [];
  let ended = false;
  let sessions: HostedSessions | undefined = undefined;
  const conn = new HostedConnection({
    origin: relay.origin,
    accountId: ACCOUNT,
    signer: signer("alice"),
    listCounter: () => list.latest.counter,
    open: wsSocket,
    onFrame: (f) => sessions!.onFrame(f),
    onState: (s) => sessions!.onState(s),
    minBackoffMs: 50,
  });
  const client = new Client({ send: (f) => sessions!.fromClient(f), onEvent: () => {}, publicKey: alice.signingKey });
  sessions = new HostedSessions({
    e2e,
    noise,
    list,
    channelKey: noise.staticKey(secrets.channel),
    boxSecret: secrets.box,
    sendRelay: (f) => conn.send(f),
    toClient: (f) => client.onFrame(f),
    relayState: (r) => {
      events.push(r);
      client.onState(r);
    },
    onEnded: () => (ended = true),
  });
  conn.start();
  try {
    // The session, from its sealed announcement, then the channel's.
    const view = await until("the session", () => client.snapshot().sessions.find((s) => s.cwd !== ""), 30_000);
    // Named as the computer sealed its name, which only this account's clients can open.
    assert.ok(view.hostLabel, JSON.stringify(view));

    // A prompt through the channel, and pi's reply back through it.
    const reply = await client.ask(view.id, { case: "prompt", value: { requestId: client.id(), text: "hello from the browser" } });
    assert.equal(reply.body.case, "accepted", JSON.stringify(reply.body));
    await until(
      "pi's reply",
      () => (client.chat(view.id)?.items.some((i) => i.kind === "assistant") ? true : undefined),
      30_000,
    );
    assert.ok(client.chat(view.id)!.items.some((i) => i.kind === "user" && JSON.stringify(i).includes("hello from the browser")));
    // The turn's end, as the session's notice, from its whole announcement.
    const notice = await until("the notice", () => client.snapshot().sessions.find((s) => s.id === view.id)?.notice, 15_000);
    assert.equal(notice.kind, "finished");
    assert.match(notice.text, /Hi there, from the fake model/);

    // Another tab stored a newer list without the computer, which this one
    // learns from the record: the computer's session and channel go here too.
    const elsewhere = version(nextCounter(), [phone, alice], undefined, latest);
    list.latest.counter = list.latest.counter + 1n;
    list.latest.bytes = elsewhere;
    sessions.listChanged();
    await until("the computer's session gone", () => (client.snapshot().sessions.some((s) => s.id === view.id) ? undefined : true), 5000);

    // The phone removes the browser: it stops, and says why.
    const without = version(nextCounter(), [phone, computer!], undefined, latest);
    const id = `rm${Date.now()}`;
    p.conn.send(create(FrameSchema, { body: { case: "publishList", value: { requestId: id, list: without } } }));
    await until("ended", () => (ended ? true : undefined), 15_000);
    assert.equal(events.at(-1)?.state, "refused");
    assert.equal(client.snapshot().relay.state, "refused");
  } finally {
    sessions.dispose();
    conn.stop();
  }
});
