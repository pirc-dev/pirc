// Two loads of the extension in one process, as pi-subagents makes when a
// subagent's session loads every extension from disk again, in print mode:
// the main session keeps its host, so its events still reach clients.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { FakePi } from "./fake-pi.ts";

type Loaded = ExtensionAPI & { fire(event: string, e: unknown, ctx: unknown): Promise<void> };

// A load's pi: FakePi's, with handlers kept so the test can fire them.
function loadedPi(fp: FakePi): Loaded {
  const handlers = new Map<string, ((e: unknown, ctx: unknown) => unknown)[]>();
  const base = fp.api() as unknown as Record<string | symbol, unknown>;
  const events = { on: () => () => {}, emit: () => {} };
  return new Proxy(base, {
    get(t, k) {
      if (k === "on") return (ev: string, h: (e: unknown, ctx: unknown) => unknown) => void (handlers.get(ev) ?? handlers.set(ev, []).get(ev)!).push(h);
      if (k === "events") return events;
      if (k === "getFlag") return () => false;
      if (k === "fire") return async (ev: string, e: unknown, ctx: unknown) => { for (const h of handlers.get(ev) ?? []) await h(e, ctx); };
      if (k in t) return t[k];
      return () => {};
    },
  }) as unknown as Loaded;
}

// One evaluation of the module, a load of its own, as pi makes with its
// module cache off.
const load = async (as: string): Promise<(pi: ExtensionAPI) => Promise<void>> =>
  ((await import(new URL(`../src/index.ts?load=${as}`, import.meta.url).href)) as { default: (pi: ExtensionAPI) => Promise<void> }).default;

const proc = () => (globalThis as Record<symbol, { host: { liveFor(pi: unknown): unknown; bind(pi: unknown, ctx: unknown, e: unknown): void } }>)[Symbol.for("pirc.extension")];

test("a subagent's load of the extension leaves the main session's host alone", async () => {
  const main = await load("main");
  const sub = await load("subagent");
  const mainFake = new FakePi();
  const subFake = new FakePi();
  const mainPi = loadedPi(mainFake);
  const subPi = loadedPi(subFake);

  await main(mainPi);
  const host = proc().host;
  host.bind(mainPi, mainFake.ctx(), { type: "session_start", reason: "startup" });
  assert.ok(proc().host.liveFor(mainPi), "the main session is bound");

  await sub(subPi);
  await subPi.fire("session_start", { type: "session_start", reason: "startup" }, { ...subFake.ctx(), mode: "print" });

  assert.equal(proc().host, host, "the subagent's load took the host over");
  assert.ok(proc().host.liveFor(mainPi), "the main session lost its host");
});
