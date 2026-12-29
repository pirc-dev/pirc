// Where a computer's pircd keeps its socket and state, and how pis and
// pircd tell a live pircd from a leftover (docs/design.md, section 4).
//
// One pircd per account folder (host.json's folder, by its real path):
// its files are in a folder named by a short hash of that path, `<id>`.
//
//   socket  Linux: /run/user/<uid>/pirc/<id>/pircd.sock when that runtime
//           folder exists and is the person's, else /tmp/pirc-<uid>/<id>/;
//           macOS: the per-user temporary folder, .../T/pirc/<id>/
//   state   Linux: ~/.local/state/pirc/pircd/<id>/; macOS:
//           ~/Library/Application Support/pirc/pircd/<id>/; with ~ the
//           home folder in the user database, so that every pi finds the
//           same files whatever its environment.
//
// host.json's "pircdSocketDir" and "pircdStateDir" move either (<id> is
// added to both). The folders are 0700 and the person's own, checked with
// lstat each time; one that is not is refused, as tmux refuses its own.
//
// The system's tools are called by their full paths: pircd may run with a
// bare PATH.
//
// Node offers no lock the system releases when its holder dies, so a
// process is named by its ID, its start time and the boot it runs in: a
// process with that ID and that start time, in this boot, is the same one.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SOCKET_NAME = "pircd.sock";
export const PID_FILE = "pircd.pid";
export const LOCK_FILE = "start.lock";
export const INSTANCE_FILE = "instance";
export const LOG_FILE = "pircd.log";

export interface PircdPaths {
  id: string;
  // The folder the socket is bound in, and the socket itself.
  socketDir: string;
  socket: string;
  stateDir: string;
}

export interface PathSettings {
  socketDir?: string;
  stateDir?: string;
}

export interface Platform {
  platform: NodeJS.Platform;
  uid: number;
  home: string;
  // The macOS per-user temporary folder (getconf DARWIN_USER_TEMP_DIR).
  darwinTemp: () => string;
  // Whether a folder exists and belongs to uid.
  ownsDir: (path: string, uid: number) => boolean;
}

export function thisPlatform(): Platform {
  // process.getuid() and homedir() ($HOME, which pircd is always started
  // with) need no passwd lookup, which can fail for a while on macOS.
  return {
    platform: process.platform,
    uid: process.getuid?.() ?? -1,
    home: homedir(),
    darwinTemp: () => execFileSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" }).trim(),
    ownsDir: (path, uid) => {
      try {
        const s = lstatSync(path);
        return s.isDirectory() && s.uid === uid;
      } catch {
        return false;
      }
    },
  };
}

/** The short name of an account folder, from its real path. */
export function folderId(configPath: string): string {
  const folder = resolve(dirname(configPath));
  let real = folder;
  try {
    real = realpathSync(folder);
  } catch {
    // Not made yet: its own path.
  }
  return createHash("sha256").update(real).digest("hex").slice(0, 12);
}

export function pircdPaths(configPath: string, settings: PathSettings = {}, p: Platform = thisPlatform()): PircdPaths {
  const id = folderId(configPath);
  let socketBase: string;
  if (settings.socketDir) socketBase = settings.socketDir;
  else if (p.platform === "darwin") socketBase = join(p.darwinTemp(), "pirc");
  else {
    const run = `/run/user/${p.uid}`;
    socketBase = p.ownsDir(run, p.uid) ? join(run, "pirc") : `/tmp/pirc-${p.uid}`;
  }
  let stateBase: string;
  if (settings.stateDir) stateBase = settings.stateDir;
  else if (p.platform === "darwin") stateBase = join(p.home, "Library", "Application Support", "pirc", "pircd");
  else stateBase = join(p.home, ".local", "state", "pirc", "pircd");
  const socketDir = join(socketBase, id);
  return { id, socketDir, socket: join(socketDir, SOCKET_NAME), stateDir: join(stateBase, id) };
}

/**
 * Makes a folder this user's alone, or checks the one there: a folder
 * (not a link), owned by uid, open to no one else. Its parent is made
 * as needed, and checked too when `checkParent` (the socket's folders,
 * which sit in shared places such as /tmp).
 */
export function privateDir(path: string, uid: number, checkParent = false): void {
  if (checkParent) privateDir(dirname(path), uid);
  else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const s = lstatSync(path);
  if (!s.isDirectory()) throw new Error(`${path} is not a folder`);
  if (s.uid !== uid) throw new Error(`${path} belongs to another user (uid ${s.uid}); remove it, or set pircdSocketDir and pircdStateDir in host.json`);
  if ((s.mode & 0o077) !== 0) throw new Error(`${path} is open to other users (mode ${(s.mode & 0o777).toString(8)}); chmod 700 it`);
}

// --- Processes --------------------------------------------------------

export interface ProcessId {
  pid: number;
  start: string;
  boot: string;
}

export interface ProcessReader {
  // The start time of a running process, or undefined if there is none.
  startOf(pid: number): string | undefined;
  boot(): string;
}

export function thisSystem(platform = process.platform): ProcessReader {
  if (platform === "linux") {
    return {
      startOf(pid) {
        try {
          const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
          // The command may hold spaces and parentheses: fields start after the last ")".
          const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          // Field 22 of the whole line, the third after the command being field 3.
          return fields[22 - 3];
        } catch {
          return undefined;
        }
      },
      boot: () => readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
    };
  }
  return {
    startOf(pid) {
      try {
        // In UTC, so that a change of time zone does not make a live process look new.
        const out = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC0" }, stdio: ["ignore", "pipe", "ignore"] }).trim();
        return out || undefined;
      } catch {
        return undefined;
      }
    },
    boot: () => execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" }).trim(),
  };
}

export function processId(pid: number, sys: ProcessReader = thisSystem()): ProcessId | undefined {
  const start = sys.startOf(pid);
  return start === undefined ? undefined : { pid, start, boot: sys.boot() };
}

/** Whether the process a record names is still that process. */
export function alive(id: ProcessId, sys: ProcessReader = thisSystem()): boolean {
  if (id.boot !== sys.boot()) return false;
  return sys.startOf(id.pid) === id.start;
}

// --- Records: pircd.pid and start.lock ---------------------------------

export interface PidRecord extends ProcessId {
  // The socket this pircd bound, so that pis need agree with it only on
  // where the state is.
  socket?: string;
  version?: string;
}

/**
 * Creates a record only if none is there: written aside, then linked to
 * its name, which fails if the name exists, so no reader sees half of one.
 */
export function createRecord(path: string, r: PidRecord): boolean {
  const tmp = `${path}.${r.pid}.${process.hrtime.bigint()}.tmp`;
  writeFileSync(tmp, JSON.stringify(r) + "\n", { mode: 0o600 });
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    unlinkSync(tmp);
  }
}

export function readRecord(path: string): PidRecord | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const r = JSON.parse(text) as PidRecord;
    if (typeof r.pid === "number" && typeof r.start === "string" && typeof r.boot === "string") return r;
  } catch {
    // A torn or foreign file names no process.
  }
  return { pid: 0, start: "", boot: "" };
}

const same = (a: ProcessId, b: ProcessId) => a.pid === b.pid && a.start === b.start && a.boot === b.boot;

/** Removes a record if it still names `id`. */
export function removeRecordOf(path: string, id: ProcessId): boolean {
  const r = readRecord(path);
  if (!r || !same(r, id)) return false;
  try {
    unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return true;
}

const GUARD_TRIES = 100;

/**
 * Removes a record whose process is gone; true if it did, or none was
 * there. Two processes that both found it stale must not remove what one
 * of them made in its place, so clearing is done by one process at a
 * time, under a guard beside it (`<path>.clear`, made as a record is,
 * held for a moment), and moves the record aside to look at it again
 * before removing it: one found live after all is put back.
 */
export function clearStale(path: string, sys: ProcessReader = thisSystem()): boolean {
  const r = readRecord(path);
  if (!r) return true;
  if (r.pid && alive(r, sys)) return false;
  const me = processId(process.pid, sys);
  if (!me) return false;
  const guard = `${path}.clear`;
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; !createRecord(guard, me); i++) {
    // A guard whose holder died holding it.
    const g = readRecord(guard);
    if (g && !(g.pid && alive(g, sys))) removeIfStale(guard, sys);
    if (i >= GUARD_TRIES) return false;
    Atomics.wait(nap, 0, 0, 1);
  }
  try {
    return removeIfStale(path, sys);
  } finally {
    removeRecordOf(guard, me);
  }
}

// Removes a record if its process is gone, looked at again, then moved
// aside and looked at once more; true if it did, or none was there.
function removeIfStale(path: string, sys: ProcessReader): boolean {
  const now = readRecord(path);
  if (!now) return true;
  if (now.pid && alive(now, sys)) return false;
  const aside = `${path}.${process.pid}.${process.hrtime.bigint()}.aside`;
  try {
    renameSync(path, aside);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw e;
  }
  const r = readRecord(aside);
  if (r && r.pid && alive(r, sys)) {
    try {
      linkSync(aside, path);
    } catch {
      // Taken again since: its holder holds it.
    }
    unlinkSync(aside);
    return false;
  }
  unlinkSync(aside);
  return true;
}

/**
 * Takes start.lock, for the one pi starting or killing pircd: waits while
 * a live process holds it, clears one whose holder is gone or from an
 * earlier boot (clearStale).
 */
export async function takeLock(path: string, me: ProcessId, o: { timeoutMs?: number; sys?: ProcessReader; sleep?: (ms: number) => Promise<void> } = {}): Promise<() => void> {
  const sys = o.sys ?? thisSystem();
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = Date.now() + (o.timeoutMs ?? 20_000);
  for (;;) {
    if (createRecord(path, me)) return () => void removeRecordOf(path, me);
    clearStale(path, sys);
    if (Date.now() > deadline) throw new Error(`${path} is held by another process`);
    await sleep(50 + Math.random() * 100);
  }
}
