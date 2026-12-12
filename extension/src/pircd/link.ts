// A pi's link to its computer's pircd (docs/design.md, section 4): it
// connects to the account's socket, starts pircd if nothing answers,
// replaces one that has crashed or hung, and does what pircd says when it
// goes. After three failed starts in a row it connects directly, says so,
// and tries pircd again every minute.
import { spawn as spawnChild, type ChildProcess, type SpawnOptions } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { performance } from "node:perf_hooks";

import { StopReason, type PircdFrame, type PircdStatus, type PircdWelcome } from "@pirc/protocol/local";

import { buildsDir, publishBuild } from "./builds.ts";
import { alive, clearStale, LOCK_FILE, LOG_FILE, PID_FILE, privateDir, processId, readRecord, removeRecordOf, takeLock, thisSystem, type PircdPaths, type ProcessReader } from "./files.ts";
import { decodePircd, encodePi, LOCAL_LEGACY_MAX_VERSION, LOCAL_MIN_VERSION, readFrames, type PiFrameKind } from "./wire.ts";

export const PI_PING_MS = 3_000;
export const PI_MISSED = 3;
// How long a pi waits for a pircd to listen, or for a live one to answer.
export const LISTEN_WAIT_MS = 15_000;
export const RETRY_MS = 60_000;
export const SETTING_CHECK_MS = 10_000;
const FAILED_STARTS = 3;
const WELCOME_MS = 5_000;

export interface Expected {
  accountId: Uint8Array;
  signingKey: Uint8Array;
}

export type LinkState =
  | { kind: "connecting" }
  | { kind: "connected"; welcome: PircdWelcome }
  // Connected to the relay directly instead, and why.
  | { kind: "direct"; why: string }
  // pircd said the computer left its account: nothing is started.
  | { kind: "stopped"; why: string }
  | { kind: "closed" };

export interface LinkOptions {
  paths: PircdPaths;
  uid: number;
  instanceId: string;
  version: string;
  pid?: number;
  // The account this pi's own files name, read each time.
  expected: () => Expected | undefined;
  enabled: () => boolean;
  // pircd's command line, and the clean environment it starts with.
  command: () => string[];
  env: Record<string, string>;
  cwd: string;
  // Whether a systemd user manager runs (Linux), to start pircd in a scope of its own.
  systemd?: boolean;
  log: (line: string) => void;
  // Says something at pi's terminal.
  say: (text: string, level: "info" | "warning" | "error") => void;
  onState?: (s: LinkState) => void;
  // pircd's frames of version 2 and later: relay, request, pushed.
  onFrame?: (f: PircdFrame) => void;
  sys?: ProcessReader;
  // With the launcher on, the service manager runs pircd: this starts it,
  // resolving true, instead of a pi starting pircd itself; false when the
  // launcher is off or its item is not installed.
  startService?: () => Promise<boolean>;
  spawn?: (cmd: string, args: string[], o: SpawnOptions) => ChildProcess;
  random?: () => number;
  // This package's pircd bundle and its PiRC release, put in the
  // computer's builds folder when the link starts (builds.ts), so that the
  // newest installed pircd is the one that runs, whichever package
  // started it.
  build?: { version: string; file: string };
  // The highest local version offered: 4 for an adapter that speaks the
  // session model (Manifest, Snapshot, Events...), else 3.
  maxVersion?: number;
}

/** Where a socket's frames go after the welcome, and those that came with it. */
interface Reader {
  on: (f: PircdFrame) => void;
  bad: (why: string) => void;
  early: PircdFrame[];
}

export class PircdLink {
  state: LinkState = { kind: "connecting" };
  private socket?: Socket;
  private failures = 0;
  private timers = new Set<NodeJS.Timeout>();
  private pinger?: NodeJS.Timeout;
  private missed = 0;
  private lastTick = 0;
  private pingId = 0n;
  private stopReason?: StopReason;
  private running = false;
  private closed = false;
  private statusWaiters: ((s: PircdStatus | undefined) => void)[] = [];
  private readonly sys: ProcessReader;
  private readonly readers = new WeakMap<Socket, Reader>();

  constructor(private readonly o: LinkOptions) {
    this.sys = o.sys ?? thisSystem();
  }

  private get pidPath() {
    return join(this.o.paths.stateDir, PID_FILE);
  }

  private setState(s: LinkState): void {
    this.state = s;
    this.o.onState?.(s);
  }

  start(): void {
    if (this.o.build) {
      try {
        publishBuild(buildsDir(this.o.paths.stateDir), this.o.build.version, this.o.build.file);
      } catch (e) {
        this.o.log(`pircd: could not keep this build for the computer: ${(e as Error).message}`);
      }
    }
    void this.run();
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    clearInterval(this.pinger);
    this.socket?.destroy();
    this.setState({ kind: "closed" });
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    t.unref();
    this.timers.add(t);
  }

  /** Connects, starting pircd if needed; on failure counts it and tries again. */
  private async run(): Promise<void> {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      if (!this.o.enabled()) {
        this.setState({ kind: "direct", why: "pircd is turned off" });
        this.watchSetting();
        return;
      }
      this.setState({ kind: "connecting" });
      let socket: Socket | undefined;
      try {
        socket = await this.ensure();
      } catch (e) {
        this.o.log(`pircd: ${(e as Error).message}`);
      }
      if (this.closed) return void socket?.destroy();
      const welcome = socket && (await this.greet(socket));
      if (this.closed) return void socket?.destroy();
      if (!socket || !welcome) return this.failed(socket ? "pircd did not answer" : "pircd did not start");
      this.failures = 0;
      this.serve(socket, welcome);
    } finally {
      this.running = false;
    }
  }

  private failed(why: string): void {
    this.failures++;
    this.o.log(`pircd: ${why} (${this.failures} in a row)`);
    if (this.failures >= FAILED_STARTS) {
      if (this.state.kind !== "direct") this.o.say(`pirc: pircd failed to start ${this.failures} times; this pi connects directly and tries pircd again every minute (log: ${join(this.o.paths.stateDir, LOG_FILE)})`, "warning");
      this.setState({ kind: "direct", why: `pircd failed to start: ${why}` });
      this.later(RETRY_MS, () => void this.run());
      return;
    }
    this.later(1000 + (this.o.random ?? Math.random)() * 1000, () => void this.run());
  }

  // While pircd is off, or this pi went direct because it was told to,
  // it looks for the setting to come back.
  private watchSetting(): void {
    this.later(SETTING_CHECK_MS, () => {
      if (this.o.enabled()) void this.run();
      else this.watchSetting();
    });
  }

  private connectOnce(): Promise<Socket | undefined> {
    const path = readRecord(this.pidPath)?.socket || this.o.paths.socket;
    return new Promise((resolve) => {
      const s = connect(path);
      s.once("connect", () => {
        s.removeAllListeners("error");
        resolve(s);
      });
      s.once("error", () => resolve(undefined));
    });
  }

  private async waitConnect(ms: number): Promise<Socket | undefined> {
    const until = Date.now() + ms;
    for (;;) {
      const s = await this.connectOnce();
      if (s || Date.now() > until || this.closed) return s;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private me() {
    const id = processId(this.o.pid ?? process.pid, this.sys);
    if (!id) throw new Error("cannot read this process's own start time");
    return id;
  }

  /** A socket to a listening pircd, started by this pi if none runs. */
  private async ensure(): Promise<Socket | undefined> {
    const first = await this.connectOnce();
    if (first) return first;
    privateDir(this.o.paths.stateDir, this.o.uid);
    const release = await takeLock(join(this.o.paths.stateDir, LOCK_FILE), this.me(), { timeoutMs: 2 * LISTEN_WAIT_MS + 5_000, sys: this.sys });
    try {
      const again = await this.connectOnce();
      if (again) return again;
      const rec = readRecord(this.pidPath);
      if (rec && rec.pid && alive(rec, this.sys)) {
        // Live, but not answering yet: starting, or hung.
        const s = await this.waitConnect(LISTEN_WAIT_MS);
        if (s) return s;
        await this.kill(rec);
      } else {
        clearStale(this.pidPath, this.sys);
      }
      await this.begin();
      return await this.waitConnect(LISTEN_WAIT_MS);
    } finally {
      release();
    }
  }

  /** Kills a pircd if pircd.pid still names it, and clears its record. */
  private async kill(rec: { pid: number; start: string; boot: string }): Promise<void> {
    const now = readRecord(this.pidPath);
    if (!now || now.pid !== rec.pid || now.start !== rec.start || !alive(rec, this.sys)) return;
    this.o.log(`pircd ${rec.pid} is hung; replacing it`);
    try {
      process.kill(rec.pid, "SIGTERM");
    } catch {
      // Gone already.
    }
    await new Promise((r) => setTimeout(r, 2000));
    if (alive(rec, this.sys)) {
      try {
        process.kill(rec.pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
    removeRecordOf(this.pidPath, rec);
  }

  // The service, with the launcher on; else pircd, started here.
  private async begin(): Promise<void> {
    try {
      if (await this.o.startService?.()) {
        this.o.log("pircd: started the launcher's service");
        return;
      }
    } catch (e) {
      this.o.log(`pircd: the launcher's service did not start: ${(e as Error).message}`);
    }
    this.spawn();
  }

  private spawn(): void {
    const cmd = this.o.command();
    const log = openSync(join(this.o.paths.stateDir, LOG_FILE), "a", 0o600);
    const spawn = this.o.spawn ?? spawnChild;
    const opts: SpawnOptions = { detached: true, stdio: ["ignore", log, log], env: this.o.env, cwd: this.o.cwd };
    const plain = () => {
      // Through a shell that starts it and exits, so that pircd is no one's
      // child: Claude Code ends the whole tree of a process its plugin
      // opened (the bridge) when the session exits, detached or not.
      const [file, args] = !this.o.spawn && process.platform !== "win32" ? ["/bin/sh", ["-c", '"$@" &', "sh", ...cmd]] : [cmd[0]!, cmd.slice(1)];
      const c = spawn(file, args, opts);
      c.on("error", (e) => this.o.log(`pircd: ${e.message}`));
      c.unref();
    };
    try {
      if (this.o.systemd) {
        // In a scope of its own, so that closing the terminal that started
        // it (some run each tab in a scope) does not take pircd along.
        // systemd-run finds the user manager through XDG_RUNTIME_DIR,
        // which the clean environment leaves out.
        const c = spawn("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", ...cmd], { ...opts, env: { ...this.o.env, XDG_RUNTIME_DIR: `/run/user/${this.o.uid}` } });
        const began = Date.now();
        c.on("error", () => plain());
        c.on("exit", (code) => {
          if (code !== 0 && Date.now() - began < 2000) plain();
        });
        c.unref();
      } else plain();
      this.o.log(`pircd: started ${cmd.join(" ")}`);
    } finally {
      closeSync(log);
    }
  }

  private greet(socket: Socket): Promise<PircdWelcome | undefined> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        socket.destroy();
        resolve(undefined);
      }, WELCOME_MS);
      let settled = false;
      const done = (w: PircdWelcome | undefined) => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        socket.removeAllListeners("close");
        resolve(w);
      };
      socket.on("error", () => {});
      socket.on("close", () => done(undefined));
      // One reader for the socket's life: pircd sends its first frames
      // right after the welcome, often in the same read, so they are kept
      // for serve() rather than lost with a second reader.
      const early: PircdFrame[] = [];
      const reader: Reader = { on: (f) => early.push(f), bad: (why) => this.o.log(`pircd sent ${why}`), early };
      this.readers.set(socket, reader);
      readFrames(socket, decodePircd, (f) => {
        if (settled) return reader.on(f);
        if (f.kind.case === "welcome") return done(f.kind.value);
        if (f.kind.case === "refused") {
          this.o.say(`pirc: pircd refused this pi: ${f.kind.value.reason}`, "warning");
          socket.destroy();
        }
        done(undefined);
      }, (why) => (settled ? reader.bad(why) : done(undefined)));
      this.send(socket, { case: "hello", value: { minVersion: LOCAL_MIN_VERSION, maxVersion: this.o.maxVersion ?? LOCAL_LEGACY_MAX_VERSION, instanceId: this.o.instanceId, extensionVersion: this.o.version, pid: this.o.pid ?? process.pid } });
    });
  }

  private send(socket: Socket, kind: PiFrameKind): void {
    if (!socket.destroyed) socket.write(encodePi(kind));
  }

  /** Sends a frame to pircd; false if not connected. */
  sendFrame(kind: PiFrameKind): boolean {
    const s = this.socket;
    if (!s || s.destroyed) return false;
    s.write(encodePi(kind));
    return true;
  }

  private serve(socket: Socket, welcome: PircdWelcome): void {
    const want = this.o.expected();
    if (!want || !same(want.accountId, welcome.accountId) || !same(want.signingKey, welcome.signingKey)) {
      socket.destroy();
      this.o.say("pirc: the pircd running serves another account or key than this pi's account files; this pi connects directly (/pirc pircd restart replaces it)", "warning");
      this.setState({ kind: "direct", why: "pircd serves another account" });
      this.later(RETRY_MS, () => void this.run());
      return;
    }
    this.socket = socket;
    this.stopReason = undefined;
    this.setState({ kind: "connected", welcome });
    this.o.log(`pircd: connected to ${welcome.pircdVersion}, pid ${welcome.pid}, local version ${welcome.version}`);
    const reader = this.readers.get(socket);
    if (reader) {
      reader.on = (f) => this.frame(socket, f);
      for (const f of reader.early.splice(0)) {
        if (socket.destroyed || this.socket !== socket) break;
        this.frame(socket, f);
      }
    }
    socket.on("close", () => this.lost(socket, welcome));
    this.missed = 0;
    this.lastTick = performance.now();
    clearInterval(this.pinger);
    this.pinger = setInterval(() => this.tick(socket, welcome), PI_PING_MS);
    this.pinger.unref();
  }

  private frame(socket: Socket, f: PircdFrame): void {
    const k = f.kind;
    switch (k.case) {
      case "ping":
        return this.send(socket, { case: "pong", value: { id: k.value.id } });
      case "pong":
        this.missed = 0;
        return;
      case "stop":
        this.stopReason = k.value.reason;
        this.o.log(`pircd: stopping: ${k.value.detail}`);
        return;
      case "status": {
        const w = this.statusWaiters.shift();
        w?.(k.value);
        return;
      }
      default:
        this.o.onFrame?.(f);
    }
  }

  // Pings in monotonic time: a computer waking from sleep is not silence.
  private tick(socket: Socket, welcome: PircdWelcome): void {
    const now = performance.now();
    const slept = now - this.lastTick > 3 * PI_PING_MS;
    this.lastTick = now;
    if (slept) this.missed = 0;
    if (this.missed >= PI_MISSED) {
      clearInterval(this.pinger);
      this.o.log(`pircd ${welcome.pid} answers no pings`);
      socket.removeAllListeners("close");
      socket.destroy();
      this.socket = undefined;
      void this.replaceHung(welcome);
      return;
    }
    this.missed++;
    this.send(socket, { case: "ping", value: { id: ++this.pingId } });
  }

  private async replaceHung(welcome: PircdWelcome): Promise<void> {
    try {
      privateDir(this.o.paths.stateDir, this.o.uid);
      const release = await takeLock(join(this.o.paths.stateDir, LOCK_FILE), this.me(), { timeoutMs: 2 * LISTEN_WAIT_MS + 5_000, sys: this.sys });
      try {
        // Only if pircd.pid still names the hung one: a second pi must not
        // kill its replacement.
        const rec = readRecord(this.pidPath);
        if (rec && rec.pid === welcome.pid) await this.kill(rec);
      } finally {
        release();
      }
    } catch (e) {
      this.o.log(`pircd: ${(e as Error).message}`);
    }
    void this.run();
  }

  private lost(socket: Socket, _welcome: PircdWelcome): void {
    if (this.socket !== socket) return;
    this.socket = undefined;
    clearInterval(this.pinger);
    for (const w of this.statusWaiters.splice(0)) w(undefined);
    if (this.closed) return;
    const reason = this.stopReason;
    if (reason === StopReason.STOP) {
      this.setState({ kind: "stopped", why: "pircd stopped: this computer left its account" });
      return;
    }
    if (reason === StopReason.DIRECT) {
      // Still on here: pircd could not start (its account files), and is
      // tried again in a minute rather than at the next look.
      if (this.o.enabled()) {
        this.setState({ kind: "direct", why: "pircd could not start; tried again in a minute" });
        this.later(RETRY_MS, () => void this.run());
        return;
      }
      this.setState({ kind: "direct", why: "pircd is turned off" });
      this.watchSetting();
      return;
    }
    // A crash, or a restart: after a moment, so that not every pi races
    // for the lock at once.
    this.setState({ kind: "connecting" });
    this.later((this.o.random ?? Math.random)() * 500, () => void this.run());
  }

  /** pircd's own account of itself, or undefined if not connected. */
  status(timeoutMs = 2000): Promise<PircdStatus | undefined> {
    const s = this.socket;
    if (!s) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        const i = this.statusWaiters.indexOf(w);
        if (i >= 0) this.statusWaiters.splice(i, 1);
        resolve(undefined);
      }, timeoutMs);
      const w = (st: PircdStatus | undefined) => {
        clearTimeout(t);
        resolve(st);
      };
      this.statusWaiters.push(w);
      this.send(s, { case: "status", value: {} });
    });
  }

  /**
   * Stops the running pircd and starts one from this pi's own install:
   * the way to move between installs, or to replace one that serves
   * another account.
   */
  async restart(): Promise<void> {
    privateDir(this.o.paths.stateDir, this.o.uid);
    const release = await takeLock(join(this.o.paths.stateDir, LOCK_FILE), this.me(), { timeoutMs: 2 * LISTEN_WAIT_MS + 5_000, sys: this.sys });
    try {
      const rec = readRecord(this.pidPath);
      if (rec && rec.pid && alive(rec, this.sys)) {
        try {
          process.kill(rec.pid, "SIGTERM");
        } catch {
          // Gone already.
        }
        const until = Date.now() + 5000;
        while (alive(rec, this.sys) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
        if (alive(rec, this.sys)) process.kill(rec.pid, "SIGKILL");
        removeRecordOf(this.pidPath, rec);
      } else clearStale(this.pidPath, this.sys);
      this.spawn();
      // Held until it listens, as ensure() does: the other pis, which lost
      // the one stopped, would otherwise each start one of their own meanwhile.
      (await this.waitConnect(LISTEN_WAIT_MS))?.destroy();
    } finally {
      release();
    }
    this.failures = 0;
    if (!this.socket && !this.running) void this.run();
  }

  /** A line for /pirc status. */
  describe(): string {
    const s = this.state;
    switch (s.kind) {
      case "connecting":
        return "pircd: connecting";
      case "connected":
        return `pircd: connected, ${s.welcome.pircdVersion}, pid ${s.welcome.pid}`;
      case "direct":
        return `pircd: not used (${s.why}); connected directly`;
      case "stopped":
        return `pircd: ${s.why}`;
      case "closed":
        return "pircd: closed";
    }
  }
}

function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/**
 * The environment pircd starts with: nothing of the pi that happened to
 * start it but its settings (PIRC_MODEL included, either way). With the
 * session model, a registration token too: that pircd enrols on a
 * self-hosted relay.
 */
export function cleanEnv(env: NodeJS.ProcessEnv, model = false): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "USER", "LANG", "TMPDIR", "PIRC_CONFIG", "PIRC_PIRCD", "PIRC_MODEL", ...(model ? ["PIRC_TOKEN"] : [])]) {
    const v = env[k];
    if (v) out[k] = v;
  }
  return out;
}

/** pircd's command: the published bundle, else the source. */
export function pircdCommand(root: string, node: string): string[] {
  const bundle = join(root, "pircd.js");
  if (existsSync(bundle)) return [node, bundle];
  return [node, "--experimental-transform-types", "--no-warnings", join(root, "pircd-cli.ts")];
}
