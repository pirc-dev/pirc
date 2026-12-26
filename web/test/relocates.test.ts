// Whether the page offers Restart and Move to for a session (core/model.ts,
// SessionModel.relocates).
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { ComputerSchema, SessionStateSchema } from "@pirc/protocol/v2";

import { sessionModel } from "../core/model.ts";

test("a session can be restarted or moved only where pircd takes it, the agent runs in Rex, tmux or herdr, and says what resumes it", () => {
  const state = (place: string, pastId: string) => create(SessionStateSchema, { info: { sessionId: "s", pastId, place: { kind: place, group: "work" } } });
  const computer = (moves: boolean) => create(ComputerSchema, { moves });
  assert.equal(sessionModel(state("tmux", "/s.jsonl"), "", [], computer(true)).relocates, true);
  assert.equal(sessionModel(state("rex", "id"), "", [], computer(true)).relocates, true);
  assert.equal(sessionModel(state("herdr", "id"), "", [], computer(true)).relocates, true);
  assert.equal(sessionModel(state("tmux", "/s.jsonl"), "", [], computer(false)).relocates, false, "a pircd that does not take it");
  assert.equal(sessionModel(state("tmux", ""), "", [], computer(true)).relocates, false, "nothing resumes it");
  assert.equal(sessionModel(state("wezterm", "/s.jsonl"), "", [], computer(true)).relocates, false, "a place another extension gave");
  assert.equal(sessionModel(state("tmux", "/s.jsonl")).relocates, false, "no computer known");
});

test("a session's model carries its computer's launches waiting at startup, their screens as they are", () => {
  const state = create(SessionStateSchema, { info: { sessionId: "s" } });
  const computer = create(ComputerSchema, { pending: [{ launchId: "L1", agent: "claude-code", folder: "/w", name: "w", state: 1, screen: "Trust?\n> 1. Yes", openedAt: 5n, screenAt: 9n, why: "" }] });
  assert.deepEqual(sessionModel(state, "", [], computer).pendingLaunches, [{ launchId: "L1", agent: "claude-code", folder: "/w", name: "w", state: 1, screen: "Trust?\n> 1. Yes", openedAt: 5, screenAt: 9, why: "" }]);
  assert.equal(sessionModel(state, "", [], create(ComputerSchema)).pendingLaunches, undefined, "none");
});
