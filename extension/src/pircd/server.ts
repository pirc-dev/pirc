// pircd: one process per account folder and computer, holding what the
// computer shares (docs/design.md, section 4). This part is its life: it
// claims pircd.pid, binds its socket, greets pis, pings them, keeps its
// socket from cleaners, and goes when it should, telling the pis what to
// do next.
import { randomBytes } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";

import { StopReason, type PiFrame } from "@pirc/protocol/local";

import { folderIdentity, hasAccount } from "../account.ts";
import type { Carry, CarriedPi } from "./carry.ts";
import { clearStale, createRecord, INSTANCE_FILE, LOG_FILE, PID_FILE, privateDir, processId, readRecord, removeRecordOf, type PircdPaths, type PidRecord, type ProcessReader, thisSystem, alive } from "./files.ts";
import type { AdapterLink } from "./model.ts";
import { chooseVersion, decodePi, encodePircd, LOCAL_LEGACY_MAX_VERSION, LOCAL_MAX_VERSION, LOCAL_MIN_VERSION, MODEL_MINOR, readFrames, type PircdFrameKind } from "./wire.ts";

export const PING_MS = 15_000;
export const MISSED_PINGS = 3;
export const TOUCH_MS = 10_000;
export const HELLO_MS = 5_000;
const NO_PI = "no pi is left";
const LOG_LIMIT = 1024 * 1024;

export interface Served {
  accountId: Uint8Array;
  signingKey: Uint8Array;
}

export interface PircdOptions {
  paths: PircdPaths;
  version: string;
  // How long it stays after the last pi; 0 exits at once.
  idleMs: number;
  // None on a self-hosted relay: the welcome then names no account.
  account?: Served;
  // The session model off (host.json "model"): pis are taken at local
  // version 3 at most. On when unset.
  model?: boolean;
  // Why pircd should go now, checked every 10 seconds: on a self-hosted
  // relay, host.json names another relay or none.
  moved?: () => string | undefined;
  // The account folder, watched for a leave or a new join.
  accountDir: string;
  // Whether pircd is still turned on (host.json, read each time).
  enabled: () => boolean;
  // Whether a different build is now installed where this one runs from.
  updated: () => boolean;
  uid: number;
  sys?: ProcessReader;
  log?: (line: string) => void;
  // Called once it has gone, with the exit code: 0 to stay down, 75 to
  // be started again.
  exit: (code: number) => void;
  // What carries the pis' sessions on the relay (local version 2), made
  // with pircd's instance; a computer left or removed stops pircd.
  carry?: (instanceId: string, ended: (why: string) => void) => Carry;
  // Run by the launcher's service (launchd or systemd) rather than a pi:
  // it never idles out, asks a pi-started pircd to stand down, and exits
  // 75 when it should be started again.
  service?: boolean;
  // Whether "launcher": true is set now (host.json, read each time).
  launcher?: () => boolean;
  // Every check (10 seconds), for work of the service's own: the daily pi update.
  everyCheck?: () => void;
}

// How long a service-started pircd waits for a pi-started one to go.
export const STAND_DOWN_MS = 10_000;

interface Pi {
  socket: Socket;
  instanceId?: string;
  version?: number;
  missed: number;
  pingId: bigint;
  // At version 2 and later, what pircd carries of it.
  carried?: CarriedPi;
  // At version 4, its sessions in the model.
  adapter?: AdapterLink;
}

export class Pircd {
  private server?: Server;
  private inode?: number;
  private readonly pis = new Set<Pi>();
  private readonly me: PidRecord;
  private readonly sys: ProcessReader;
  private readonly identity: string | undefined;
  private idle?: NodeJS.Timeout;
  private timers: NodeJS.Timeout[] = [];
  private gone = false;
  private carry?: Carry;
  private launcherWas = false;
  readonly instanceId: string;
  readonly startedMs = Date.now();

  constructor(private readonly o: PircdOptions) {
    this.sys = o.sys ?? thisSystem();
    const id = processId(process.pid, this.sys);
    if (!id) throw new Error("cannot read this process's own start time");
    this.me = { ...id, socket: o.paths.socket, version: o.version };
    this.identity = folderIdentity(o.accountDir);
    privateDir(o.paths.stateDir, o.uid);
    this.instanceId = keptInstance(join(o.paths.stateDir, INSTANCE_FILE));
  }

  log(line: string): void {
    (this.o.log ?? console.log)(`${new Date().toISOString()} ${line}`);
  }

  /**
   * Claims pircd.pid and binds. Resolves false, having exited, if another
   * live pircd has it.
   */
  async start(): Promise<boolean> {
    const pidPath = join(this.o.paths.stateDir, PID_FILE);
    if (this.o.service && !(await this.standDown(pidPath))) {
      this.log("the pircd running did not stand down; the service starts this again");
      this.o.exit(75);
      return false;
    }
    for (let i = 0; ; i++) {
      if (createRecord(pidPath, this.me)) break;
      if (!clearStale(pidPath, this.sys) || i > 5) {
        this.log(`another pircd runs (${readRecord(pidPath)?.pid}); exiting`);
        // The service's own is tried again; a pi's makes way.
        this.o.exit(this.o.service ? 75 : 0);
        return false;
      }
    }
    this.launcherWas = this.o.launcher?.() ?? false;
    if (this.o.carry) {
      this.carry = this.o.carry(this.instanceId, (why) => this.stop(StopReason.STOP, why, 0));
      void this.carry.start().catch((e) => {
        this.log(`relay: ${(e as Error).message}`);
        this.stop(StopReason.DIRECT, `the account files: ${(e as Error).message}`, 0);
      });
    }
    await this.bind();
    this.log(`pircd ${this.o.version} listening on ${this.o.paths.socket}, pid ${process.pid}, instance ${this.instanceId}`);
    this.armIdle();
    this.timers.push(setInterval(() => this.pingAll(), PING_MS));
    this.timers.push(setInterval(() => this.tick(), TOUCH_MS));
    process.on("SIGTERM", () => this.stop(StopReason.RECONNECT, "pircd was asked to stop", 0));
    process.on("SIGINT", () => this.stop(StopReason.RECONNECT, "pircd was interrupted", 0));
    return true;
  }

  // A pircd a pi started, running when the service starts one (the
  // launcher just turned on), is asked to stand down with reconnect
  // (SIGTERM): true once it has gone, or none ran.
  private async standDown(pidPath: string): Promise<boolean> {
    const r = readRecord(pidPath);
    if (!r || !r.pid || !alive(r, this.sys)) return true;
    this.log(`asking pircd ${r.pid} to stand down for the service's`);
    try {
      process.kill(r.pid, "SIGTERM");
    } catch {
      // Gone already.
    }
    const until = Date.now() + STAND_DOWN_MS;
    while (Date.now() < until) {
      const now = readRecord(pidPath);
      if (!now || now.pid !== r.pid || !alive(r, this.sys)) return true;
      await new Promise((res) => setTimeout(res, 100));
    }
    return false;
  }

  private async bind(): Promise<void> {
    privateDir(this.o.paths.socketDir, this.o.uid, true);
    // Only the pircd that holds pircd.pid removes what is at the path.
    try {
      unlinkSync(this.o.paths.socket);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const server = createServer((s) => this.accept(s));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.o.paths.socket, () => {
        server.off("error", reject);
        resolve();
      });
    });
    server.on("error", (e) => this.log(`socket: ${e.message}`));
    this.server = server;
    this.inode = statSync(this.o.paths.socket).ino;
  }

  // Node removes a Unix socket's path whenever its server closes, even if
  // another socket is there by then: close it only if the path is still
  // ours, or gone.
  private closeServer(): void {
    const s = this.server;
    if (!s) return;
    this.server = undefined;
    let ours = true;
    try {
      ours = statSync(this.o.paths.socket).ino === this.inode;
    } catch {
      ours = true;
    }
    if (ours) s.close();
    else {
      // Stop accepting without touching the path: unref, and let the
      // process's exit drop it.
      s.unref();
    }
  }

  private accept(socket: Socket): void {
    const pi: Pi = { socket, missed: 0, pingId: 0n };
    this.pis.add(pi);
    this.armIdle();
    const hello = setTimeout(() => {
      if (pi.version === undefined) socket.destroy();
    }, HELLO_MS);
    readFrames(socket, decodePi, (f) => this.frame(pi, f), (why) => this.log(`pi ${pi.instanceId ?? "?"} sent ${why}`));
    socket.on("error", () => {});
    socket.on("close", () => {
      clearTimeout(hello);
      this.pis.delete(pi);
      if (pi.carried) this.carry?.remove(pi.carried);
      if (pi.adapter) this.carry?.model.adapterClosed(pi.adapter);
      if (pi.version !== undefined) this.log(`pi ${pi.instanceId} left (${this.connected()} connected)`);
      this.armIdle();
    });
  }

  private send(pi: Pi, kind: PircdFrameKind): void {
    if (!pi.socket.destroyed) pi.socket.write(encodePircd(kind));
  }

  private frame(pi: Pi, f: PiFrame): void {
    const k = f.kind;
    if (pi.version === undefined) {
      if (k.case !== "hello") return void pi.socket.destroy();
      const max = this.o.model === false ? LOCAL_LEGACY_MAX_VERSION : LOCAL_MAX_VERSION;
      const v = chooseVersion(k.value.minVersion, k.value.maxVersion, LOCAL_MIN_VERSION, max);
      if (v === undefined) {
        const older = k.value.maxVersion < LOCAL_MIN_VERSION;
        this.send(pi, { case: "refused", value: { minVersion: LOCAL_MIN_VERSION, maxVersion: max, reason: older ? "this pi's PiRC is older than pircd's: /reload it" : "pircd is older than this pi's PiRC: /pirc pircd restart" } });
        pi.socket.end();
        return;
      }
      pi.version = v;
      pi.instanceId = k.value.instanceId;
      this.send(pi, { case: "welcome", value: { version: v, accountId: this.o.account?.accountId ?? new Uint8Array(), signingKey: this.o.account?.signingKey ?? new Uint8Array(), pircdVersion: this.o.version, instanceId: this.instanceId, pid: process.pid, minor: v >= 4 ? MODEL_MINOR : 0 } });
      this.log(`pi ${pi.instanceId} (PiRC ${k.value.extensionVersion}, pid ${k.value.pid}) connected at version ${v} (${this.connected()} connected)`);
      if (v >= 2 && this.carry && pi.instanceId) {
        pi.carried = { instanceId: pi.instanceId, version: v, send: (kind) => this.send(pi, kind), sessions: new Map(), at: 0 };
        this.carry.add(pi.carried);
      }
      if (v >= 4 && this.carry && pi.instanceId) {
        pi.adapter = { instance: pi.instanceId, version: v, send: (kind) => this.send(pi, kind) };
        this.carry.model.adapterConnected(pi.adapter);
      }
      return;
    }
    switch (k.case) {
      case "ping":
        return this.send(pi, { case: "pong", value: { id: k.value.id } });
      case "pong":
        pi.missed = 0;
        return;
      case "status":
        return this.send(pi, { case: "status", value: { version: this.o.version, startedMs: BigInt(this.startedMs), pis: this.connected(), channels: this.carry?.channels ?? 0, pid: process.pid } });
      case "accountChanged":
        return this.tick();
      case "announce":
      case "sessionGone":
      case "broadcast":
      case "reply":
        if (pi.carried) this.carry?.frame(pi.carried, f);
        return;
      case "manifest":
      case "snapshot":
      case "events":
      case "commandReply":
      case "historyPage":
      case "pastSessionsReply":
        if (pi.adapter) this.carry?.model.adapterFrame(pi.adapter, f);
        return;
      case "keptReplies":
        if (pi.adapter) this.carry?.keep(k.value.replies);
        return;
      case "report": {
        const r = k.value;
        this.log(`pi ${pi.instanceId} reports ${r.rex ? `Rex session ${r.rex.sessionId}` : r.herdr ? `herdr workspace ${r.herdr.workspace}` : r.tmux ? `tmux session ${r.tmux.session}` : "no multiplexer"}, pi ${r.command.join(" ")}`);
        if (pi.carried && pi.version >= 3) this.carry?.frame(pi.carried, f);
        return;
      }
    }
  }

  private connected(): number {
    let n = 0;
    for (const p of this.pis) if (p.version !== undefined) n++;
    return n;
  }

  // A pi that answers no ping three times running is frozen (Ctrl+Z, a
  // debugger): it is let go, and comes back when it resumes.
  private pingAll(): void {
    for (const pi of this.pis) {
      if (pi.version === undefined) continue;
      if (pi.missed >= MISSED_PINGS) {
        this.log(`pi ${pi.instanceId} answers no pings; let go`);
        pi.socket.destroy();
        continue;
      }
      pi.missed++;
      this.send(pi, { case: "ping", value: { id: ++pi.pingId } });
    }
  }

  private armIdle(): void {
    clearTimeout(this.idle);
    this.idle = undefined;
    // The launcher's service never idles out.
    if (this.gone || this.pis.size > 0 || this.o.service) return;
    this.idle = setTimeout(() => this.stop(StopReason.RECONNECT, NO_PI, 0, true, true), this.o.idleMs);
  }

  // Every 10 seconds: the socket's times kept fresh against cleaners and
  // made again if removed, the setting and the account folder rechecked,
  // and a newer install taken up.
  private tick(): void {
    if (this.gone) return;
    try {
      const launcher = this.o.launcher?.() ?? false;
      // The launcher's service runs on with pircd off, only to launch.
      if (!this.o.enabled() && !(this.o.service && launcher)) return this.stop(StopReason.DIRECT, "pircd was turned off", 0);
      // The launcher turned off: the service's pircd goes, and the pis start their own.
      if (this.o.service && !launcher) return this.stop(StopReason.RECONNECT, "the launcher was turned off", 0);
      if (launcher !== this.launcherWas) {
        this.launcherWas = launcher;
        this.carry?.announceOwn();
      }
      // Left: nothing to start. Joined another: the pis start a pircd for it.
      if (folderIdentity(this.o.accountDir) !== this.identity) {
        return hasAccount(this.o.accountDir) ? this.stop(StopReason.RECONNECT, "this computer joined another account", this.o.service ? 75 : 0) : this.stop(StopReason.STOP, "this computer left its account", 0);
      }
      const moved = this.o.moved?.();
      if (moved) return this.stop(StopReason.RECONNECT, moved, 0);
      this.o.everyCheck?.();
      if (this.o.updated()) return this.stop(StopReason.RECONNECT, "a different PiRC was installed", 75);
      const pidPath = join(this.o.paths.stateDir, PID_FILE);
      const r = readRecord(pidPath);
      if (!r || r.pid !== this.me.pid || r.start !== this.me.start) {
        if (r && r.pid && alive(r, this.sys)) return this.stop(StopReason.RECONNECT, `another pircd (${r.pid}) took over`, 0, false);
        if (!createRecord(pidPath, this.me) && !removeRecordOf(pidPath, this.me)) {
          // Someone else's leftover.
          clearStale(pidPath, this.sys);
          createRecord(pidPath, this.me);
        }
      }
      try {
        const s = statSync(this.o.paths.socket);
        if (s.ino !== this.inode) {
          // Another socket at our path: a leftover, since pircd.pid is ours.
          this.log("another socket is at pircd's path; binding again");
          void this.rebind();
          return;
        }
        const now = new Date();
        utimesSync(this.o.paths.socket, now, now);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        this.log("pircd's socket was removed; binding again");
        void this.rebind();
      }
    } catch (e) {
      this.log(`check: ${(e as Error).message}`);
    }
  }

  private async rebind(): Promise<void> {
    // Pis already connected keep their connections.
    this.closeServer();
    try {
      await this.bind();
    } catch (e) {
      this.log(`binding again: ${(e as Error).message}`);
    }
  }

  /** Tells every pi what to do next, lets go of everything, and exits. */
  stop(reason: StopReason, why: string, code: number, own = true, logout = reason === StopReason.STOP): void {
    if (this.gone) return;
    this.gone = true;
    this.log(`stopping: ${why}`);
    clearTimeout(this.idle);
    // Logging out for good (a stop, the last pi gone) ends the sessions at
    // once; otherwise the relay keeps them for the next pircd, or for the
    // pis connecting directly.
    this.carry?.stop(logout);
    for (const t of this.timers) clearInterval(t);
    for (const pi of this.pis) {
      if (pi.version !== undefined) this.send(pi, { case: "stop", value: { reason, detail: why } });
      pi.socket.end();
    }
    if (own) {
      removeRecordOf(join(this.o.paths.stateDir, PID_FILE), this.me);
      this.closeServer();
    } else {
      this.server?.unref();
      this.server = undefined;
    }
    // A moment for the stops to be written. The timer holds the process:
    // were it to end first, with nothing left open, it would end with 0,
    // and a service restarted on failure would stay down.
    setTimeout(() => this.o.exit(code), 200);
  }
}

/** pircd's instance ID, kept across its restarts. */
export function keptInstance(path: string): string {
  try {
    const v = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f]{16}$/.test(v)) return v;
  } catch {
    // Made below.
  }
  const v = randomBytes(8).toString("hex");
  writeFileSync(path, v + "\n", { mode: 0o600 });
  return v;
}

/** A log of about 1 MB: one older file is kept beside it. */
export function fileLog(stateDir: string): (line: string) => void {
  const path = join(stateDir, LOG_FILE);
  return (line) => {
    try {
      if (statSync(path).size > LOG_LIMIT) renameSync(path, `${path}.1`);
    } catch {
      // No log yet.
    }
    appendFileSync(path, line + "\n", { mode: 0o600 });
  };
}
