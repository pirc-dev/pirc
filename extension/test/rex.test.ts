// Rex (src/rex.ts): where pi runs in it, only when its block runs pi; a new
// tab beside it, by IDs; the background session; a pi that closes at once.
import assert from "node:assert/strict";
import { test } from "node:test";

import { NOT_HERE_MS, rexBackground, rexHere, rexNewTab, rexStarted, REX_BACKGROUND } from "../src/rex.ts";
import { rexPlace } from "../src/place.ts";
import { RexStandIn } from "./rex-stand-in.ts";

const find = (n: string) => (n === "rex" ? "/bin/rex" : undefined);

test("in Rex: the session, tab and its number, by the block, when the block runs this process", async () => {
  const rex = new RexStandIn();
  rex.session("other", "x");
  const { session, block } = rex.session("work", "api", 500);
  session.windows.unshift({ id: "window:first", label: "first", blocks: [] });
  // pi (700) runs under a shell (600) under the block's program (500).
  const at = await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([700, 600, 500]), find, 700);
  assert.deepEqual(at, { server: rex.endpoint, block: block.id, sessionId: session.id, session: "work", windowId: session.windows[1]!.id, window: "api", windowNumber: 2, pane: "" });
  // Every call kept to the server, which answers once for its own address.
  assert.ok(rex.calls.every((c) => c[1] === "--autostart=false"));
  assert.deepEqual(rexPlace(at!), rexPlace({ ...at! }));
  assert.equal(rexPlace(at!)?.kind, "rex");
  assert.equal(rexPlace(at!)?.group, "work");
  assert.equal(rexPlace(at!)?.windowNumber, 2);
  // Renamed: found by ID, named anew, without asking ps again.
  session.label = "renamed";
  const before = rex.calls.length;
  assert.equal((await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([]), find, 700))?.session, "renamed");
  assert.deepEqual(rex.calls.slice(before).map((c) => c.slice(-3, -1).join(" ")), ["inspect " + block.id]);
  // Its tab split: the block's own label tells it apart.
  session.windows[1]!.blocks.push({ id: "block:other", label: "logs" });
  assert.equal((await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([]), find, 700))?.pane, "shell");
});

test("not in Rex: a block that runs something else (a tmux server started there), a closed block, no server, no command", async () => {
  const rex = new RexStandIn();
  const { block } = rex.session("work", "api", 500);
  // tmux's server is no descendant of the block's program.
  assert.equal(await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([701, 650, 1]), find, 701), undefined);
  // Known now: not asked again.
  const before = rex.calls.length;
  assert.equal(await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([701, 650, 1]), find, 701), undefined);
  assert.equal(rex.calls.length, before);
  assert.equal(await rexHere({ REX_BLOCK: "block:gone", PATH: "/bin" }, rex.withPs([702, 500]), find, 702), undefined);
  assert.equal(await rexHere({ PATH: "/bin" }, rex.withPs([703]), find, 703), undefined);
  assert.equal(await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([704, 500]), () => undefined, 704), undefined);
  // A server that does not answer: Rex gone, and asked again next time.
  rex.up = false;
  assert.equal(await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([705, 500]), find, 705), undefined);
  rex.up = true;
  assert.equal((await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([705, 500]), find, 705))?.session, "work");
  // REX_SERVER names the server; one that is not there is not another's.
  assert.equal(await rexHere({ REX_BLOCK: block.id, REX_SERVER: "unix:///elsewhere.sock", PATH: "/bin" }, rex.withPs([706, 500]), find, 706), undefined);
  assert.equal((await rexHere({ REX_BLOCK: block.id, REX_SERVER: rex.endpoint, PATH: "/bin" }, rex.withPs([706, 500]), find, 706))?.session, "work");
});

test("a block Rex once did not find, or found not running this process, is asked about again a minute later: the place is not lost for good", async () => {
  const rex = new RexStandIn();
  const { session, block } = rex.session("work", "api", 500);
  let t = 1_000_000;
  const now = () => t;
  // Restoring, or mid-move: the session does not list the block yet.
  const windows = session.windows;
  session.windows = [];
  assert.equal(await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([800, 500]), find, 800, now), undefined);
  session.windows = windows;
  // Within the minute: not asked again.
  const before = rex.calls.length;
  t += NOT_HERE_MS - 1;
  assert.equal(await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([800, 500]), find, 800, now), undefined);
  assert.equal(rex.calls.length, before);
  // After it: found.
  t += 1;
  assert.equal((await rexHere({ REX_BLOCK: block.id, PATH: "/bin" }, rex.withPs([800, 500]), find, 800, now))?.session, "work");
});

test("a new tab: in the block's session, in the background, run directly, with the variables, then labelled", async () => {
  const rex = new RexStandIn();
  const { session, block } = rex.session("work", "api", 500);
  const opened = await rexNewTab(rex.run, "/bin/rex", {}, rex.endpoint, block.id, { cwd: "/w", command: ["/node", "/pi.js"], env: { PIRC_LAUNCH: "r1", A: "x=y $z" }, name: "-x #1" });
  const call = rex.calls.at(-2)!;
  assert.deepEqual(call, ["/bin/rex", "--autostart=false", "-S", rex.endpoint, "window", "new", "-s", block.id, "--shell=none", "--focus=false", "-c", "/w", "--env", "PIRC_LAUNCH=r1", "--env", "A=x=y $z", "--env", `REX_SERVER=${rex.endpoint}`, "--json", "--", "/node", "/pi.js"]);
  const w = session.windows.at(-1)!;
  assert.equal(w.label, "-x #1");
  assert.equal(w.blocks[0]!.id, opened);
  // REX_SERVER too, which Rex does not set: the new pi finds its server.
  assert.deepEqual(w.blocks[0]!.env, { PIRC_LAUNCH: "r1", A: "x=y $z", REX_SERVER: rex.endpoint });
  // No name: Rex's own, and no rename.
  const n = rex.calls.length;
  await rexNewTab(rex.run, "/bin/rex", {}, rex.endpoint, block.id, { cwd: "/w", command: ["pi"], env: {}, name: "" });
  assert.equal(rex.calls.length, n + 1);
});

test("the background session: a tab in the session pirc, made with the first", async () => {
  const rex = new RexStandIn();
  rex.session("pircish", "x");
  const first = await rexBackground(rex.run, "/bin/rex", {}, undefined, { cwd: "/w", command: ["pi"], env: { PIRC_LAUNCH: "a" }, name: "one" });
  assert.equal(first.server, rex.endpoint);
  const pirc = rex.sessions.filter((s) => s.label === REX_BACKGROUND);
  assert.equal(pirc.length, 1);
  assert.equal(pirc[0]!.windows[0]!.label, "one");
  assert.equal(pirc[0]!.windows[0]!.blocks[0]!.id, first.block);
  assert.deepEqual(pirc[0]!.windows[0]!.blocks[0]!.env, { PIRC_LAUNCH: "a", REX_SERVER: rex.endpoint });
  await rexBackground(rex.run, "/bin/rex", {}, undefined, { cwd: "/w", command: ["pi"], env: {}, name: "two" });
  assert.equal(rex.sessions.filter((s) => s.label === REX_BACKGROUND).length, 1);
  assert.deepEqual(pirc[0]!.windows.map((w) => w.label), ["one", "two"]);
  // No server named: Rex's default, asked for its address, then named.
  assert.ok(rex.calls.every((c) => c[1] === "--autostart=false"));
  assert.deepEqual(rex.calls[0]!.slice(2), ["whoami", "--json"]);
  assert.ok(rex.calls.every((c) => (c[2] === "whoami" ? c.length === 4 : c[2] === "-S" && c[3] === rex.endpoint)));
});

test("a pi that closes at once fails the launch, with its status where Rex kept the block", async () => {
  const rex = new RexStandIn();
  const { block } = rex.session("work", "api", 500);
  let waited = 0;
  const running = await rexNewTab(rex.run, "/bin/rex", {}, rex.endpoint, block.id, { cwd: "/w", command: ["pi"], env: {}, name: "" });
  await rexStarted(rex.run, "/bin/rex", {}, rex.endpoint, running, async () => void waited++);
  assert.equal(waited, 1);
  rex.exitsWith = 3;
  const failed = await rexNewTab(rex.run, "/bin/rex", {}, rex.endpoint, block.id, { cwd: "/w", command: ["pi"], env: {}, name: "" });
  await assert.rejects(rexStarted(rex.run, "/bin/rex", {}, rex.endpoint, failed, async () => {}), /pi closed as soon as it started, with status 3; start pi by hand/);
  // Closed since: gone from Rex.
  await assert.rejects(rexStarted(rex.run, "/bin/rex", {}, rex.endpoint, "block:closed", async () => {}), /pi closed as soon as it started; start pi/);
});
