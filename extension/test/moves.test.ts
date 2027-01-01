// pircd's restarts, moves and renames followed (pircd/moves.ts), and the
// computer's requests for them (computer.ts), against a relocator that
// records what it was asked.
import assert from "node:assert/strict";
import test from "node:test";

import { create } from "@bufbuild/protobuf";
import { ManifestSchema } from "@pirc/protocol/local";
import { ComputerRequestSchema, SessionCommandSchema, SessionStateSchema, type SessionState } from "@pirc/protocol/v2";

import type { Opened, Report } from "../src/launching.ts";
import { ComputerService } from "../src/pircd/computer.ts";
import { Moves, type MovesOptions } from "../src/pircd/moves.ts";
import { Relocator as RealRelocator, type Found, type Relocator, type Shape, type Start } from "../src/relocate.ts";
import { paneOf } from "../src/pane.ts";

const manifest = create(ManifestSchema, { agent: { id: "pi", name: "pi" }, launchCommand: ["/bin/pi"], nameArgs: ["--name", "{}"], resumeArgs: ["--session", "{}"], launchEnv: { PI_X: "1" } });
const state = (o: { pastId?: string; name?: string } = {}): SessionState =>
  create(SessionStateSchema, { info: { sessionId: "s1", agent: { id: "pi" }, folder: "/work", pastId: o.pastId ?? "/sessions/a.jsonl", name: o.name ?? "" } });
const report = (o: Partial<Report> = {}): Report => ({ command: ["/bin/pi"], path: "/bin", shell: "/bin/sh", env: {}, tmux: { socket: "/t", pane: "%1", session: "", window: "" }, agentPid: 42, ...o });
const group: Found = { id: "g2", kind: "tmux", name: "two", server: "/t", target: "$2" };

function fakeRelocator(shape: Partial<Shape> = {}, live = true) {
  const calls: string[] = [];
  const starts: Start[] = [];
  const r = {
    shape: async () => ({ alone: true, how: "typed", label: "tab", window: "@1", index: 1, ...shape }) as Shape,
    current: (rep: Report) => rep,
    keepPane: async () => void calls.push("keep"),
    stop: async (pid: number, quit?: () => Promise<boolean>) => {
      calls.push(`stop ${pid} ${quit ? `quit=${await quit()}` : ""}`);
    },
    startInPlace: async (_r: Report, s: Shape, st: Start) => {
      calls.push(`in place ${s.how}`);
      starts.push(st);
    },
    groups: async () => [group],
    movesLive: () => live,
    moveLive: async (_r: Report, _s: Shape, g: Found) => void calls.push(`live to ${g.name}`),
    startIn: async (g: Found, _r: Report, st: Start, name: string) => {
      calls.push(`start in ${g.name} as ${name}`);
      starts.push(st);
    },
    rename: async (_r: Report, name: string) => {
      calls.push(`rename ${name}`);
      return true;
    },
  };
  return { relocator: r as unknown as Relocator, calls, starts };
}

function moves(o: Partial<MovesOptions> & { relocator: Relocator }, st: SessionState | null = state(), rep: Report | undefined = report()) {
  const besides: string[] = [];
  const m = new Moves({
    state: () => st ?? undefined,
    report: () => rep,
    reports: () => (rep ? [rep] : []),
    manifest: () => manifest,
    agentArgs: () => ["--mine"],
    env: (_r, id) => ({ PATH: "/bin", PIRC_LAUNCH: id }),
    beside: async (_r, command, extra, folder, name, id) => void besides.push(`${command.join(" ")} | ${JSON.stringify(extra)} | ${folder} | ${name} | ${id}`),
    quit: async () => true,
    log: () => {},
    ...o,
  });
  return { m, besides };
}

test("a restart stops the agent, asking it first, and starts it on the same session in its pane", async () => {
  const f = fakeRelocator();
  const { m } = moves({ relocator: f.relocator });
  await m.restart("i1", "s1", "L1");
  assert.deepEqual(f.calls, ["keep", "stop 42 quit=true", "in place typed"]);
  assert.deepEqual(f.starts[0], { command: ["/bin/pi", "--mine", "--session", "/sessions/a.jsonl"], env: { PATH: "/bin", PIRC_LAUNCH: "L1", PI_X: "1" }, folder: "/work" });
});

test("a restart where its pane cannot take it opens a tab beside it, named as its tab was", async () => {
  const f = fakeRelocator({ how: "beside", label: "my #tab" });
  const { m, besides } = moves({ relocator: f.relocator });
  await m.restart("i1", "s1", "L1");
  assert.deepEqual(besides, ['/bin/pi --mine --session /sessions/a.jsonl | {"PI_X":"1"} | /work | my #tab | L1']);
});

test("a restart is refused, saying why, where it cannot be done", async () => {
  const f = fakeRelocator();
  await assert.rejects(moves({ relocator: f.relocator }, null).m.restart("i1", "s1", "L"), /no such session/);
  await assert.rejects(moves({ relocator: f.relocator }, state(), report({ tmux: undefined })).m.restart("i1", "s1", "L"), /none of Rex, tmux, herdr, zellij and cmux/);
  await assert.rejects(moves({ relocator: f.relocator }, state(), report({ agentPid: undefined })).m.restart("i1", "s1", "L"), /which process/);
  await assert.rejects(moves({ relocator: f.relocator }, state({ pastId: "" })).m.restart("i1", "s1", "L"), /cannot resume/);
  assert.deepEqual(f.calls, [], "nothing was stopped");
});

test("one restart or move at a time per session", async () => {
  const f = fakeRelocator();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const slow = { ...f.relocator, stop: async () => held } as unknown as Relocator;
  const { m } = moves({ relocator: slow });
  const first = m.restart("i1", "s1", "L1");
  await assert.rejects(m.move("i1", "s1", "g2", "L2"), /already/);
  release();
  await first;
});

test("a move to the same server moves the agent running; elsewhere it starts again there", async () => {
  let f = fakeRelocator({}, true);
  assert.equal(await moves({ relocator: f.relocator }).m.move("i1", "s1", "g2", "L1"), "");
  assert.deepEqual(f.calls, ["live to two"]);
  f = fakeRelocator({ label: "tab" }, false);
  assert.equal(await moves({ relocator: f.relocator }).m.move("i1", "s1", "g2", "L1"), "L1");
  assert.deepEqual(f.calls, ["stop 42 quit=true", "start in two as tab"], "its pane is not kept: it starts elsewhere");
  await assert.rejects(moves({ relocator: f.relocator }).m.move("i1", "s1", "nope", "L1"), /no such group/);
});

test("a client's rename renames the agent's tab; other commands, and an empty name, do not", async () => {
  const f = fakeRelocator();
  const { m } = moves({ relocator: f.relocator });
  const action = (id: string, text = "") => create(SessionCommandSchema, { body: { case: "action", value: { id, text } } });
  m.renamed("i1", "s1", action("rename", " first "));
  m.renamed("i1", "s1", action("rename", "  "));
  m.renamed("i1", "s1", action("quit"));
  m.renamed("i1", "s1", create(SessionCommandSchema, { body: { case: "prompt", value: { text: "rename" } } }));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(f.calls, ["rename first"]);
});

test("the computer takes Restart, Move and ListGroups when pircd launches, and says so", async () => {
  const f = fakeRelocator({}, false);
  const { m } = moves({ relocator: f.relocator });
  const service = (withMoves: boolean) =>
    new ComputerService({
      moves: withMoves ? m : undefined,
      name: "c",
      hostname: "h",
      pircdVersion: "0.1.0",
      model: { agents: () => [manifest] } as never,
      launchers: () => [],
      launcher: () => "",
      folder: (g) => ({ path: g }),
      launch: async () => {},
      newLaunchId: () => "L9",
    });
  const on = service(true);
  assert.equal(on.computer().moves, true);
  assert.equal(service(false).computer().moves, false);
  const groups = await on.request(create(ComputerRequestSchema, { body: { case: "groups", value: {} } }), "k");
  assert.deepEqual(groups.$typeName === "pirc.v2alpha1.ComputerReply" && groups.body.case === "groups" ? groups.body.value.groups.map((g) => [g.id, g.kind, g.name]) : groups, [["g2", "tmux", "two"]]);
  const restarted = await on.request(create(ComputerRequestSchema, { idempotencyKey: "a", body: { case: "restart", value: { instance: "i1", session: "s1" } } }), "k");
  assert.equal(restarted.$typeName === "pirc.v2alpha1.ComputerReply" && restarted.body.case === "launched" ? restarted.body.value.launchId : "", "L9");
  const again = await on.request(create(ComputerRequestSchema, { idempotencyKey: "a", body: { case: "restart", value: { instance: "i1", session: "s1" } } }), "k");
  assert.equal(again, restarted, "a repeat is answered, not done again");
  assert.equal(f.calls.filter((c) => c.startsWith("stop")).length, 1);
  const moved = await on.request(create(ComputerRequestSchema, { idempotencyKey: "b", body: { case: "move", value: { instance: "i1", session: "s1", group: "g2" } } }), "k");
  assert.equal(moved.$typeName === "pirc.v2alpha1.ComputerReply" && moved.body.case === "launched" ? moved.body.value.launchId : "", "L9");
  const refused = await on.request(create(ComputerRequestSchema, { idempotencyKey: "c", body: { case: "move", value: { instance: "i1", session: "s1", group: "nope" } } }), "k");
  assert.equal(refused.$typeName, "pirc.v2alpha1.Rejection");
  const off = await service(false).request(create(ComputerRequestSchema, { body: { case: "groups", value: {} } }), "k");
  assert.equal(off.$typeName === "pirc.v2alpha1.Rejection" ? off.code : 0, 8);
});

test("a restart or move gives the pane it started the agent in to its launch", async () => {
  const pane: Opened = { kind: "tmux", tmux: "tmux", server: ["-S", "/t"], pane: "%3", env: {} };
  const seen: string[] = [];
  const opened = (id: string, a: { agent: string; folder: string; name: string }, p: unknown) => void seen.push(`${id} ${a.agent} ${a.folder} ${a.name} ${JSON.stringify(p)}`);
  const f = fakeRelocator({ how: "beside", label: "tab" });
  await moves({ relocator: f.relocator, beside: async () => pane, opened }).m.restart("i1", "s1", "L1");
  const g = fakeRelocator({}, false);
  const inPlace = { ...g.relocator, startIn: async () => pane } as unknown as Relocator;
  await moves({ relocator: inPlace, opened }).m.move("i1", "s1", "g2", "L2");
  assert.deepEqual(seen, [`L1 pi /work tab ${JSON.stringify(pane)}`, `L2 pi /work tab ${JSON.stringify(pane)}`]);
});

test("an agent moved into a tmux session opens in a window remembered with its process and server, so a pane ID reused after tmux restarts is never read", async () => {
  const calls: string[][] = [];
  const run = async (_cmd: string, args: string[]) => {
    calls.push(args);
    if (args.includes("new-window")) return "%9 5151 77\n";
    // That pane ID later, held by another pane: tmux restarted.
    return "%9 888 78 0 claude\n";
  };
  const r = new RealRelocator({ home: "/h", run, find: (n) => (n === "tmux" ? "/bin/tmux" : undefined) });
  const g: Found = { id: "g", kind: "tmux", name: "web", server: "/t/default", target: "$2" };
  const at = await r.startIn(g, report(), { command: ["pi"], env: {}, folder: "/w" }, "x");
  assert.equal(at?.kind === "tmux" && at.who, "5151 77");
  assert.equal(await paneOf(at!, run).read(), undefined);
  assert.ok(!calls.some((a) => a.includes("capture-pane")));
});
