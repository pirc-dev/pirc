// A computer's launches waiting for their session (computer.proto,
// PendingLaunch) reach its launcher's view (SessionView.pendingLaunches)
// as well as its sessions' models, so that a computer with no session shows
// them: the v2 link gives them while open, and the Client keeps them for
// the launcher's view, announced before or after.
import { create, toBinary } from "@bufbuild/protobuf";
import assert from "node:assert/strict";
import { test } from "node:test";
import { HostFrameSchema } from "@pirc/protocol/v2";
import type { ClientChannel } from "@pirc/relay-client/channel";

import { Client } from "../core/client.ts";
import { ModelLink } from "../core/hosted/model.ts";
import { pendingLaunches } from "../core/model.ts";
import type { SessionView } from "../core/view.ts";
import { frameIn } from "./exchange.ts";

type Init = Parameters<typeof create<typeof HostFrameSchema>>[1];

const PENDING = { launchId: "L1", agent: "claude-code", folder: "/w", name: "w", state: 1, screen: "Trust?\n> 1. Yes", openedAt: 5n, screenAt: 9n, why: "" };
const SHOWN = { launchId: "L1", agent: "claude-code", folder: "/w", name: "w", state: 1, screen: "Trust?\n> 1. Yes", openedAt: 5, screenAt: 9, why: "" };

test("the v2 link gives the computer's waiting launches while open, none once closed", () => {
  const channel = { sendV2: () => true, close: () => {} } as unknown as ClientChannel;
  const link = new ModelLink({ channel, frame: () => {}, changed: () => {} });
  link.start();
  assert.deepEqual(link.pending(), []);
  link.receive(toBinary(HostFrameSchema, create(HostFrameSchema, { body: { case: "computer", value: { pending: [PENDING] } } } as Init)));
  assert.deepEqual(pendingLaunches(link.pending()), [SHOWN]);
  link.close();
  assert.deepEqual(link.pending(), []);
});

const HOST_KEY = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
const OTHER_KEY = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
const hostKey = Buffer.from(HOST_KEY, "base64");
const announced = (key: string, instanceId: string, sessionId: string, startsAgents = false) => ({
  session: { hostKey: key, sessionId, instanceId },
  hostLabel: "laptop",
  announcement: { cwd: "/src/app", hostname: "laptop.local", extensionVersion: "0.9.0", ...(startsAgents ? { startsAgents: true } : {}) },
});

test("a computer's launcher view shows its waiting launches, announced before or after, and no other view does", () => {
  const views = new Map<string, SessionView>();
  const client = new Client({ send: () => true, onEvent: (e) => (e.type === "session" ? views.set(e.session.id, e.session) : undefined), newId: () => "id" });
  client.onState({ state: "ready" });
  client.onFrame(frameIn({ sessionList: { sessions: [announced(HOST_KEY, "pircd-a", "pircd-pircd-a", true), announced(HOST_KEY, "pi-a", "s1"), announced(OTHER_KEY, "pircd-b", "pircd-pircd-b", true)] } }));
  const launcher = "0101010101010101-pircd-a";
  assert.equal(views.get(launcher)?.pendingLaunches, undefined);

  client.setLauncherPending(hostKey, [SHOWN]);
  assert.deepEqual(views.get(launcher)?.pendingLaunches, [SHOWN]);
  assert.equal(views.get("0101010101010101-pi-a")?.pendingLaunches, undefined, "a session's own view: its model has them");
  assert.equal(views.get("0202020202020202-pircd-b")?.pendingLaunches, undefined, "another computer's launcher");

  // Announced again: still shown.
  client.onFrame(frameIn({ sessionUpdated: { entry: announced(HOST_KEY, "pircd-a", "pircd-pircd-a", true) } }));
  assert.deepEqual(views.get(launcher)?.pendingLaunches, [SHOWN]);
  // A launcher announced after (pircd restarted): given them too.
  client.onFrame(frameIn({ sessionUpdated: { entry: announced(HOST_KEY, "pircd-c", "pircd-pircd-c", true) } }));
  assert.deepEqual(views.get("0101010101010101-pircd-c")?.pendingLaunches, [SHOWN]);

  // None left: gone from the view.
  client.setLauncherPending(hostKey, []);
  assert.equal(views.get(launcher)?.pendingLaunches, undefined);
});
