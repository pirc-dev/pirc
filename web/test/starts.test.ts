// The agents starting on a computer, as the list shows them (page/src/starts.ts).
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionView } from "../core/view.ts";
import { nextShown, startsOn, type Start } from "../page/src/starts.ts";

const now = 1_000_000;
const launch = (launchId: string, openedAt: number, state = 1) => ({ launchId, agent: "codex", folder: "/w", name: "", state, openedAt, screenAt: openedAt, why: "", screen: "" });
const on = (launches: ReturnType<typeof launch>[]) => ({ id: "v", hostLabel: "box", hostname: "box", pendingLaunches: launches }) as unknown as SessionView;
const mine: Start = { launchId: "M", agent: "codex", agentName: "Codex", folder: "/w", name: "", via: "v", host: "box", where: "box", at: now - 1_000 };

test("a launch this page started shows at once; another page's waiting one only after 10 s, an ended one at once", () => {
  const s = on([launch("M", now - 1_000), launch("Y", now - 3_000), launch("O", now - 12_000), launch("E", now - 3_000, 2)]);
  assert.deepEqual(startsOn("box", [s], [mine], now).map((r) => r.launchId).sort(), ["E", "M", "O"]);
  assert.equal(nextShown([s], now), now - 3_000 + 10_000, "when Y is due");
  assert.deepEqual(startsOn("box", [s], [mine], now + 7_000).map((r) => r.launchId).sort(), ["E", "M", "O", "Y"]);
});
