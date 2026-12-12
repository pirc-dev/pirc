// pircd's life (docs/design.md, section 4): where its files go, the
// records and lock that tell a live pircd from a leftover, and real pircd
// processes started by pis: shared, replaced after a crash or a hang,
// gone when idle, and left when turned off.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { accountFolder, accountId, computer, phone, v1, version } from "./account-fixture.ts";
import { pircdSettings } from "../src/config.ts";
import { alive, clearStale, createRecord, folderId, PID_FILE, pircdPaths, privateDir, processId, readRecord, takeLock, type Platform, type ProcessReader } from "../src/pircd/files.ts";
import { cleanEnv, pircdCommand, PircdLink, type LinkState } from "../src/pircd/link.ts";
import { chooseVersion, decodePi, encodePircd, readFrames } from "../src/pircd/wire.ts";
import { RelayMode, StopReason, type PircdFrame } from "@pirc/protocol/local";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
const uid = userInfo().uid;

function platform(over: Partial<Platform>): Platform {
  return { platform: "linux", uid: 1000, home: "/home/a", darwinTemp: () => "/var/folders/xy/T", ownsDir: () => true, ...over };
}

test("the socket goes in the runtime folder when it is the person's, else in /tmp, and the state under the home folder", () => {
  const id = folderId("/home/a/.config/pirc/host.json");
  assert.deepEqual(pircdPaths("/home/a/.config/pirc/host.json", {}, platform({})), {
    id,
    socketDir: `/run/user/1000/pirc/${id}`,
    socket: `/run/user/1000/pirc/${id}/pircd.sock`,
    stateDir: `/home/a/.local/state/pirc/pircd/${id}`,
  });
  assert.equal(pircdPaths("/home/a/.config/pirc/host.json", {}, platform({ ownsDir: () => false })).socketDir, `/tmp/pirc-1000/${id}`);
  const mac = pircdPaths("/home/a/.config/pirc/host.json", {}, platform({ platform: "darwin", home: "/Users/a" }));
  assert.equal(mac.socketDir, `/var/folders/xy/T/pirc/${id}`);
  assert.equal(mac.stateDir, `/Users/a/Library/Application Support/pirc/pircd/${id}`);
  const set = pircdPaths("/home/a/.config/pirc/host.json", { socketDir: "/s", stateDir: "/t" }, platform({}));
  assert.equal(set.socket, `/s/${id}/pircd.sock`);
  assert.equal(set.stateDir, `/t/${id}`);
  assert.notEqual(folderId("/home/b/.config/pirc/host.json"), id, "two account folders, two pircds");
});

test("an account folder reached through a link is the same folder", () => {
  const t = mkdtempSync(join(tmpdir(), "pircd-"));
  mkdirSync(join(t, "real"));
  symlinkSync(join(t, "real"), join(t, "link"));
  assert.equal(folderId(join(t, "link", "host.json")), folderId(join(t, "real", "host.json")));
});

test("pircd's folders are refused when open to others or a link", () => {
  const t = mkdtempSync(join(tmpdir(), "pircd-"));
  const open = join(t, "open");
  mkdirSync(open, { mode: 0o755 });
  chmodSync(open, 0o755);
  assert.throws(() => privateDir(open, uid), /open to other users/);
  mkdirSync(join(t, "elsewhere"), { mode: 0o700 });
  symlinkSync(join(t, "elsewhere"), join(t, "linked"));
  assert.throws(() => privateDir(join(t, "linked"), uid), /not a folder/);
  privateDir(join(t, "fine", "deeper"), uid, true);
  assert.throws(() => privateDir(join(t, "x"), uid + 1), /belongs to another user/);
});

test("a record is made only once, and a dead process's record is cleared", () => {
  const t = mkdtempSync(join(tmpdir(), "pircd-"));
  const path = join(t, PID_FILE);
  const me = processId(process.pid)!;
  assert.ok(createRecord(path, { ...me, socket: "/s" }));
  assert.ok(!createRecord(path, me));
  assert.equal(readRecord(path)?.socket, "/s");
  assert.ok(!clearStale(path), "a live process keeps its record");
  writeFileSync(path, JSON.stringify({ pid: me.pid, start: "another start", boot: me.boot }));
  assert.ok(clearStale(path), "the same ID, started at another time, is another process");
  assert.ok(!existsSync(path));
  writeFileSync(path, JSON.stringify({ ...me, boot: "an earlier boot" }));
  assert.ok(!alive(readRecord(path)!));
  assert.ok(clearStale(path));
});

test("the start lock waits for a live holder and takes one whose holder is gone", async () => {
  const t = mkdtempSync(join(tmpdir(), "pircd-"));
  const path = join(t, "start.lock");
  const me = processId(process.pid)!;
  const release = await takeLock(path, me);
  await assert.rejects(takeLock(path, { ...me, pid: me.pid }, { timeoutMs: 200 }), /held by another process/);
  release();
  writeFileSync(path, JSON.stringify({ pid: 999_999, start: "x", boot: me.boot }));
  const dead: ProcessReader = { startOf: (pid) => (pid === 999_999 ? undefined : processId(pid)?.start), boot: () => me.boot };
  const again = await takeLock(path, me, { sys: dead, timeoutMs: 1000 });
  assert.equal(readRecord(path)?.pid, me.pid);
  again();
  assert.ok(!existsSync(path));
});

test("clearing a stale record never removes one another process made in its place", () => {
  const t = mkdtempSync(join(tmpdir(), "pircd-"));
  const path = join(t, "host.json.lock");
  const me = processId(process.pid)!;
  writeFileSync(path, JSON.stringify({ pid: 999_999, start: "x", boot: me.boot }));
  // While this process judges the record stale, another clears it and takes the lock.
  let raced = false;
  const sys: ProcessReader = {
    boot: () => me.boot,
    startOf: (pid) => {
      if (pid === 999_999) {
        if (!raced) {
          raced = true;
          unlinkSync(path);
          assert.ok(createRecord(path, me));
        }
        return undefined;
      }
      return processId(pid)?.start;
    },
  };
  assert.equal(clearStale(path, sys), false);
  assert.deepEqual(readRecord(path), me, "the new holder keeps its lock");
  assert.ok(!existsSync(`${path}.clear`), "the guard is let go");
  // A stale guard, left by a process that died holding it, is cleared too.
  rmSync(path);
  writeFileSync(path, JSON.stringify({ pid: 999_999, start: "x", boot: me.boot }));
  writeFileSync(`${path}.clear`, JSON.stringify({ pid: 999_999, start: "x", boot: me.boot }));
  const dead: ProcessReader = { boot: () => me.boot, startOf: (pid) => (pid === 999_999 ? undefined : processId(pid)?.start) };
  assert.equal(clearStale(path, dead), true);
  assert.ok(!existsSync(path) && !existsSync(`${path}.clear`));
});

test("the local link uses the highest version both sides speak", () => {
  assert.equal(chooseVersion(1, 3, 1, 2), 2);
  assert.equal(chooseVersion(2, 2, 1, 1), undefined);
  assert.equal(chooseVersion(1, 1, 1, 1), 1);
});

// --- Real pircd processes ---------------------------------------------

// A real account, with its list, at a relay that is not there: pircd
// keeps trying to log in, which these tests do not need.
function setup(idleSeconds = 1) {
  const { config: t } = accountFolder([{ counter: 1n, bytes: v1 }, { counter: 2n, bytes: version(2n, [phone, computer]) }], "ws://127.0.0.1:9");
  const config = join(t, "host.json");
  writeFileSync(config, JSON.stringify({ pircd: true, pircdIdleSeconds: idleSeconds, pircdSocketDir: join(t, "run"), pircdStateDir: join(t, "state") }));
  return { t, config, paths: pircdPaths(config, pircdSettings(config)) };
}

const ACCOUNT = { accountId };

async function signingKey(): Promise<Uint8Array> {
  return computer.signingKey;
}

function link(s: ReturnType<typeof setup>, name: string, key: Uint8Array, over: { expected?: Uint8Array } = {}) {
  const said: string[] = [];
  const states: LinkState[] = [];
  const frames: PircdFrame[] = [];
  const l = new PircdLink({
    paths: s.paths,
    uid,
    instanceId: name,
    version: "test",
    expected: () => ({ accountId: ACCOUNT.accountId, signingKey: over.expected ?? key }),
    enabled: () => pircdSettings(s.config).enabled,
    command: () => pircdCommand(SRC, process.execPath),
    env: { ...cleanEnv(process.env), PIRC_CONFIG: s.config },
    cwd: s.t,
    log: () => {},
    say: (text) => said.push(text),
    onState: (st) => states.push(st),
    onFrame: (f) => frames.push(f),
  });
  l.start();
  return { l, said, states, frames };
}

async function until<T>(what: string, f: () => T | undefined | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

const pidOf = (l: PircdLink) => (l.state.kind === "connected" ? l.state.welcome.pid : undefined);

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe("pircd processes", { concurrency: true }, () => {
  test("pis share one pircd, which a crash replaces and the last pi's leaving ends", async () => {
    const s = setup(1);
    const key = await signingKey();
    const a = link(s, "aaaaaaaaaaaaaaaa", key);
    const b = link(s, "bbbbbbbbbbbbbbbb", key);
    const first = await until("both pis connected", () => pidOf(a.l) && pidOf(b.l) && pidOf(a.l) === pidOf(b.l) && pidOf(a.l));
    const st = await a.l.status();
    assert.equal(st?.pis, 2);
    assert.equal(readRecord(join(s.paths.stateDir, PID_FILE))?.socket, s.paths.socket);
    const instance = readFileSync(join(s.paths.stateDir, "instance"), "utf8").trim();

    process.kill(first, "SIGKILL");
    const second = await until("a new pircd after the crash", () => pidOf(a.l) && pidOf(a.l) !== first && pidOf(b.l) === pidOf(a.l) && pidOf(a.l));
    assert.notEqual(second, first);
    assert.equal(a.l.state.kind === "connected" && a.l.state.welcome.instanceId, instance, "the instance is kept across restarts");

    a.l.close();
    b.l.close();
    await until("pircd gone when idle", () => gone(second));
    assert.ok(!existsSync(join(s.paths.stateDir, PID_FILE)));
    assert.ok(!existsSync(s.paths.socket));
  });

  test("a restart keeps the start lock until its pircd listens, so the pis that lost the old one join it", async () => {
    const s = setup(30);
    const key = await signingKey();
    const a = link(s, "iiiiiiiiiiiiiiii", key);
    const b = link(s, "jjjjjjjjjjjjjjjj", key);
    const first = await until("both connected", () => pidOf(a.l) && pidOf(b.l) === pidOf(a.l) && pidOf(a.l));
    try {
      await a.l.restart();
      const rec = readRecord(join(s.paths.stateDir, PID_FILE));
      assert.ok(rec && rec.pid !== first && !gone(rec.pid), "the new pircd is up once restart returns");
      await until("both on the new pircd", () => pidOf(a.l) === rec.pid && pidOf(b.l) === rec.pid);
      await new Promise((r) => setTimeout(r, 1500));
      assert.ok(!gone(rec.pid), "and it stays: no pi started another");
      assert.equal(readRecord(join(s.paths.stateDir, PID_FILE))?.pid, rec.pid);
    } finally {
      a.l.close();
      b.l.close();
      const p = readRecord(join(s.paths.stateDir, PID_FILE));
      if (p) process.kill(p.pid, "SIGTERM");
    }
  });

  test("a hung pircd is replaced", async () => {
    const s = setup(30);
    const key = await signingKey();
    const a = link(s, "cccccccccccccccc", key);
    const first = await until("connected", () => pidOf(a.l));
    process.kill(first, "SIGSTOP");
    try {
      const second = await until("a replacement", () => pidOf(a.l) !== first && pidOf(a.l), 40_000);
      assert.notEqual(second, first);
      await until("the hung one killed", () => gone(first), 10_000);
    } finally {
      try {
        process.kill(first, "SIGKILL");
      } catch {
        // Gone.
      }
      a.l.close();
      const p = readRecord(join(s.paths.stateDir, PID_FILE));
      if (p) process.kill(p.pid, "SIGTERM");
    }
  });

  test("turned off, pircd tells its pis to connect directly and exits", async () => {
    const s = setup(30);
    const key = await signingKey();
    const a = link(s, "dddddddddddddddd", key);
    const pid = await until("connected", () => pidOf(a.l));
    writeFileSync(s.config, JSON.stringify({ ...JSON.parse(readFileSync(s.config, "utf8")), pircd: false }));
    await until("direct", () => a.l.state.kind === "direct", 20_000);
    await until("pircd gone", () => gone(pid));
    a.l.close();
  });

  test("a pircd that could not start while still on is tried again in a minute, not at every look at the setting", async () => {
    const s = setup(30);
    const key = await signingKey();
    privateDir(s.paths.socketDir, uid, true);
    // A pircd that welcomes each pi, then stops telling it to connect directly.
    let welcomed = 0;
    const server = createServer((sock) => {
      readFrames(sock, decodePi, (f) => {
        if (f.kind.case !== "hello") return;
        welcomed++;
        sock.write(encodePircd({ case: "welcome", value: { version: 3, accountId: ACCOUNT.accountId, signingKey: key, pircdVersion: "test", instanceId: "0123456789abcdef", pid: process.pid } }));
        setTimeout(() => {
          sock.write(encodePircd({ case: "stop", value: { reason: StopReason.DIRECT, detail: "the account files: unreadable" } }));
          sock.end();
        }, 300);
      }, () => {});
    });
    await new Promise<void>((r) => server.listen(s.paths.socket, r));
    try {
      const a = link(s, "gggggggggggggggg", key);
      await until("direct", () => a.l.state.kind === "direct" && welcomed === 1);
      await new Promise((r) => setTimeout(r, 25_000));
      assert.equal(welcomed, 1, "not tried again within the minute");
      a.l.close();
    } finally {
      server.close();
    }
  });

  test("frames pircd sends in the same read as its welcome reach the pi, after it is connected", async () => {
    const s = setup(30);
    const key = await signingKey();
    privateDir(s.paths.socketDir, uid, true);
    const server = createServer((sock) => {
      readFrames(sock, decodePi, (f) => {
        if (f.kind.case !== "hello") return;
        // The welcome and the relay's state in one write, as pircd's often arrive.
        sock.write(Buffer.concat([
          encodePircd({ case: "welcome", value: { version: 3, accountId: ACCOUNT.accountId, signingKey: key, pircdVersion: "test", instanceId: "0123456789abcdef", pid: process.pid } }),
          encodePircd({ case: "relay", value: { mode: RelayMode.CARRIED, state: "ready", origin: "wss://relay.example" } }),
        ]));
      }, () => {});
    });
    await new Promise<void>((r) => server.listen(s.paths.socket, r));
    try {
      const a = link(s, "hhhhhhhhhhhhhhhh", key);
      const relay = await until("the relay's state", () => a.frames.find((f) => f.kind.case === "relay"));
      assert.equal(relay.kind.case === "relay" && relay.kind.value.state, "ready");
      assert.equal(a.states.at(-1)?.kind, "connected", "the frame comes once the link is connected");
      a.l.close();
    } finally {
      server.close();
    }
  });

  test("a pi whose account files name another key does not use the pircd running", async () => {
    const s = setup(1);
    const key = await signingKey();
    const a = link(s, "eeeeeeeeeeeeeeee", key);
    await until("connected", () => pidOf(a.l));
    const b = link(s, "ffffffffffffffff", key, { expected: new Uint8Array(32).fill(3) });
    await until("refused", () => b.l.state.kind === "direct");
    assert.match(b.said.join("\n"), /serves another account or key/);
    a.l.close();
    b.l.close();
  });
});

test("the pircd a pi starts: PIRC_MODEL either way, a registration token only with the model", () => {
  const env = { PATH: "/bin", PIRC_MODEL: "0", PIRC_TOKEN: "t", OTHER: "x" };
  assert.deepEqual(cleanEnv(env), { PATH: "/bin", PIRC_MODEL: "0" });
  assert.deepEqual(cleanEnv(env, true), { PATH: "/bin", PIRC_MODEL: "0", PIRC_TOKEN: "t" });
});
