// What pircd does for the computer rather than for one pi (docs/design.md,
// section 4, "Launching"): it launches every new agent, from what the pis
// report (local version 3), checks folders, passes past sessions to a pi,
// and, with the launcher on, announces a session of its own marked
// starts_agents, which older apps take as the computer's way to start
// agents, and which lists past sessions through pi's own package when no
// pi runs.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { accepted, errorReply, ErrorCode, messageRequestId, requestName, SessionAnnouncementSchema, SessionMessageSchema, type SessionAnnouncement, type SessionMessage } from "@pirc/protocol";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { agentArgs, type LauncherService } from "../config.ts";
import { launchFolder, launchName, onPath, runnable } from "../launch.ts";
import { envReport, Launching, type LaunchRequest, type LaunchSetting, type Opened, type Report } from "../launching.ts";
import { LAUNCHER_REQUESTS, pastSessionsReply } from "../live.ts";

// Answers kept for repeats of a launch (a change: run once per client and
// request ID), also across a restart of pircd, in LAUNCHES_FILE.
const KEPT = 256;
export const LAUNCHES_FILE = "launches.json";
const KEPT_MS = 10 * 60_000;
// A launch counts when its pi announces within this (docs/design.md).
export const LAUNCH_COUNTS_MS = 30_000;
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

/** A pi as the machine knows it: its newest report, and when it came. */
export interface Reporter {
  readonly instanceId: string;
  report?: Report;
  reportedAt?: number;
}

export interface MachineOptions {
  // pircd's own instance, and so its session's.
  instanceId: string;
  version: string;
  // "launcher": true: its own starts_agents session is announced.
  launcher: () => boolean;
  setting: () => LaunchSetting | { problem: string };
  // The saved settings of the launcher's service, for launching with no pi.
  service: () => LauncherService | undefined;
  updateAvailable: () => string;
  launching: Launching;
  maxPayloadBytes: number;
  log: (line: string) => void;
  // Where launches are kept across a restart of pircd (its state folder).
  launchesFile?: string;
  // Past sessions with no pi to ask (pi's own package); tests replace it.
  runnable?: (command: string[], env: NodeJS.ProcessEnv) => Promise<string[]>;
  // The arguments the operator adds to an agent's command, read at each launch.
  agentArgs?: (agent: string) => string[];
  listWithoutPi?: (command: string[], env: Record<string, string>, allFolders: boolean) => Promise<SessionInfoLike[]>;
}

export type SessionInfoLike = Parameters<typeof pastSessionsReply>[1][number];

// A launch asked for: when, its answer once there is one, and whether this
// pircd runs it (else one before it did, and may have died doing it).
interface Kept {
  at: number;
  reply?: SessionMessage;
  here: boolean;
}

export class Machine {
  // Its own session's ID: fixed for its instance.
  readonly sessionId: string;
  private readonly answers = new Map<string, Kept>();
  private seq = 0;
  // Told when its announcement changed by itself (a Rex server answering
  // or not), by whoever announces it.
  onChange?: () => void;

  constructor(private readonly o: MachineOptions) {
    this.sessionId = `pircd-${o.instanceId}`;
    this.load();
  }

  /** A pi's report came. */
  reported(pi: Reporter, r: Report): void {
    pi.report = r;
    pi.reportedAt = ++this.seq;
  }

  /** Whether its own session is announced now. */
  get announcing(): boolean {
    return this.o.launcher();
  }

  /** Its own session's announcement. */
  announcement(newest: Report | undefined): SessionAnnouncement {
    const d = this.o.launching.describe(this.o.setting(), this.alone(newest));
    return create(SessionAnnouncementSchema, {
      hostname: hostname(),
      extensionVersion: this.o.version,
      requests: LAUNCHER_REQUESTS.map(requestName),
      startsAgents: true,
      launcher: d.name,
      launcherLabel: d.name ? d.label : "",
      launcherDescription: d.name ? d.description : "",
      launcherUnavailable: d.unavailable ?? "",
      updateAvailable: this.o.updateAvailable(),
    });
  }

  // A launch with no group: the newest pi's command and settings, else the
  // launcher's saved ones, without a multiplexer to open beside: in a
  // background session.
  private alone(newest: Report | undefined): Report {
    if (newest) return { command: newest.command, path: newest.path, shell: newest.shell, env: newest.env, tmuxTmpdir: newest.tmuxTmpdir, rexServer: newest.rexServer };
    const s = this.o.service();
    if (s) return { command: [], path: s.path, shell: s.env.SHELL ?? "", env: s.env, tmuxTmpdir: s.env.TMUX_TMPDIR, rexServer: s.env.REX_SERVER };
    // pircd's own, from the pi that started it: its account (PIRC_CONFIG)
    // and pi's folder, so that what it launches joins this account.
    const own = envReport(process.env);
    return { command: [], path: own.path, shell: own.shell, env: own.env, tmuxTmpdir: own.tmuxTmpdir, rexServer: own.rexServer };
  }

  // As alone(), with the command that runs pi now when no pi has said it:
  // the launcher's saved one, looked at again (launch.ts, runnable).
  private async aloneNow(newest: Report | undefined): Promise<Report> {
    const r = this.alone(newest);
    if (r.command.length) return r;
    const s = this.o.service();
    if (!s) return r;
    const env = { ...process.env, PATH: s.path };
    return { ...r, command: await (this.o.runnable ?? runnable)(s.pi?.length ? s.pi : ["pi"], env) };
  }

  /**
   * A client's request: answered here (launch, check_folder, and anything
   * for its own session), sent on to a pi with the session ID it runs
   * (past sessions for its own session), or left to the pi named (false).
   * `named` is the pi the request names, `pis` every pi reporting.
   */
  take(o: {
    own: boolean;
    named?: Reporter;
    pis: Reporter[];
    clientKey: Uint8Array;
    m: SessionMessage;
    deliver: (r: SessionMessage) => void;
    // Sends the request to a pi, as for one of its sessions.
    toPi: (pi: Reporter, m: SessionMessage, deliver: (r: SessionMessage) => void) => void;
    // Sends the request on to the pi named, for the session it names.
    passOn?: (deliver: (r: SessionMessage) => void) => void;
    // Whether a session carrying this launch ID is announced.
    announced?: (launchId: string) => boolean;
  }): boolean {
    const body = o.m.body;
    const requestId = messageRequestId(o.m);
    const reporting = o.pis.filter((p) => p.report);
    const newest = reporting.sort((a, b) => (b.reportedAt ?? 0) - (a.reportedAt ?? 0))[0];
    if (body.case === "launch") return this.launch(o, body.value, requestId, newest, reporting);
    if (!o.own && !o.named?.report) return false;
    switch (body.case) {
      case "checkFolder": {
        const f = launchFolder(body.value.path);
        o.deliver("problem" in f ? errorReply(requestId, ErrorCode.INVALID, f.problem) : accepted(requestId));
        return true;
      }
      case "listPastSessions": {
        if (!o.own) return false;
        if (newest) {
          o.toPi(newest, o.m, o.deliver);
          return true;
        }
        void this.pastWithoutPi(requestId, body.value.allFolders).then(o.deliver);
        return true;
      }
      default:
        if (!o.own) return false;
        o.deliver(errorReply(requestId, ErrorCode.INVALID, "this only starts agents"));
        return true;
    }
  }

  // A launch runs once per client and request ID: a repeat gets the
  // answer kept, or waits for the one under way, here or (after a
  // restart) in the pircd before, and one whose new pi is announced
  // already is not run again. A pi that has not reported launches itself,
  // its answer kept here too.
  private launch(o: Parameters<Machine["take"]>[0], value: { cwd: string; name: string }, requestId: string, newest: Reporter | undefined, reporting: Reporter[]): boolean {
    const key = `${Buffer.from(o.clientKey).toString("hex")}/${requestId}`;
    const seen = this.answers.get(key);
    if (seen?.reply) {
      o.deliver(seen.reply);
      return true;
    }
    // Its answer goes to the client's newest channel when it comes.
    if (seen?.here) return true;
    if (seen) {
      this.keep(key, { at: seen.at, here: true });
      void this.interrupted(requestId, seen.at, o.announced).then((reply) => {
        this.keep(key, { at: seen.at, reply, here: true });
        o.deliver(reply);
      });
      return true;
    }
    if (o.announced?.(requestId)) {
      const reply = accepted(requestId);
      this.keep(key, { at: Date.now(), reply, here: true });
      o.deliver(reply);
      return true;
    }
    if (!o.own && !o.named?.report) {
      if (!o.passOn) return false;
      const at = Date.now();
      this.keep(key, { at, here: true });
      o.passOn((reply) => {
        // A pi gone before answering: the repeat may go to another.
        if (reply.body.case === "error" && reply.body.value.code === ErrorCode.SESSION_GONE) this.forget(key);
        else this.keep(key, { at, reply, here: true });
        o.deliver(reply);
      });
      return true;
    }
    const at = Date.now();
    this.keep(key, { at, here: true });
    void (async () => {
      let reply: SessionMessage;
      try {
        const at = o.own ? await this.aloneNow(newest?.report) : this.besideGroup(o.named!, reporting);
        // Beside another agent (a Claude Code session reports no pi command).
        const report = at.command.length ? at : { ...at, command: (await this.aloneNow(newest?.report)).command };
        if (!report.command.length) throw new Error("no pi has run here since pircd started, so it does not know how to run pi: start one");
        // The person's own arguments for pi (config.ts, agentArgs).
        const extra = (this.o.agentArgs ?? agentArgs)("pi");
        await this.o.launching.launch(this.o.setting(), extra.length ? { ...report, command: [...report.command, ...extra] } : report, { cwd: value.cwd, name: launchName(value.name), launchId: requestId });
        reply = accepted(requestId);
        this.o.log(`launched ${requestId} in ${value.cwd}`);
      } catch (e) {
        reply = errorReply(requestId, ErrorCode.INVALID, (e as Error).message);
        this.o.log(`launch ${requestId}: ${(e as Error).message}`);
      }
      this.keep(key, { at, reply, here: true });
      o.deliver(reply);
    })();
    return true;
  }

  /**
   * Starts an agent's command (its manifest's recipe) as a launch starts
   * pi: beside the newest pi reporting, else in the background, through
   * the launcher named (a v2 client's choice), else the one set.
   */
  async launchAgent(newest: Report | undefined, launcher: string, command: string[], env: Record<string, string>, req: LaunchRequest): Promise<Opened | undefined> {
    const base = newest ?? this.alone(undefined);
    const setting = launcher === "rex" || launcher === "tmux" || launcher === "herdr" ? ({ kind: launcher } as LaunchSetting) : this.o.setting();
    const opened = await this.o.launching.launch(setting, { ...base, command, env: { ...base.env, ...env } }, req);
    this.o.log(`launched ${req.launchId}: ${command[0]} in ${req.cwd}`);
    return opened;
  }

  /** What a new agent gets on top of its terminal's environment (Launching.env). */
  startEnv(r: Report, launchId: string): Record<string, string> {
    return this.o.launching.env(r, launchId);
  }

  /** The launchers here a v2 client may name, and the one set. */
  launchers(path: string): { id: string; name: string }[] {
    const all = [
      { id: "rex", name: "Rex" },
      { id: "tmux", name: "tmux" },
      { id: "herdr", name: "herdr" },
    ];
    return all.filter((l) => onPath(l.id, path));
  }

  /** The launcher a launch naming none would use, beside the newest pi reporting: the setting's, as it would decide. */
  defaultLauncher(newest: Report | undefined): string {
    return this.o.launching.describe(this.o.setting(), newest ?? this.alone(undefined)).name;
  }

  // A launch the pircd before this one began and did not answer: it
  // counts if its pi is announced in time.
  private async interrupted(requestId: string, at: number, announced: ((launchId: string) => boolean) | undefined): Promise<SessionMessage> {
    while (!announced?.(requestId) && Date.now() < at + LAUNCH_COUNTS_MS) await new Promise((r) => setTimeout(r, 500));
    if (announced?.(requestId)) return accepted(requestId);
    return errorReply(requestId, ErrorCode.INVALID, "pircd restarted during this launch, which may have started an agent: look for it before asking again");
  }

  // The pi named, with the command and settings of the newest pi of its group.
  besideGroup(named: Reporter, reporting: Reporter[]): Report {
    const group = groupOf(named.report!);
    const same = reporting.filter((p) => groupOf(p.report!) === group).sort((a, b) => (b.reportedAt ?? 0) - (a.reportedAt ?? 0))[0];
    return same?.report ?? named.report!;
  }

  private async pastWithoutPi(requestId: string, allFolders: boolean): Promise<SessionMessage> {
    const s = this.o.service();
    try {
      const all = await (this.o.listWithoutPi ?? listThroughPi)(s ? await savedPi(s) : [], s?.env ?? {}, allFolders);
      return pastSessionsReply(requestId, all, undefined, this.o.maxPayloadBytes - 1024);
    } catch (e) {
      this.o.log(`past sessions: ${(e as Error).message}`);
      return errorReply(requestId, ErrorCode.PI_FAILED, "past sessions need a pi running here");
    }
  }

  private keep(key: string, v: Kept): void {
    this.answers.delete(key);
    this.answers.set(key, v);
    if (this.answers.size > KEPT) this.answers.delete(this.answers.keys().next().value!);
    this.save();
  }

  private forget(key: string): void {
    if (this.answers.delete(key)) this.save();
  }

  // Launches kept by the pircd before, none of them under way here.
  private load(): void {
    const f = this.o.launchesFile;
    if (!f) return;
    let saved: Record<string, { at: number; reply?: string }>;
    try {
      saved = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      return;
    }
    for (const [key, v] of Object.entries(saved)) {
      if (typeof v?.at !== "number" || Date.now() - v.at > KEPT_MS) continue;
      let reply: SessionMessage | undefined;
      try {
        reply = typeof v.reply === "string" ? fromBinary(SessionMessageSchema, Buffer.from(v.reply, "base64")) : undefined;
      } catch {
        continue;
      }
      this.answers.set(key, { at: v.at, reply, here: false });
    }
  }

  private save(): void {
    const f = this.o.launchesFile;
    if (!f) return;
    const out: Record<string, { at: number; reply?: string }> = {};
    for (const [key, v] of this.answers) if (Date.now() - v.at <= KEPT_MS) out[key] = { at: v.at, ...(v.reply ? { reply: Buffer.from(messageBytes(v.reply)).toString("base64") } : {}) };
    try {
      writeFileSync(`${f}.tmp`, JSON.stringify(out), { mode: 0o600 });
      renameSync(`${f}.tmp`, f);
    } catch (e) {
      this.o.log(`${f}: ${(e as Error).message}`);
    }
  }
}

/** The group a report's pi is in, as a key: the same multiplexer session. */
export function groupOf(r: Report): string {
  if (r.rex) return `rex\0${r.rex.server}\0${r.rex.sessionId}`;
  if (r.herdr) return `herdr\0${r.herdr.socket}\0${r.herdr.workspace}`;
  if (r.tmux) return `tmux\0${r.tmux.socket}\0${r.tmux.session}`;
  return "";
}

// The command that runs pi, as the launcher saved it, else pi on its PATH.
async function savedPi(s: LauncherService): Promise<string[]> {
  if (s.pi?.length) return s.pi;
  const pi = onPath("pi", s.path);
  return pi ? [pi] : [];
}

/**
 * Lists pi's saved sessions with pi's own package, found from the command
 * that runs pi: its SessionManager's list and listAll, which the package
 * exports. pi reads its settings (PI_*) from the environment.
 */
export async function listThroughPi(command: string[], env: Record<string, string>, allFolders: boolean): Promise<SessionInfoLike[]> {
  const root = piPackage(command);
  if (!root) throw new Error("pi's package was not found");
  const main = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { main?: string }).main ?? "dist/index.js";
  for (const [k, v] of Object.entries(env)) if (/^PI_/.test(k)) process.env[k] = v;
  const pi = (await import(pathToFileURL(join(root, main)).href)) as { SessionManager?: { listAll?(): Promise<SessionInfoLike[]> } };
  if (typeof pi.SessionManager?.listAll !== "function") throw new Error("this pi gives no way to list its sessions");
  // With no pi, there is no folder of its own: every folder's.
  void allFolders;
  return pi.SessionManager.listAll();
}

/** pi's package folder, from the command that runs it. */
export function piPackage(command: string[]): string | undefined {
  for (const part of [...command].reverse()) {
    if (!part.startsWith("/") || !existsSync(part)) continue;
    let dir: string;
    try {
      dir = dirname(realpathSync(part));
    } catch {
      continue;
    }
    for (; dir !== dirname(dir); dir = dirname(dir)) {
      const pkg = join(dir, "package.json");
      if (!existsSync(pkg)) continue;
      try {
        if ((JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name === PI_PACKAGE) return dir;
      } catch {
        // Not one we can read.
      }
    }
  }
  return undefined;
}

/** A session message as bytes, for the local link. */
export const messageBytes = (m: SessionMessage) => toBinary(SessionMessageSchema, m);
