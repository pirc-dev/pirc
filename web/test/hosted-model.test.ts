// The web app's Client against a computer whose pis are on the session
// model, end to end: two real pis with pircd and the model on, the Go
// relay, and the Client with the hosted sessions as the browser, speaking
// the session protocol v2 to pircd (web/core/hosted/model.ts). One channel
// carries both pis' sessions: the viewed one streams its reply, a prompt to
// the other is answered, and viewing that one shows its reply too, from its
// snapshot once subscribed; the link holds each subscribed session's state.
// Needs go, tmux and pi on PATH.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { load as loadE2e } from "@pirc/e2e";
import { load as loadNoise } from "@pirc/e2e/noise";
import { ClientChannel } from "@pirc/relay-client/channel";
import { HostedConnection } from "@pirc/relay-client/hosted";
import { wsSocket } from "@pirc/relay-client/hosted-ws";

import { boxSecrets } from "../../e2e/test/make.ts";
import { accountFolder, accountId, alice, computer, phone, v1, version } from "../../extension/test/account-fixture.ts";
import { signer, signUp, until } from "../../extension/test/hosted-kit.ts";
import { Harness, startHostedRelay, startPi } from "../../test/harness.ts";
import { Client } from "../core/client.ts";
import { create } from "@bufbuild/protobuf";
import { ComputerRequestSchema, SessionCommandSchema } from "@pirc/protocol/v2";

import { HostedSessions } from "../core/hosted/sessions.ts";
import { sessionModel } from "../core/model.ts";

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

test("the web app's Client speaks v2 to pircd and shows both pis' sessions", { skip: tools ? false : "needs go, tmux and pi" }, async () => {
  const e2e = await loadE2e();
  const noise = await loadNoise();
  const v2 = version(2n, [phone, computer, alice]);
  const relay = await startHostedRelay(h);
  const phoneDev = await signUp(relay.origin, v2);
  const { config: folder } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: v2 }], relay.origin);
  const config = join(folder, "host.json");
  writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: 3, pircdSocketDir: join(folder, "run"), pircdStateDir: join(folder, "state"), label: "web-model", model: true }));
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
    modelChanged: (hostKey, link, instance, session) => {
      for (const x of link.sessions()) {
        if ((instance && x.instance !== instance) || (session && x.session !== session)) continue;
        const st = link.state(x.instance, x.session);
        client.setModel(hostKey, x.instance, x.session, st ? sessionModel(st, link.client, link.closings(x.instance, x.session), link.computer) : undefined);
      }
    },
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
    // Nothing viewed: each row has its agent from the link all the same.
    await until("both agents, nothing viewed", () => client.snapshot().sessions.filter((x) => x.cwd !== "" && x.sessionModel?.agent?.id === "pi").length === 2, 30_000);
    sessions.view(a.id);
    const reply = await client.ask(a.id, { case: "prompt", value: { requestId: client.id(), text: "hello a" } });
    assert.equal(reply.body.case, "accepted", JSON.stringify(reply.body));
    await until("a's reply, streamed", () => client.chat(a.id)?.items.some((i) => i.kind === "assistant"), 30_000);
    // Watched, the session's announcement is the state's whole: what it
    // takes, as its actions and settings say (derive.ts, requests).
    await until("a's announcement from its state", () => Boolean(client.snapshot().sessions.find((x) => x.id === a.id)?.requests?.includes("set_model")), 10_000);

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

    // All of it over v2: the link holds both sessions, each subscribed one whole.
    const links = sessions.models();
    assert.equal(links.length, 1, "the channel speaks v2");
    const held = links[0]!.sessions();
    assert.equal(held.length, 2, JSON.stringify(held.map((x) => x.session)));
    for (const x of held) {
      const st = links[0]!.state(x.instance, x.session);
      assert.ok(st?.entries.some((e) => e.kind.case === "agent"), `${x.session}: its reply in the state`);
    }
    // The page's view of each says what the model does: the agent, and
    // that its turn ended.
    for (const v of client.snapshot().sessions.filter((x) => x.cwd !== "")) {
      assert.equal(v.sessionModel?.agent?.id, "pi", JSON.stringify(v.sessionModel));
      await until(`${v.id} idle`, () => client.snapshot().sessions.find((x) => x.id === v.id)?.sessionModel?.status === 1, 30_000);
    }
    // A setting changed by a command of the model's own: pi's model, as
    // the composer's chip sends it, shows in the session's view.
    const refA = client.refOf(a.id)!;
    const set = await sessions.modelOf(refA)!.command(refA.instanceId, refA.sessionId, create(SessionCommandSchema, { body: { case: "setSetting", value: { id: "model", value: "fake/fake-2" } } }));
    assert.equal(set.body.case, "accepted", JSON.stringify(set.body));
    await until("the model changed", () => client.snapshot().sessions.find((x) => x.id === a.id)?.sessionModel?.settings.find((x) => x.id === "model")?.current === "fake/fake-2", 30_000);
    // A request to the computer goes and comes back: a launch of an agent
    // it does not have is refused as such; the agents it has are in the view.
    const launched = await sessions.modelOf(refA)!.computerRequest(create(ComputerRequestSchema, { body: { case: "launch", value: { agent: "no-such-agent", folder: "~" } } }));
    assert.equal(launched.ok, false);
    assert.equal(!launched.ok && launched.rejection.code, 1, JSON.stringify(launched));
    assert.ok(client.snapshot().sessions.find((x) => x.id === a.id)?.sessionModel?.agentsHere.some((x) => x.id === "pi"));

    // Unwatched, the session is shown from its info alone; watched again,
    // from where its copy stood, it comes whole and current again.
    const linkA = sessions.modelOf(refA)!;
    linkA.unwatch(refA.instanceId, refA.sessionId);
    assert.equal(linkA.state(refA.instanceId, refA.sessionId)?.entries.length ?? 0, 0);
    linkA.watch(refA.instanceId, refA.sessionId);
    await until("a whole again", () => (linkA.state(refA.instanceId, refA.sessionId)?.entries.length ?? 0) > 0, 30_000);

    // A request the link answers from the state it holds (the models)
    // reaches the Client, which is waiting for it by then.
    const listed = await client.ask(a.id, { case: "listModels", value: { requestId: client.id() } });
    assert.equal(listed.body.case, "models", JSON.stringify(listed.body, (_k, v) => (typeof v === "bigint" ? String(v) : v)));

    // A prompt after the reply, and its answer, through the same link.
    const again = await client.ask(a.id, { case: "prompt", value: { requestId: client.id(), text: "again a" } });
    assert.equal(again.body.case, "accepted", JSON.stringify(again.body));
    await until("a's second prompt shown", () => client.chat(a.id)?.items.some((i) => i.kind === "user" && JSON.stringify(i).includes("again a")), 30_000);
  } finally {
    sessions.dispose();
    conn.stop();
    phoneDev.conn.stop();
  }
});
