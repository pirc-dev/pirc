// A session's latest message from its host's announcement (extensions from
// 0.5.2), and the newer of it and the history's.
import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, type Clock } from "../core/client.ts";
import type { SessionView, ViewEvent } from "../core/view.ts";
import { frameIn } from "./exchange.ts";

const clock: Clock = { setTimeout: () => 0, clearTimeout: () => {} };
const ref = { hostKey: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=", sessionId: "s1", instanceId: "i1" };
const list = (announcement: object) => frameIn({ sessionList: { sessions: [{ session: ref, hostLabel: "laptop", announcement: { cwd: "/w", hostname: "laptop", piVersion: "1", extensionVersion: "0.5.2", ...announcement } }] } });

function client(): { c: Client; views: () => SessionView[] } {
  const events: ViewEvent[] = [];
  const c = new Client({ send: () => true, onEvent: (e) => events.push(e), newId: () => "x", clock });
  c.onState({ state: "ready" });
  return { c, views: () => events.flatMap((e) => (e.type === "session" ? [e.session] : [])) };
}

test("the host's latest message is the session's last", () => {
  const { c, views } = client();
  c.onFrame(list({ latestMessage: { fromUser: true, text: "run the tests", at: "2026-12-08T10:00:00Z" } }));
  assert.deepEqual(views().at(-1)?.last, { who: "user", text: "run the tests", at: Date.parse("2026-12-08T10:00:00Z") });
});

test("without one (an older host) there is none until the history gives it", () => {
  const { c, views } = client();
  c.onFrame(list({}));
  assert.equal(views().at(-1)?.last, undefined);
});

test("a newer one from the host replaces the last", () => {
  const { c, views } = client();
  c.onFrame(list({ latestMessage: { fromUser: false, text: "done", at: "2026-12-08T10:00:00Z" } }));
  c.onFrame(list({ latestMessage: { fromUser: false, text: "later", at: "2026-12-08T11:00:00Z" } }));
  assert.equal(views().at(-1)?.last?.text, "later");
});
