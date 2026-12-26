// Launches whose session has not announced itself (pircd/pending.ts), the
// pane they opened read and typed into (pane.ts), and the computer's
// requests for them (computer.ts), on a fake clock and fake panes.
import assert from "node:assert/strict";
import test from "node:test";

import { create } from "@bufbuild/protobuf";
import { ComputerRequestSchema } from "@pirc/protocol/v2";

import { paneOf, screenText, typable, SCREEN_LINES, type Key, type Pane, type Seen } from "../src/pane.ts";
import type { Opened, Run } from "../src/launching.ts";
import { ComputerService } from "../src/pircd/computer.ts";
import { ENDED, GAVE_UP, GIVE_UP_MS, PendingLaunches, READ_MS, WAIT_MS, WAITING } from "../src/pircd/pending.ts";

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

test("a tmux pane is read, and typed into, by its pane ID on its own server", async () => {
  const r = recorded({ "display-message": "%7 0\n", "capture-pane": "Trust?\n" });
  const o: Opened = { kind: "tmux", tmux: "tmux", server: ["-S", "/sock"], pane: "%7", env: {} };
  const p = paneOf(o, r.run);
  assert.deepEqual(await p.read(), { screen: "Trust?", ended: false });
  await p.key("escape");
  await p.text("1", true);
  assert.deepEqual(r.calls, [
    "tmux -S /sock display-message -p -t %7 #{pane_id} #{pane_dead}",
    "tmux -S /sock capture-pane -p -t %7",
    "tmux -S /sock send-keys -t %7 Escape",
    "tmux -S /sock send-keys -t %7 -l -- 1",
    "tmux -S /sock send-keys -t %7 Enter",
  ]);
  // Another pane answering means this one has gone.
  const gone = paneOf(o, recorded({ "display-message": "%9 0\n" }).run);
  assert.equal(await gone.read(), undefined);
  const dead = paneOf(o, recorded({ "display-message": "%7 1\n", "capture-pane": "bye\n" }).run);
  assert.deepEqual(await dead.read(), { screen: "bye", ended: true });
});

test("a Rex block is read, and typed into, by its block ID on its own server", async () => {
  const r = recorded({ " capture ": "Trust?\n", " process": JSON.stringify({ child: { pid: 5 } }) });
  const o: Opened = { kind: "rex", rex: "rex", server: "unix:///s.sock", block: "block:b1", env: {} };
  const p = paneOf(o, r.run);
  assert.deepEqual(await p.read(), { screen: "Trust?", ended: false });
  await p.key("up");
  await p.text("y", false);
  assert.deepEqual(r.calls, [
    "rex --autostart=false -S unix:///s.sock capture -s block:b1 -b block:b1 --trim",
    "rex --autostart=false -S unix:///s.sock block call -b block:b1 process",
    'rex --autostart=false -S unix:///s.sock block call -b block:b1 write {"data":"\\u001b[A"}',
    'rex --autostart=false -S unix:///s.sock block call -b block:b1 write {"data":"y"}',
  ]);
  const ended = paneOf(o, recorded({ " capture ": "bye\n", " process": JSON.stringify({ last_exit: { exit_code: 1 } }) }).run);
  assert.deepEqual(await ended.read(), { screen: "bye", ended: true });
  const gone = paneOf(o, recorded({ " capture ": new Error('block target "block:b1" not found') }).run);
  assert.equal(await gone.read(), undefined);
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
