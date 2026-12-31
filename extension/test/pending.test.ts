// Launches whose session has not announced itself (pircd/pending.ts), the
// pane they opened read and typed into (pane.ts), and the computer's
// requests for them (computer.ts), on a fake clock and fake panes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { create } from "@bufbuild/protobuf";
import { ComputerRequestSchema } from "@pirc/protocol/v2";

import { hexBytes, paneOf, Refused, REX_TAIL, screenText, typable, SCREEN_LINES, type Key, type Pane, type Seen } from "../src/pane.ts";
import type { Opened, Run } from "../src/launching.ts";
import { ComputerService } from "../src/pircd/computer.ts";
import { oneShotHerdr } from "./herdr-stand-in.ts";
import { AFTER_KEYS_MS, ENDED, GAVE_UP, GIVE_UP_MS, PendingLaunches, READ_MS, WAIT_MS, WAITING } from "../src/pircd/pending.ts";

// A clock whose timers run when it is moved on.
function clock() {
  let now = 1_000_000;
  let timers: { at: number; fn: () => void; id: number }[] = [];
  let n = 0;
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const id = ++n;
      timers.push({ at: now + ms, fn, id });
      return id;
    },
    clearTimer: (id: unknown) => {
      timers = timers.filter((t) => t.id !== id);
    },
    async go(ms: number) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers[0];
        if (!t || t.at > end) break;
        timers.shift();
        now = t.at;
        t.fn();
        // Its reads settle.
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      now = end;
    },
    timers: () => timers.length,
  };
}

function fakePane(seen: (Seen | undefined)[] = [{ screen: "Trust this folder?\n> 1. Yes\n  2. No", ended: false }]) {
  const sent: string[] = [];
  let i = 0;
  const pane: Pane = {
    read: async () => seen[Math.min(i++, seen.length - 1)],
    key: async (k: Key) => void sent.push(`key ${k}`),
    text: async (t, enter) => void sent.push(`text ${t}${enter ? " +enter" : ""}`),
  };
  return { pane, sent };
}

function tracker(announced = new Set<string>()) {
  const c = clock();
  let changes = 0;
  const p = new PendingLaunches({ announced: (id) => announced.has(id), changed: () => void changes++, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  return { p, c, announced, changes: () => changes };
}

const asked = { agent: "claude-code", folder: "/work", name: "work" };

test("a session that announces itself within the wait is never shown", async () => {
  const t = tracker();
  t.p.opened("L1", asked, fakePane().pane);
  await t.c.go(WAIT_MS - 1);
  assert.deepEqual(t.p.list(), []);
  t.announced.add("L1");
  await t.c.go(1);
  assert.deepEqual(t.p.list(), []);
  assert.equal(t.changes(), 0);
  assert.equal(t.c.timers(), 0);
});

test("past the wait, the pane's screen is shown, and read again until the session announces itself", async () => {
  const t = tracker();
  const f = fakePane([{ screen: "one", ended: false }, { screen: "two", ended: false }]);
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS);
  const [shown] = t.p.list();
  assert.equal(shown?.launchId, "L1");
  assert.equal(shown?.state, WAITING);
  assert.equal(shown?.screen, "one");
  assert.equal(shown?.agent, "claude-code");
  assert.equal(shown?.folder, "/work");
  assert.equal(t.changes(), 1);
  await t.c.go(READ_MS);
  assert.equal(t.p.list()[0]?.screen, "two");
  assert.equal(t.changes(), 2);
  // The same screen again changes nothing.
  await t.c.go(READ_MS);
  assert.equal(t.changes(), 2);
  t.announced.add("L1");
  await t.c.go(READ_MS);
  assert.deepEqual(t.p.list(), []);
  assert.equal(t.changes(), 3);
  assert.equal(t.c.timers(), 0);
});

test("keys and text go to the launch's own pane while it waits", async () => {
  const t = tracker();
  const f = fakePane();
  t.p.opened("L1", asked, f.pane);
  assert.equal(await t.p.answer("L1", { key: "enter" }), "no launch waits under that ID");
  await t.c.go(WAIT_MS);
  assert.equal(await t.p.answer("L1", { key: "down" }), undefined);
  assert.equal(await t.p.answer("L1", { text: "y", enter: true }), undefined);
  assert.equal(await t.p.answer("L2", { key: "enter" }), "no launch waits under that ID");
  assert.match((await t.p.answer("L1", { text: "a\u001b[2J" })) ?? "", /printable/);
  assert.match((await t.p.answer("L1", { text: "two\nlines" })) ?? "", /printable/);
  assert.deepEqual(f.sent, ["key down", "text y +enter"]);
});

test("a pane whose program ended shows its last screen as ended, and takes no keys", async () => {
  const t = tracker();
  const f = fakePane([{ screen: "error: no such flag", ended: true }]);
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS);
  const [shown] = t.p.list();
  assert.equal(shown?.state, ENDED);
  assert.equal(shown?.screen, "error: no such flag");
  assert.equal(await t.p.answer("L1", { key: "enter" }), "the agent has ended");
  assert.equal(t.c.timers(), 0);
});

test("a pane that has gone keeps the last screen read, as ended", async () => {
  const t = tracker();
  const f = fakePane([{ screen: "last", ended: false }, undefined]);
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS + READ_MS);
  const [shown] = t.p.list();
  assert.equal(shown?.state, ENDED);
  assert.equal(shown?.screen, "last");
});

test("after 15 minutes it gives up, says so, and stops reading", async () => {
  const t = tracker();
  t.p.opened("L1", asked, fakePane().pane);
  await t.c.go(GIVE_UP_MS + READ_MS);
  assert.equal(t.p.list()[0]?.state, GAVE_UP);
  assert.equal(t.c.timers(), 0);
  assert.match((await t.p.answer("L1", { key: "enter" })) ?? "", /stopped waiting/);
  // Kept an hour, then gone.
  await t.c.go(60 * 60_000 + 1);
  assert.deepEqual(t.p.list(), []);
});

test("a launch forgotten goes at once, its timers stopped", async () => {
  const t = tracker();
  t.p.opened("L1", asked, fakePane().pane);
  await t.c.go(WAIT_MS);
  t.p.forget("L1");
  assert.deepEqual(t.p.list(), []);
  assert.equal(t.c.timers(), 0);
});

test("a launcher that gives no pane is shown waiting, saying why its screen cannot be read", async () => {
  const t = tracker();
  t.p.opened("L1", asked, undefined, "no pane");
  await t.c.go(WAIT_MS);
  const [shown] = t.p.list();
  assert.equal(shown?.why, "no pane");
  assert.equal(shown?.screen, "");
  assert.equal(await t.p.answer("L1", { key: "enter" }), "no pane");
});

test("a screen loses control characters and trailing blank lines, and keeps its last lines", () => {
  assert.equal(screenText("a\u001b[31mb\r\nc\u0007  \n\n\n"), "a[31mb\nc");
  const many = Array.from({ length: SCREEN_LINES + 10 }, (_, i) => `l${i}`).join("\n");
  const kept = screenText(many).split("\n");
  assert.equal(kept.length, SCREEN_LINES);
  assert.equal(kept[0], "l10");
  assert.ok(typable("Yes, I trust it"));
  assert.ok(!typable(""));
  assert.ok(!typable("x".repeat(1001)));
  assert.ok(!typable("\t"));
  // Format characters, such as bidi overrides, go from screens and are refused as text.
  assert.equal(screenText("a\u202eb\u200dc"), "abc");
  assert.ok(!typable("a\u202eb"));
});

// The commands a pane runs, each by the exact ID of the pane opened.
function recorded(answers: Record<string, string | Error>) {
  const calls: string[] = [];
  const run: Run = async (cmd, args) => {
    const line = `${cmd} ${args.join(" ")}`;
    calls.push(line);
    for (const [k, v] of Object.entries(answers)) if (line.includes(k)) {
      if (v instanceof Error) throw v;
      return v;
    }
    return "";
  };
  return { run, calls };
}

test("a tmux pane is read, and typed into, by its pane ID on its own server, while it is the same pane", async () => {
  const r = recorded({ "display-message": "%7 100 50 0 claude\n", "capture-pane": "Trust?\n" });
  const o: Opened = { kind: "tmux", tmux: "tmux", server: ["-S", "/sock"], pane: "%7", who: "100 50", env: {} };
  const p = paneOf(o, r.run);
  assert.deepEqual(await p.read(), { screen: "Trust?", ended: false });
  await p.key("escape");
  await p.text("a;b \\;", true);
  const at = "tmux -S /sock display-message -p -t %7 #{pane_id} #{pane_pid} #{pid} #{pane_dead} #{pane_current_command}";
  assert.deepEqual(r.calls, [
    at,
    "tmux -S /sock capture-pane -p -t %7",
    at,
    "tmux -S /sock send-keys -t %7 Escape",
    at,
    // Hex, so that a trailing ";" or a key's name is typed as it is.
    "tmux -S /sock send-keys -t %7 -H 61 3b 62 20 5c 3b",
    "tmux -S /sock send-keys -t %7 Enter",
  ]);
  assert.deepEqual(hexBytes("é"), ["c3", "a9"]);
  // Another pane answering, or the same ID on a restarted server: gone, and no keys.
  assert.equal(await paneOf(o, recorded({ "display-message": "%9 100 50 0 claude\n" }).run).read(), undefined);
  const reused = recorded({ "display-message": "%7 300 60 0 claude\n", "capture-pane": "someone else's\n" });
  assert.equal(await paneOf(o, reused.run).read(), undefined);
  await assert.rejects(paneOf(o, reused.run).key("enter"), Refused);
  assert.ok(!reused.calls.some((c) => c.includes("send-keys") || c.includes("capture-pane")));
  // Taken when first seen where the launch did not say.
  let pid = 100;
  const first = paneOf({ ...o, who: undefined }, async (_c, args) => (args.includes("display-message") ? `%7 ${pid} 50 0 claude\n` : "x\n"));
  assert.ok(await first.read());
  pid = 101;
  assert.equal(await first.read(), undefined);
  // Ended only when tmux says so; gone only when tmux says it is not there.
  assert.deepEqual(await paneOf(o, recorded({ "display-message": "%7 100 50 1 claude\n", "capture-pane": "bye\n" }).run).read(), { screen: "bye", ended: true });
  assert.equal(await paneOf(o, recorded({ "display-message": new Error("can't find pane: %7") }).run).read(), undefined);
  await assert.rejects(paneOf(o, recorded({ "display-message": new Error("timed out") }).run).read(), /timed out/);
  // Back at a shell: keys would run as commands.
  const shell = recorded({ "display-message": "%7 100 50 0 zsh\n" });
  await assert.rejects(paneOf(o, shell.run).text("rm", true), /back at a shell/);
  assert.ok(!shell.calls.some((c) => c.includes("send-keys")));
});

test("a Rex block is read, its end only, and typed into while its agent runs, by its block ID on its own server", async () => {
  const agent = JSON.stringify({ child: { pid: 5 }, foreground: { name: "node", argv0: "claude" }, last_exit: null });
  const r = recorded({ " format ": JSON.stringify({ content: "Trust?\n", total: 7, eof: true }), " process": agent });
  const o: Opened = { kind: "rex", rex: "rex", server: "unix:///s.sock", block: "block:b1", env: {} };
  const p = paneOf(o, r.run);
  assert.deepEqual(await p.read(), { screen: "Trust?", ended: false });
  await p.key("up");
  await p.text("y", false);
  const at = "rex --autostart=false -S unix:///s.sock block call -b block:b1";
  assert.deepEqual(r.calls, [
    `${at} format {"trim":true,"max_bytes":${REX_TAIL}}`,
    `${at} process`,
    `${at} process`,
    `${at} write {"data":"\\u001b[A"}`,
    `${at} process`,
    `${at} write {"data":"y"}`,
  ]);
  // A long scrollback: its last part only, from where it ends, in as many replies as Rex gives.
  const whole = "x".repeat(500_000 - REX_TAIL) + "rtial line\n" + "y".repeat(REX_TAIL - 20) + "\nlast\nend\n";
  const total = Buffer.byteLength(whole);
  const blobs: string[] = [];
  const long: Run = async (_c, args) => {
    const method = args[args.indexOf("-b") + 2];
    if (method === "format") return JSON.stringify({ content: whole.slice(0, 1000), id: 3, total, eof: false });
    if (method === "process") return agent;
    const q = JSON.parse(args.at(-1)!) as { id: number; offset: number; max_bytes: number };
    blobs.push(`${q.id} ${q.offset}`);
    const data = whole.slice(q.offset, Math.min(q.offset + 4000, q.offset + q.max_bytes));
    return JSON.stringify({ data, eof: q.offset + data.length >= total });
  };
  const tail = await paneOf(o, long).read();
  assert.deepEqual(tail?.screen.split("\n").slice(-2), ["last", "end"]);
  assert.ok(!tail?.screen.includes("x"));
  assert.equal(blobs[0], `3 ${total - REX_TAIL}`);
  assert.equal(blobs.length, Math.ceil(REX_TAIL / 4000));
  // Ended only when Rex says how its program exited.
  const exited = recorded({ " format ": JSON.stringify({ content: "bye\n" }), " process": JSON.stringify({ last_exit: { exit_code: 1 } }) });
  assert.deepEqual(await paneOf(o, exited.run).read(), { screen: "bye", ended: true });
  await assert.rejects(paneOf(o, exited.run).key("enter"), Refused);
  // No program and no exit said (Rex has yet to start it, or is between programs): not ended.
  const between = recorded({ " format ": JSON.stringify({ content: "x\n" }), " process": JSON.stringify({ child: null, last_exit: null }) });
  assert.deepEqual(await paneOf(o, between.run).read(), { screen: "x", ended: false });
  // A failure to ask is a failed read, not an end.
  await assert.rejects(paneOf(o, recorded({ " format ": JSON.stringify({ content: "x\n" }), " process": new Error("deadline exceeded") }).run).read(), /deadline/);
  assert.equal(await paneOf(o, recorded({ " format ": new Error('block target "block:b1" not found') }).run).read(), undefined);
  // Its shell in front: the agent has gone back to it.
  const shell = recorded({ " process": JSON.stringify({ child: { pid: 5 }, foreground: { name: "zsh", argv0: "-zsh" } }) });
  await assert.rejects(paneOf(o, shell.run).text("ls", true), /back at a shell/);
  assert.ok(!shell.calls.some((c) => c.includes(" write ")));
});

test("the computer takes keys and forgetting for a pending launch, and shows it", async () => {
  const t = tracker();
  const f = fakePane();
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS);
  const svc = new ComputerService({
    pending: t.p,
    name: "c",
    hostname: "c",
    pircdVersion: "1.0.0",
    model: { agents: () => [] } as never,
    launchers: () => [],
    launcher: () => "",
    folder: () => ({ path: "/" }),
    launch: async () => {},
    newLaunchId: () => "x",
  });
  assert.equal(svc.computer().pending[0]?.launchId, "L1");
  const ask = (body: object) => svc.request(create(ComputerRequestSchema, { body } as never), "phone");
  const ok = await ask({ case: "answerLaunch", value: { launchId: "L1", key: 4 } });
  assert.equal(ok.$typeName, "pirc.v2alpha1.ComputerReply");
  await ask({ case: "answerLaunch", value: { launchId: "L1", text: "yes", enter: true } });
  assert.deepEqual(f.sent, ["key down", "text yes +enter"]);
  const bad = await ask({ case: "answerLaunch", value: { launchId: "L1", key: 99 } });
  assert.equal(bad.$typeName, "pirc.v2alpha1.Rejection");
  const both = await ask({ case: "answerLaunch", value: { launchId: "L1", key: 1, text: "x" } });
  assert.equal(both.$typeName, "pirc.v2alpha1.Rejection");
  const none = await ask({ case: "answerLaunch", value: { launchId: "L9", key: 1 } });
  assert.equal(none.$typeName, "pirc.v2alpha1.Rejection");
  await ask({ case: "forgetLaunch", value: { launchId: "L1" } });
  svc.changed();
  assert.deepEqual(svc.computer().pending, []);
});

test("a launch announced is done with at once and for good: its card goes, and keys are refused", async () => {
  const t = tracker();
  const f = fakePane();
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS);
  assert.equal(t.p.list().length, 1);
  const before = t.changes();
  t.p.announcedId("L1");
  assert.deepEqual(t.p.list(), []);
  assert.equal(t.changes(), before + 1);
  assert.equal(t.c.timers(), 0);
  // Its session dropped the ID since (a new conversation): still done with.
  assert.match((await t.p.answer("L1", { key: "enter" }))!, /session has started/);
  assert.deepEqual(f.sent, []);
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS);
  assert.deepEqual(t.p.list(), []);
  // Seen announced only by asking, between reads: refused all the same.
  t.p.opened("L2", asked, f.pane);
  await t.c.go(WAIT_MS);
  t.announced.add("L2");
  assert.match((await t.p.answer("L2", { key: "enter" }))!, /session has started/);
  t.announced.delete("L2");
  assert.match((await t.p.answer("L2", { key: "enter" }))!, /session has started/);
  assert.deepEqual(t.p.list(), []);
});

test("keys sent during a read are followed by a read soon after it, not a full wait", async () => {
  const t = tracker();
  let release!: () => void;
  let reads = 0;
  const sent: string[] = [];
  const pane: Pane = {
    read: async () => {
      reads++;
      if (reads === 2) await new Promise<void>((r) => (release = r));
      return { screen: `s${reads}`, ended: false };
    },
    key: async (k) => void sent.push(k),
    text: async () => {},
  };
  t.p.opened("L1", asked, pane);
  await t.c.go(WAIT_MS);
  await t.c.go(READ_MS);
  assert.equal(reads, 2);
  assert.equal(await t.p.answer("L1", { key: "enter" }), undefined);
  release();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await t.c.go(AFTER_KEYS_MS);
  assert.equal(reads, 3);
});

test("closed during a read, it sets no timer when the read ends", async () => {
  const t = tracker();
  let release!: () => void;
  let reads = 0;
  const pane: Pane = {
    read: async () => {
      if (++reads === 1) await new Promise<void>((r) => (release = r));
      return { screen: "s", ended: false };
    },
    key: async () => {},
    text: async () => {},
  };
  t.p.opened("L1", asked, pane);
  await t.c.go(WAIT_MS);
  t.p.close();
  release();
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.equal(t.c.timers(), 0);
  await t.c.go(GIVE_UP_MS);
  assert.equal(reads, 1);
});

test("screens changing tell clients at most once per read interval, however many launches wait", async () => {
  const t = tracker();
  for (let n = 0; n < 8; n++) {
    let i = 0;
    t.p.opened(`L${n}`, asked, { read: async () => ({ screen: `s${i++}`, ended: false }), key: async () => {}, text: async () => {} });
  }
  await t.c.go(WAIT_MS);
  const shown = t.changes();
  await t.c.go(10 * READ_MS);
  // Each launch's screen changed ten times; clients heard of it about ten times, not eighty.
  assert.ok(t.changes() - shown <= 11, `${t.changes() - shown} changes`);
  assert.ok(t.changes() - shown >= 9);
  assert.equal(t.p.list()[0]!.screen, "s10");
});

function service(t: ReturnType<typeof tracker>, launches: object[] = [], launchers = [{ id: "rex", name: "Rex" }, { id: "tmux", name: "tmux" }]) {
  return new ComputerService({
    pending: t.p,
    name: "c",
    hostname: "c",
    pircdVersion: "1.0.0",
    model: { agents: () => [] } as never,
    launchers: () => launchers as never,
    launcher: () => "tmux",
    folder: (f: string) => ({ path: f }),
    launch: async (l: object) => void launches.push(l),
    newLaunchId: () => `id${launches.length}`,
  } as never);
}

test("keys with an idempotency key are typed once, however often the request comes", async () => {
  const t = tracker();
  const f = fakePane();
  t.p.opened("L1", asked, f.pane);
  await t.c.go(WAIT_MS);
  const svc = service(t);
  const ask = () => svc.request(create(ComputerRequestSchema, { idempotencyKey: "k1", body: { case: "answerLaunch", value: { launchId: "L1", text: "yes", enter: true } } } as never), "phone");
  const [a, b] = await Promise.all([ask(), ask()]);
  await ask();
  assert.equal(a.$typeName, "pirc.v2alpha1.ComputerReply");
  assert.equal(b.$typeName, "pirc.v2alpha1.ComputerReply");
  assert.deepEqual(f.sent, ["text yes +enter"]);
});

test("a launch naming no launcher leaves it to the computer's setting; one named must be here", async () => {
  const t = tracker();
  const launches: { launcher: string }[] = [];
  const svc = service(t, launches);
  (svc as unknown as { agent: () => object }).agent = () => ({ agent: { id: "pi" }, launch: true, headless: false });
  const ask = (launcher: string) => svc.request(create(ComputerRequestSchema, { body: { case: "launch", value: { agent: "pi", folder: "/w", launcher } } } as never), "phone");
  assert.equal((await ask("")).$typeName, "pirc.v2alpha1.ComputerReply");
  assert.equal(launches[0]!.launcher, "");
  assert.equal((await ask("tmux")).$typeName, "pirc.v2alpha1.ComputerReply");
  assert.equal(launches[1]!.launcher, "tmux");
  assert.equal((await ask("herdr")).$typeName, "pirc.v2alpha1.Rejection");
  assert.equal(launches.length, 2);
});

test("a herdr pane is read, and typed into while its agent is in front, by its pane ID while it holds the same terminal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-herdr-pane-"));
  const socket = join(dir, "herdr.sock");
  let terminal = "t1";
  let front = [{ pid: 9, name: "node", argv0: "claude" }];
  const calls: string[] = [];
  const server = oneShotHerdr((req) => {
    calls.push(`${req.method} ${JSON.stringify(req.params)}`);
    if (req.method === "pane.get") return { type: "pane_info", pane: { pane_id: "w1-3", terminal_id: terminal } };
    if (req.method === "pane.read") return { type: "pane_read", read: { text: "Trust?\n" } };
    if (req.method === "pane.process_info") return { type: "pane_process_info", process_info: { pane_id: "w1-3", foreground_processes: front } };
    return { type: "ok" };
  });
  await new Promise<void>((r) => server.listen(socket, r));
  try {
    const p = paneOf({ kind: "herdr", socket, pane: "w1-3" }, async () => "");
    assert.deepEqual(await p.read(), { screen: "Trust?", ended: false });
    await p.text("a;b", true);
    assert.deepEqual(calls.filter((c) => c.startsWith("pane.send")), ['pane.send_text {"pane_id":"w1-3","text":"a;b"}', 'pane.send_keys {"pane_id":"w1-3","keys":["enter"]}']);
    // Its shell in front: no keys.
    front = [{ pid: 8, name: "zsh", argv0: "-zsh" }];
    await assert.rejects(p.key("enter"), /back at a shell/);
    // Another terminal under the same pane ID: gone.
    front = [{ pid: 9, name: "node", argv0: "claude" }];
    terminal = "t2";
    calls.length = 0;
    assert.equal(await p.read(), undefined);
    await assert.rejects(p.key("enter"), Refused);
    assert.ok(!calls.some((c) => c.startsWith("pane.send") || c.startsWith("pane.read")));
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
