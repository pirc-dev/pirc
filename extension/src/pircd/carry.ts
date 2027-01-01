// What pircd carries for the pis of its computer (docs/design.md, section
// 4): the one relay connection of the computer's host endpoint, each pi's
// sessions as it last announced them, sealed and announced again at every
// login and newer list, its broadcasts to the channels watching them, and
// clients' requests to the pi that runs the session named.
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { accepted, errorReply, ErrorCode, messageRequestId, SessionOrigin, SessionAnnouncementSchema, SessionMessageSchema, type SessionAnnouncement, type SessionMessage } from "@pirc/protocol";
import { RelayMode, RelayStateSchema, type LaunchReport, type Manifest, type PiFrame, type RelayState } from "@pirc/protocol/local";
import { findEntry, PastSessionsSchema, RejectionSchema, SessionReplySchema, type Attachment, type ComputerReply, type Entry, type ListPastSessions, type PastSessions, type Rejection, type SessionState } from "@pirc/protocol/v2";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { homedir, hostname } from "node:os";

import { ATTACHMENTS_MAX } from "../attachments.ts";
import { Hosted, HOSTED_PAYLOAD_BYTES, type Carried, type HostedStatus } from "../hosted.ts";
import { runTool, type Opened, type Report } from "../launching.ts";
import { paneOf } from "../pane.ts";
import { PendingLaunches } from "./pending.ts";
import { listThroughPi, type Machine, type Reporter } from "./machine.ts";
import { page } from "../model/past.ts";
import { agyPastSessions } from "../agy/past.ts";
import { agyInstalled, FIND_MS, findAgys, systemFinder, type HeldBy } from "./agy-find.ts";
import { LAUNCH_ENV, launchName } from "../launch.ts";
import { checkFolder, ComputerService, type AgentLaunch } from "./computer.ts";
import { clientName, DEDUPE_MS, ModelHost, NOT_OFFERED, type SessionChange } from "./model.ts";
import { KnownAgents } from "./known.ts";
import { ReadMarks } from "./reads.ts";
import { Derivation } from "./derive.ts";
import { Moves, quitCommand } from "./moves.ts";
import { Relocator } from "../relocate.ts";
import { terminalOf } from "../terminals/index.ts";
import { SelfRelay } from "./selfrelay.ts";
import { agentArgs, type HostConfig } from "../config.ts";
import type { PircdFrameKind } from "./wire.ts";

// How long a pi's sessions stay after its last connection closes: a
// /reload across versions connects again under the same instance.
export const GONE_GRACE_MS = 2_000;
// Pages of older items asked of an adapter for one of today's history
// requests, and the items in each.
const HISTORY_PAGES = 25;
const HISTORY_PAGE = 200;
// How long a file's pieces, or a file taken, are kept for its prompt.
const CHUNKS_KEPT_MS = 10 * 60_000;
// As many answers kept by pis as a pi keeps.
const KEPT_MAX = 1000;
// Requests waiting for their pi's reply, past which the oldest is let go.
const PENDING_MAX = 4096;

interface Kept {
  bytes: Uint8Array;
  announcement: SessionAnnouncement;
  // The newest notice number pushed.
  pushed: bigint;
}

// How long a launch waits for the report of the agent it opens beside,
// connected but not yet reported.
const REPORT_WAIT_MS = 3_000;

/** A pi connected over the local link at version 2 or later; at 3, it reports what launching needs. */
export interface CarriedPi extends Reporter {
  readonly instanceId: string;
  // The process, as its hello says.
  readonly pid?: number;
  // Its local link version: on a self-hosted relay pircd carries only
  // the model's (4), and the rest connect directly.
  readonly version?: number;
  send(kind: PircdFrameKind): void;
  sessions: Map<string, Kept>;
  // When it last announced: of two connections of one instance (a reload),
  // the most recent is the one clients' messages go to.
  at: number;
}

export interface CarryOptions {
  // The arguments the operator adds to an agent's command (config.ts,
  // agentArgs), read at each launch.
  agentArgs?: (agent: string) => string[];
  accountDir: string;
  // pircd's own instance on the relay.
  instanceId: string;
  computerName: string;
  log: (line: string) => void;
  // The computer left its account, was removed, or its phone signed two
  // lists with one counter: pircd stops.
  ended: (why: string) => void;
  rescanMs?: number;
  // Launching, folder checks and its own session (machine.ts).
  machine?: Machine;
  // pircd's version, as v2 clients are told it.
  version?: string;
  // A self-hosted relay instead of an account (selfrelay.ts): pircd
  // carries the model's sessions there, each instance on a connection of
  // its own, and the computer's session always.
  selfHosted?: HostConfig;
  // Looks for Antigravity CLIs started by hand (agy-find.ts): the real
  // pircd only, never a test's.
  agyFind?: boolean;
  // That relay removed this computer: recorded in host.json, so that
  // nothing asks to join again until the person enrols it again.
  removed?: (at: Date) => void;
  // The session model off: clients are offered none. On when unset.
  model?: boolean;
  // Where the person's read marks are kept (reads.ts); in memory alone
  // when unset.
  readsFile?: string;
  // The agents that have connected here (known.ts); in memory alone when
  // unset.
  knownFile?: string;
}

/**
 * The command that starts an agent: its manifest's, then the operator's
 * own arguments for it, then its name and the session it resumes.
 */
export function agentCommand(m: { launchCommand: string[]; nameArgs: string[]; resumeArgs: string[] }, l: { name: string; resume?: string }, extra: string[] = []): string[] {
  const fill = (args: string[], v: string) => args.map((a) => a.replaceAll("{}", v));
  return [...m.launchCommand, ...extra, ...(l.name && m.nameArgs.length ? fill(m.nameArgs, l.name) : []), ...(l.resume ? fill(m.resumeArgs, l.resume) : [])];
}

// What took an ended session's place (session.proto, Ended.reason), as
// today's clients name it.
const ORIGIN_OF: Record<number, SessionOrigin> = { 2: SessionOrigin.NEW, 3: SessionOrigin.RESUME, 6: SessionOrigin.FORK };

// How long a session ended waits for the answers still owed in it.
const OWED_MS = 5000;

export class Carry {
  private hosted: Hosted | SelfRelay | undefined;
  private status: HostedStatus = { kind: "connecting" };
  private mode = RelayMode.UNSPECIFIED;
  private readonly pis = new Set<CarriedPi>();
  private readonly gone = new Map<string, NodeJS.Timeout>();
  private readonly pending = new Map<bigint, { pi: CarriedPi; deliver: (m: SessionMessage) => void; requestId: string }>();
  // Request IDs to the pis, from this pircd's start time in milliseconds
  // times 65,536: a pi's late reply to the pircd before never matches a
  // request of this one.
  private nextId = BigInt(Date.now()) << 16n;
  private stopped = false;
  private agyTimer: ReturnType<typeof setInterval> | undefined;
  private seq = 0;
  // Whether the machine's own session is announced now.
  private ownAnnounced = false;

  /** The session model the adapters at local version 4 send, served to v2 clients. */
  readonly model: ModelHost;
  private readonly reads: ReadMarks;
  private readonly known: KnownAgents;
  private readonly service: ComputerService;
  // Each model session as today's clients see it (derive.ts), with the
  // newest notice pushed; why a session took another's place; and old
  // clients' attachments in pieces, by session, client and ID.
  private readonly derived = new Map<string, { d: Derivation; pushed: bigint; owed?: number; ending?: () => void }>();
  private readonly origins = new Map<string, SessionOrigin>();
  // Restarting and moving agents, with pircd launching.
  private readonly moves?: Moves;
  private readonly launches?: PendingLaunches;
  // Answers a pi kept for repeats before the model carried its sessions
  // (local.proto, KeptReplies), by session, client and request ID.
  private readonly kept = new Map<string, { reply: SessionMessage; at: number }>();
  private readonly chunks = new Map<string, { parts: Uint8Array[]; size: number; at: number; failed?: string; whole?: Uint8Array }>();
  // Today's event numbers start, for each session, above everything sent
  // for it before: by an earlier pircd, or in an earlier life of the same
  // session (one resumed). Fewer than 1024 events a millisecond keep them
  // rising.
  private seqBase(): bigint {
    return BigInt(Date.now()) * 1024n;
  }

  constructor(private readonly o: CarryOptions) {
    if (o.machine) o.machine.onChange = () => {
      this.service.changed();
      this.model.computerChanged();
      this.announceOwn();
    };
    const version = o.version ?? "dev";
    const path = () => process.env.PATH ?? "";
    let service!: ComputerService;
    this.reads = new ReadMarks(o.readsFile, o.log);
    this.known = new KnownAgents(o.knownFile, o.log);
    this.model = new ModelHost({
      reads: this.reads,
      pircdVersion: version,
      computer: () => service.computer(),
      computerRequest: (r, client) => service.request(r, client),
      agentsChanged: () => {
        this.known.remember(this.model.agents());
        service.changed();
        this.model.computerChanged();
      },
      catalogue: (agent) => this.catalogue(agent),
      listSaved: (list) => this.listSaved(list),
      onSession: (e) => this.modelSession(e),
      accepted: (i, s, cmd) => this.moves?.renamed(i, s, cmd),
      log: o.log,
      frameBytes: () => this.hosted?.maxPayloadBytes ?? HOSTED_PAYLOAD_BYTES,
      // A self-hosted relay queues a few frames toward a client at most.
      snapshotBytes: () => (this.hosted instanceof SelfRelay ? 2 * this.hosted.maxPayloadBytes : undefined),
      invalidCode: ErrorCode.INVALID,
    });
    const machine = o.machine;
    if (machine) {
      this.moves = new Moves({
        relocator: new Relocator({ home: homedir(), log: o.log }),
        state: (i, s) => this.model.state(i, s),
        report: (i) => this.current(i)?.report,
        reports: () => [...this.pis].flatMap((p) => (p.report ? [p.report] : [])),
        manifest: (i) => this.model.manifestOf(i),
        agentArgs: (a) => (o.agentArgs ?? agentArgs)(a),
        env: (r, id) => machine.startEnv(r, id),
        beside: (r, command, extra, folder, name, id) => machine.launchAgent(r, terminalOf(r)?.kind ?? "tmux", command, extra, { cwd: folder, name, launchId: id }),
        opened: (id, asked, pane) => this.launches?.opened(id, asked, pane && paneOf(pane, runTool)),
        quit: (i, s) => this.quitSession(i, s),
        log: o.log,
      });
    }
    if (machine) {
      this.launches = new PendingLaunches({
        announced: (id) => this.announced(id),
        changed: () => {
          service.changed();
          this.model.computerChanged();
        },
        log: o.log,
      });
    }
    this.service = service = new ComputerService({
      moves: this.moves,
      pending: this.launches,
      name: o.computerName,
      hostname: hostname(),
      pircdVersion: version,
      model: this.model,
      launchers: () => o.machine?.launchers(path()) ?? [],
      launcher: () => o.machine?.defaultLauncher(this.newestReport()) ?? "",
      folder: (g) => checkFolder(g),
      launch: (l) => this.launchAgent(l),
      newLaunchId: () => randomBytes(8).toString("hex"),
      known: () => this.known.list(),
      listsSaved: (agent) => (agent === "agy" ? agyInstalled() : this.savedPi(agent) !== undefined),
    });
  }

  async start(): Promise<void> {
    // Antigravity CLIs started by hand, shown before their first prompt.
    if (this.o.machine && this.o.agyFind) {
      const finder = systemFinder(this.o.log, (pid) => this.heldBy(pid));
      const tried = new Map<number, number>();
      let looking = false;
      this.agyTimer = setInterval(() => {
        if (looking) return;
        looking = true;
        void findAgys(finder, tried)
          .catch((e: unknown) => this.o.log(`agy: ${(e as Error).message}`))
          .finally(() => (looking = false));
      }, FIND_MS);
      this.agyTimer.unref?.();
    }
    if (this.o.selfHosted) {
      const r = new SelfRelay(this.o.selfHosted, this.o.version ?? "dev", {
        instanceId: this.o.instanceId,
        computerSession: () => this.o.machine?.sessionId ?? "computer",
        lives: () => this.lives(),
        announce: (c) => this.announceOne(c.instanceId, c.sessionId),
        request: (instanceId, sessionId, clientKey, m, deliver) => this.request(instanceId, sessionId, clientKey, m, deliver),
        onStatus: (s) => this.onStatus(s),
        removed: (at) => this.o.removed?.(at),
        model: this.model,
        log: (m) => this.o.log(m),
      });
      this.hosted = r;
      r.start();
      return;
    }
    const h = await Hosted.open(
      this.o.accountDir,
      {
        instanceId: this.o.instanceId,
        hostEndpoint: true,
        computerName: this.o.computerName,
        lives: () => this.lives(),
        announce: (c) => this.announceOne(c.instanceId, c.sessionId),
        request: (sessionId, clientKey, m, deliver, instanceId) => this.request(instanceId, sessionId, clientKey, m, deliver),
        onStatus: (s) => this.onStatus(s),
        log: (m) => this.o.log(m),
        fail: (where, e) => this.o.log(`${where}: ${(e as Error)?.message ?? e}`),
        model: this.o.model === false ? undefined : this.model,
      },
      { rescanMs: this.o.rescanMs },
    );
    if (this.stopped) return h.stop();
    this.hosted = h;
    h.start();
  }

  /** Lets go of the relay: logging out ends every session; otherwise the relay keeps them 10 seconds. */
  stop(logout: boolean): void {
    this.launches?.close();
    if (this.agyTimer) clearInterval(this.agyTimer);
    if (this.stopped) return;
    this.stopped = true;
    this.reads.flush();
    for (const t of this.gone.values()) clearTimeout(t);
    if (logout) this.hosted?.logout();
    else this.hosted?.stop();
  }

  get channels(): number {
    return this.hosted?.channelCount ?? 0;
  }

  // --- Agents on the model -------------------------------------------------

  // A model session for today's clients: announced, its events derived and
  // broadcast, ended.
  // Asks a session's agent to quit, when it offers that: whether it took it.
  private quitSession(instance: string, session: string): Promise<boolean> {
    const a = this.model.state(instance, session)?.actions?.actions.find((x) => x.id === "quit");
    if (!a?.available) return Promise.resolve(false);
    return new Promise((resolve) =>
      this.model.sessionCommand(instance, session, quitCommand(), { key: new Uint8Array(32), name: "pircd", done: (r) => resolve(r.$typeName !== "pirc.v2alpha1.Rejection" && r.body.case !== "rejection") }),
    );
  }

  private modelSession(e: SessionChange): void {
    const key = `${e.instance}\n${e.session}`;
    // A launch whose session has come: its pending card goes now.
    if (e.kind !== "ended" && e.state.info?.launchId) this.launches?.announcedId(e.state.info.launchId);
    const carried = this.mode === RelayMode.CARRIED;
    if (e.kind === "new") {
      const d = new Derivation(e.instance, e.session, { computer: () => this.service.computer(), budget: () => this.hosted?.maxPayloadBytes ?? HOSTED_PAYLOAD_BYTES, v2: () => !(this.hosted instanceof SelfRelay) || this.hosted.v2On }, this.seqBase());
      d.origin = this.origins.get(key) ?? (e.state.info?.replaces ? SessionOrigin.NEW : SessionOrigin.STARTUP);
      this.origins.delete(key);
      d.start(e.state);
      this.derived.set(key, { d, pushed: e.pushed ?? 0n });
      d.changed(e.state);
      return this.announceModel(e.instance, e.session);
    }
    const k = this.derived.get(key);
    if (!k) return;
    if (e.kind === "ended") {
      this.derived.delete(key);
      if (e.replacedBy) this.origins.set(`${e.instance}\n${e.replacedBy}`, ORIGIN_OF[e.reason ?? 0] ?? SessionOrigin.NEW);
      if (!carried) return;
      // An answer still owed in it (to the request that ended it, a new
      // session's) reaches its client first, as today's pi gives it.
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        this.hosted?.end({ instanceId: e.instance, sessionId: e.session });
      };
      if (!k.owed) return end();
      k.ending = end;
      setTimeout(end, OWED_MS).unref?.();
      return;
    }
    if (e.pushed && e.pushed > k.pushed) k.pushed = e.pushed;
    const out = e.kind === "resync" ? k.d.resynced(e.state) : k.d.derive(e.state, e.events ?? [], e.repeated);
    let announce = false;
    for (const m of out) {
      if (m.body.case === "event" && m.body.value.body.case === "announcement") announce = true;
      if (carried) this.hosted?.broadcast(e.session, m, e.instance);
    }
    if (announce) this.announceModel(e.instance, e.session);
  }

  // Seals and announces a model session, asking a push for a newer notice
  // unless its notifications are muted.
  private announceModel(instance: string, session: string): void {
    if (this.mode !== RelayMode.CARRIED || this.status.kind !== "ready" || !this.hosted) return;
    const k = this.derived.get(`${instance}\n${session}`);
    const state = this.model.state(instance, session);
    if (!k || !state) return;
    const a = k.d.announcement(state);
    const number = a.notice?.number;
    const fresh = number !== undefined && number > k.pushed;
    const push = fresh && !a.notificationsMuted;
    if (this.hosted.announce({ instanceId: instance, sessionId: session, announcement: () => a }, push) && fresh) {
      k.pushed = number!;
      this.model.pushed(instance, session, number!);
    }
  }

  /** A pi's answers kept for repeats: a repeat gets its answer and is not run. */
  keep(replies: { sessionId: string; clientKey: Uint8Array; requestId: string; message: Uint8Array }[]): void {
    const now = Date.now();
    for (const r of replies.slice(-KEPT_MAX)) {
      let reply: SessionMessage;
      try {
        reply = fromBinary(SessionMessageSchema, r.message);
      } catch {
        continue;
      }
      this.kept.set(`${r.sessionId}\n${Buffer.from(r.clientKey).toString("hex")}\n${r.requestId}`, { reply, at: now });
    }
    for (const k of this.kept.keys()) {
      if (this.kept.size <= KEPT_MAX) break;
      this.kept.delete(k);
    }
  }

  // An old client's request for a model session.
  private modelRequest(instance: string, session: string, clientKey: Uint8Array, m: SessionMessage, deliver: (m: SessionMessage) => void): void {
    const key = `${instance}\n${session}`;
    const k = this.derived.get(key);
    const state = this.model.state(instance, session);
    const id = messageRequestId(m);
    if (!k || !state) return deliver(errorReply(id, ErrorCode.SESSION_GONE, "the session has ended"));
    const who = Buffer.from(clientKey).toString("hex");
    if (m.body.case === "attachmentChunk") return this.chunk(`${session}\n${who}\n`, m.body.value);
    const old = Date.now() - DEDUPE_MS;
    for (const [x, v] of this.kept) if (v.at < old) this.kept.delete(x);
    const kept = this.kept.get(`${session}\n${who}\n${id}`);
    if (kept) return deliver(kept.reply);
    if (m.body.case === "historyRequest" && pathOf(state, new Map()).missing) return void this.modelHistory(instance, session, k.d, m.body.value, id, deliver);
    const t = k.d.translate(m, state);
    if (t.kind === "reply") return deliver(t.reply);
    if (t.kind === "none") return;
    if (t.kind === "computer") {
      void this.service.request(t.request, clientName(clientKey), t.launchId ? { launchId: t.launchId, beside: instance } : undefined).then((r) => deliver(computerReplyV1(id, r)));
      return;
    }
    const cmd = t.command;
    if (cmd.body.case === "prompt") {
      const why = this.take(`${session}\n${who}\n`, cmd.body.value.attachments);
      if (why) return deliver(errorReply(id, ErrorCode.INVALID, why));
    }
    k.owed = (k.owed ?? 0) + 1;
    this.model.sessionCommand(instance, session, cmd, {
      key: clientKey,
      name: clientName(clientKey),
      done: (r) => {
        deliver(r.$typeName === "pirc.v2alpha1.Rejection" ? k.d.replyOf(m, create(SessionReplySchema, { body: { case: "rejection", value: r } })) : k.d.replyOf(m, r));
        if (--k.owed! === 0) k.ending?.();
      },
    });
  }

  // A piece of a file for a prompt to come, as today's pis take it: never
  // answered; out of order or past the cap, the file fails, and the prompt
  // naming it is refused saying why. Offset 0 starts it afresh, as a
  // client's retry does. `at` is the session and client.
  private chunk(at: string, c: { id: string; offset: bigint; data: Uint8Array }): void {
    if (!c.id) return;
    const old = Date.now() - CHUNKS_KEPT_MS;
    for (const [x, v] of this.chunks) if (v.at < old) this.chunks.delete(x);
    const key = at + c.id;
    const fail = (failed: string) => void this.chunks.set(key, { parts: [], size: 0, at: Date.now(), failed });
    if (c.offset === 0n) this.chunks.set(key, { parts: [], size: 0, at: Date.now() });
    const had = this.chunks.get(key);
    if (!had) return fail("its file's first piece is missing");
    if (had.failed) return;
    if (Number(c.offset) !== had.size) return fail("its file's pieces came out of order");
    let pending = 0;
    for (const [x, v] of this.chunks) if (x.startsWith(at) && !v.whole) pending += v.size;
    if (pending + c.data.length > ATTACHMENTS_MAX) return fail(`its files are over ${ATTACHMENTS_MAX / (1024 * 1024)} MiB`);
    had.parts.push(c.data);
    had.size += c.data.length;
    had.at = Date.now();
  }

  // A prompt's files from their pieces, put inline, or why not. Either way
  // the pieces are done with; files taken are kept a while for the
  // prompt's resend.
  private take(at: string, attachments: Attachment[]): string | undefined {
    const named = attachments.filter((a) => a.ref);
    const keys = named.map((a) => at + a.ref);
    const why = ((): string | undefined => {
      if (new Set(keys).size !== keys.length) return "a file is named twice";
      if (named.reduce((n, a) => n + Number(a.size), 0) > ATTACHMENTS_MAX) return `its files are over ${ATTACHMENTS_MAX / (1024 * 1024)} MiB`;
      for (const [i, a] of named.entries()) {
        const c = this.chunks.get(keys[i]!);
        if (!c) return `no file came for ${a.name}`;
        if (c.failed) return c.failed;
        if ((c.whole?.length ?? c.size) !== Number(a.size)) return `${a.name} came incomplete`;
      }
      return undefined;
    })();
    if (why) {
      for (const k of keys) this.chunks.delete(k);
      return why;
    }
    for (const [i, a] of named.entries()) {
      const c = this.chunks.get(keys[i]!)!;
      c.whole ??= Buffer.concat(c.parts);
      c.parts = [];
      c.at = Date.now();
      a.inline = c.whole;
      a.ref = "";
    }
    return undefined;
  }

  // Today's history of a session pircd holds only the latest of: its
  // path, after pages of the entries before it from the adapter, until
  // there are `limit` (every one for 0, up to HISTORY_PAGES pages). A page
  // is right whenever it comes, so the leaf moving meanwhile only changes
  // which entries the path takes.
  private async modelHistory(instance: string, session: string, d: Derivation, r: { limit: number; afterEntryId: string }, id: string, deliver: (m: SessionMessage) => void): Promise<void> {
    const paged = new Map<string, Entry>();
    for (let i = 0; ; i++) {
      const state = this.model.state(instance, session);
      if (!state) return deliver(errorReply(id, ErrorCode.SESSION_GONE, "the session has ended"));
      const p = pathOf(state, paged);
      const { m: h, cut } = d.historyOf(state, id, r.limit, r.afterEntryId, p.entries, p.missing !== "");
      const v = h.body.value as { items: unknown[]; truncated: boolean; fromEntry: boolean };
      // Older pages would not help: what follows the entry was found, the
      // limit is reached, the frame is full, or the path is whole.
      if (i >= HISTORY_PAGES || !v.truncated || v.fromEntry || cut || (r.limit > 0 && v.items.length >= r.limit) || !p.missing) return deliver(h);
      const page = await this.model.older(instance, session, p.missing, HISTORY_PAGE);
      // None came, or it brought nothing new: what there is.
      if (!page || !page.entries.some((e) => !paged.has(e.id))) i = HISTORY_PAGES;
      for (const e of page?.entries ?? []) paged.set(e.id, e);
    }
  }

  // An agent started by its manifest's recipe: a terminal agent through
  // the launcher, a headless one as pircd's own child.
  private async launchAgent(l: AgentLaunch): Promise<void> {
    const opened = await this.launchOpening(l);
    if (opened !== "headless") this.launches?.opened(l.launchId, { agent: l.agent, folder: l.path, name: l.name }, opened && paneOf(opened, runTool), opened ? "" : "this launcher does not say which pane it opened, so its screen cannot be shown");
  }

  private async launchOpening(l: AgentLaunch): Promise<Opened | undefined | "headless"> {
    const m = l.manifest;
    if (!m?.launchCommand.length) throw new Error(`${l.agent} cannot be launched here`);
    const command = agentCommand(m, l, (this.o.agentArgs ?? agentArgs)(l.agent));
    if (l.resume && !m.resumeArgs.length) throw new Error(`${l.agent} cannot resume a past session here`);
    if (m.headless) {
      const child = spawn(command[0]!, command.slice(1), { cwd: l.path, env: { ...process.env, ...m.launchEnv, [LAUNCH_ENV]: l.launchId }, detached: true, stdio: "ignore" });
      child.on("error", (e) => this.o.log(`launch ${l.launchId}: ${e.message}`));
      child.unref();
      return "headless";
    }
    if (!this.o.machine) throw new Error("this pircd does not launch");
    return this.o.machine.launchAgent(await this.reportBeside(l.beside), l.launcher, command, { ...m.launchEnv }, { cwd: l.path, name: launchName(l.name), launchId: l.launchId });
  }

  // pi's manifest, with the command that runs it, for listing its saved
  // sessions with pi's own package while no pi runs.
  private savedPi(agent: string): Manifest | undefined {
    if (agent !== "pi") return undefined;
    return [...this.model.agents(), ...this.known.list()].find((x) => x.agent?.id === "pi" && x.launchCommand.length > 0);
  }

  // pi's saved sessions, while no pi runs to ask.
  private listSaved(list: ListPastSessions): Promise<PastSessions | Rejection> | undefined {
    if (list.agent === "agy") {
      if (!agyInstalled()) return undefined;
      return agyPastSessions(list).then(
        (v) => create(PastSessionsSchema, v),
        (e: unknown) => {
          this.o.log(`agy's past sessions: ${(e as Error).message}`);
          return create(RejectionSchema, { code: NOT_OFFERED, message: `agy's past sessions could not be read here: ${(e as Error).message}` });
        },
      );
    }
    const m = this.savedPi(list.agent);
    if (!m) return undefined;
    return piSavedSessions(m.launchCommand, { ...m.launchEnv }, list).catch((e: unknown) => {
      this.o.log(`pi's saved sessions: ${(e as Error).message}`);
      return create(RejectionSchema, { code: NOT_OFFERED, message: `pi's saved sessions could not be read here: ${(e as Error).message}` });
    });
  }

  // Runs an agent's catalogue to list its past sessions: false if no
  // adapter of it said how.
  private catalogue(agent: string): boolean {
    const m = [...this.model.agents(), ...this.known.list()].find((x) => x.agent?.id === agent && x.catalogueCommand.length);
    if (!m) return false;
    const c = m.catalogueCommand;
    const child = spawn(c[0]!, c.slice(1), { env: { ...process.env, ...m.launchEnv }, detached: true, stdio: "ignore" });
    child.on("error", (e) => this.o.log(`${agent}'s catalogue: ${e.message}`));
    child.unref();
    return true;
  }

  // --- Pis ----------------------------------------------------------------

  // The one session the link of a bridge process holds on the model, for
  // agy's bridges taking another's over (agy-find.ts).
  private heldBy(pid: number): HeldBy | undefined {
    const pi = [...this.pis].find((p) => p.pid === pid);
    if (!pi) return undefined;
    const held = this.model.held().filter((h) => h.instance === pi.instanceId);
    if (held.length !== 1) return undefined;
    const { session, state } = held[0]!;
    const info = state.info;
    const idle = info?.state?.status === 1 && !state.requests.length && !info.openRequests;
    return { instance: pi.instanceId, sessionId: session, idle, startedAt: info?.startedAt ?? 0n };
  }

  /** A pi greeted at version 2 or later. */
  add(pi: CarriedPi): void {
    this.pis.add(pi);
    const t = this.gone.get(pi.instanceId);
    if (t) {
      clearTimeout(t);
      this.gone.delete(pi.instanceId);
    }
    pi.send({ case: "relay", value: this.relayState(pi) });
  }

  /** A pi's connection closed: its sessions go once no connection of its instance is left. */
  remove(pi: CarriedPi): void {
    if (!this.pis.delete(pi)) return;
    for (const [id, p] of this.pending) {
      if (p.pi !== pi) continue;
      this.pending.delete(id);
      p.deliver(errorReply(p.requestId, ErrorCode.SESSION_GONE, "the pi went"));
    }
    if (this.connsOf(pi.instanceId).length) {
      // Sessions only it held end now.
      for (const sessionId of pi.sessions.keys()) if (!this.holder(pi.instanceId, sessionId)) this.hosted?.end({ instanceId: pi.instanceId, sessionId });
      return;
    }
    clearTimeout(this.gone.get(pi.instanceId));
    const t = setTimeout(() => {
      this.gone.delete(pi.instanceId);
      if (this.connsOf(pi.instanceId).length || this.stopped) return;
      this.o.log(`pi ${pi.instanceId} has gone`);
      if (this.mode === RelayMode.CARRIED) this.hosted?.instanceGone(pi.instanceId);
    }, GONE_GRACE_MS);
    t.unref();
    this.gone.set(pi.instanceId, t);
  }

  frame(pi: CarriedPi, f: PiFrame): void {
    const k = f.kind;
    switch (k.case) {
      case "announce": {
        let a: SessionAnnouncement;
        try {
          a = fromBinary(SessionAnnouncementSchema, k.value.announcement);
        } catch {
          return this.o.log(`pi ${pi.instanceId} sent an announcement that does not parse`);
        }
        const before = pi.sessions.get(k.value.sessionId);
        let pushed = k.value.pushed;
        if (before && before.pushed > pushed) pushed = before.pushed;
        pi.sessions.set(k.value.sessionId, { bytes: k.value.announcement, announcement: a, pushed });
        if (a.launchId) this.launches?.announcedId(a.launchId);
        pi.at = ++this.seq;
        return this.announceOne(pi.instanceId, k.value.sessionId);
      }
      case "sessionGone": {
        pi.sessions.delete(k.value.sessionId);
        if (!this.holder(pi.instanceId, k.value.sessionId) && this.mode === RelayMode.CARRIED) this.hosted?.end({ instanceId: pi.instanceId, sessionId: k.value.sessionId });
        return;
      }
      case "broadcast":
        if (this.current(pi.instanceId) !== pi || this.mode !== RelayMode.CARRIED) return;
        return this.hosted?.broadcast(k.value.sessionId, k.value.message, pi.instanceId);
      case "report": {
        const m = this.o.machine;
        const was = m?.defaultLauncher(this.newestReport());
        m?.reported(pi, toReport(k.value));
        // The computer's launcher follows the newest pi's report: a pi
        // found in Rex after it first reported changes it, for clients
        // that have the computer already.
        const now = m?.defaultLauncher(this.newestReport());
        if (m && now !== was) {
          this.o.log(`the default launcher is now ${now || "none"}, was ${was || "none"}`);
          this.service.changed();
          this.model.computerChanged();
          // Each session's announcement names it too, for old clients.
          for (const key of this.derived.keys()) {
            const [instance, session] = key.split("\n");
            this.announceModel(instance!, session!);
          }
        }
        if (m?.announcing) this.announceOwn();
        return;
      }
      case "reply": {
        const p = this.pending.get(k.value.id);
        if (!p || p.pi !== pi) return;
        this.pending.delete(k.value.id);
        let m: SessionMessage;
        try {
          m = fromBinary(SessionMessageSchema, k.value.message);
        } catch {
          m = errorReply(p.requestId, ErrorCode.PI_FAILED, "the pi's answer does not parse");
        }
        return p.deliver(m);
      }
    }
  }

  private connsOf(instanceId: string): CarriedPi[] {
    return [...this.pis].filter((p) => p.instanceId === instanceId);
  }

  // The connection of an instance clients' messages go to: the one that
  // announced most recently.
  private current(instanceId: string): CarriedPi | undefined {
    let best: CarriedPi | undefined;
    for (const p of this.pis) if (p.instanceId === instanceId && (!best || p.at > best.at)) best = p;
    return best;
  }

  private holder(instanceId: string, sessionId: string): CarriedPi | undefined {
    const c = this.current(instanceId);
    if (c?.sessions.has(sessionId)) return c;
    for (const p of this.pis) if (p.instanceId === instanceId && p.sessions.has(sessionId)) return p;
    return undefined;
  }

  // Every session carried, from each instance's current connection.
  private lives(): Carried[] {
    const out: Carried[] = [];
    const seen = new Set<string>();
    for (const p of this.pis) {
      if (seen.has(p.instanceId)) continue;
      seen.add(p.instanceId);
      const c = this.current(p.instanceId)!;
      for (const [sessionId, k] of c.sessions) out.push({ instanceId: c.instanceId, sessionId, announcement: () => k.announcement });
    }
    for (const [key, k] of this.derived) {
      const [instanceId, sessionId] = key.split("\n") as [string, string];
      const state = this.model.state(instanceId, sessionId);
      if (state) out.push({ instanceId, sessionId, announcement: () => k.d.announcement(state) });
    }
    const own = this.own();
    if (own) out.push(own);
    return out;
  }

  // The machine's own session, with the launcher on.
  private own(): Carried | undefined {
    const m = this.o.machine;
    if (!m || !(m.announcing || this.o.selfHosted)) return undefined;
    return { sessionId: m.sessionId, announcement: () => m.announcement(this.newestReport()) };
  }

  // The settings a launch beside an instance takes: the newest pi of its
  // group, else the newest pi. An instance connected that has yet to
  // report (a moment after it starts) is waited for, a while.
  private async reportBeside(instance: string | undefined): Promise<Report | undefined> {
    for (let t = 0; instance && t < REPORT_WAIT_MS; t += 100) {
      const asking = [...this.pis].filter((p) => p.instanceId === instance);
      if (!asking.length || asking.some((p) => p.report) || asking.every((p) => (p.version ?? 3) < 3)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    const reporting = [...this.pis].filter((p) => p.report);
    const named = reporting.find((p) => p.instanceId === instance);
    if (!named || !this.o.machine) return this.newestReport();
    return this.o.machine.besideGroup(named, reporting);
  }

  private newestReport(): Report | undefined {
    let best: CarriedPi | undefined;
    for (const p of this.pis) if (p.report && (!best || (p.reportedAt ?? 0) > (best.reportedAt ?? 0))) best = p;
    return best?.report;
  }

  /**
   * Announces the machine's own session, or ends it, as the launcher
   * setting now says; also on a relay without host endpoints, where pircd
   * stays only to launch.
   */
  announceOwn(): void {
    if (this.status.kind !== "ready" || !this.hosted) return;
    const own = this.own();
    if (own) {
      if (this.hosted.announce(own)) this.ownAnnounced = true;
    } else if (this.ownAnnounced && this.o.machine) {
      this.hosted.end({ sessionId: this.o.machine.sessionId });
      this.ownAnnounced = false;
    }
  }

  // Seals and announces a session, asking a push for a notice newer than
  // the last pushed, unless its notifications are muted; the pi is told
  // what was pushed.
  private announceOne(instanceId: string | undefined, sessionId: string): void {
    if (instanceId !== undefined && this.derived.has(`${instanceId}\n${sessionId}`)) return this.announceModel(instanceId, sessionId);
    if (instanceId === undefined || (this.o.machine && sessionId === this.o.machine.sessionId && instanceId === this.o.instanceId)) return this.announceOwn();
    if (this.mode !== RelayMode.CARRIED || this.status.kind !== "ready") return;
    const pi = this.holder(instanceId, sessionId);
    const k = pi?.sessions.get(sessionId);
    if (!pi || !k || !this.hosted) return;
    const number = k.announcement.notice?.number;
    const fresh = number !== undefined && number > k.pushed;
    const muted = fresh && k.announcement.notificationsMuted;
    const push = fresh && !muted;
    const sent = this.hosted.announce({ instanceId, sessionId, announcement: () => k.announcement }, push);
    if (sent && (push || muted)) {
      k.pushed = number!;
      pi.send({ case: "pushed", value: { sessionId, number: number! } });
    }
  }

  private request(instanceId: string, sessionId: string, clientKey: Uint8Array, m: SessionMessage, deliver: (m: SessionMessage) => void): void {
    if (this.derived.has(`${instanceId}\n${sessionId}`)) return this.modelRequest(instanceId, sessionId, clientKey, m, deliver);
    const machine = this.o.machine;
    const pi = this.holder(instanceId, sessionId);
    if (machine) {
      const own = sessionId === machine.sessionId && (instanceId === "" || instanceId === this.o.instanceId) && (machine.announcing || !!this.o.selfHosted);
      const taken = machine.take({
        own,
        named: pi,
        pis: [...this.pis],
        clientKey,
        m,
        deliver,
        passOn: (d) => (pi ? this.toPi(pi, sessionId, clientKey, m, d) : d(errorReply(messageRequestId(m), ErrorCode.SESSION_GONE, "session is no longer live in this process"))),
        announced: (launchId) => this.announced(launchId),
        toPi: (to, msg, d) => {
          const p = to as CarriedPi;
          const session = p.sessions.keys().next().value;
          if (session === undefined) return d(errorReply(messageRequestId(msg), ErrorCode.SESSION_GONE, "no pi here has a session to ask"));
          this.toPi(p, session, clientKey, msg, d);
        },
      });
      if (taken) return;
    }
    if (!pi) return deliver(errorReply(messageRequestId(m), ErrorCode.SESSION_GONE, "session is no longer live in this process"));
    this.toPi(pi, sessionId, clientKey, m, deliver);
  }

  // Whether a session carrying this launch ID is announced here.
  private announced(launchId: string): boolean {
    for (const p of this.pis) for (const k of p.sessions.values()) if (k.announcement.launchId === launchId) return true;
    return this.model.held().some((h) => h.state.info?.launchId === launchId);
  }

  private toPi(pi: CarriedPi, sessionId: string, clientKey: Uint8Array, m: SessionMessage, deliver: (m: SessionMessage) => void): void {
    const requestId = messageRequestId(m);
    const id = ++this.nextId;
    // A piece of a file, for a prompt to come, is never answered.
    if (m.body.case !== "attachmentChunk") {
      this.pending.set(id, { pi, deliver, requestId });
      if (this.pending.size > PENDING_MAX) {
        const [oldest, p] = this.pending.entries().next().value!;
        this.pending.delete(oldest);
        p.deliver(errorReply(p.requestId, ErrorCode.BUSY, "too many requests waiting"));
      }
    }
    pi.send({ case: "request", value: { id, sessionId, clientKey, message: toBinary(SessionMessageSchema, m) } });
  }

  // --- The relay ------------------------------------------------------------

  private onStatus(s: HostedStatus): void {
    this.status = s;
    this.o.log(`relay ${s.kind}${"reason" in s ? `: ${s.reason}` : ""}`);
    if (s.kind === "removed" || s.kind === "left" || s.kind === "conflict") {
      this.o.ended(s.kind === "removed" ? "this computer was removed from its account" : s.kind === "left" ? "this computer left its account, or joined another" : "the account's phone signed two lists with one counter");
      return;
    }
    if (s.kind === "ready") {
      const mode = s.hostEndpoints ? RelayMode.CARRIED : RelayMode.DIRECT;
      if (mode !== this.mode) {
        this.o.log(mode === RelayMode.CARRIED ? "the relay takes host endpoints: pis are carried" : "the relay takes no host endpoints: pis connect directly");
        // Pis going direct announce themselves; what they announced here
        // would be stale when they come back.
        if (mode === RelayMode.DIRECT) for (const p of this.pis) p.sessions.clear();
      }
      this.mode = mode;
    }
    for (const p of this.pis) p.send({ case: "relay", value: this.relayState(p) });
    if (s.kind !== "ready") return;
    if (this.mode === RelayMode.CARRIED) for (const c of this.lives()) this.announceOne(c.instanceId, c.sessionId);
    else this.announceOwn();
  }

  private relayState(pi: CarriedPi): RelayState {
    const s = this.status;
    return create(RelayStateSchema, {
      mode: this.o.selfHosted && (pi.version ?? 0) < 4 ? RelayMode.DIRECT : this.mode,
      state: s.kind,
      reason: "reason" in s ? s.reason : "",
      origin: this.hosted?.info.origin ?? "",
      listCounter: this.hosted?.listCounter ?? 0n,
    });
  }
}

/** A LaunchReport as the launching code takes it. */
export function toReport(r: LaunchReport): Report {
  return {
    rex: r.rex ? { server: r.rex.server, block: r.rex.block, sessionId: r.rex.sessionId, session: r.rex.session, window: r.rex.window } : undefined,
    tmux: r.tmux ? { socket: r.tmux.socket, pane: r.tmux.pane, session: r.tmux.session, window: r.tmux.window } : undefined,
    herdr: r.herdr ? { socket: r.herdr.socket, pane: r.herdr.pane, workspace: r.herdr.workspace } : undefined,
    zellij: r.zellij ? { sockets: r.zellij.sockets, cache: r.zellij.cache, session: r.zellij.session, sessionId: r.zellij.sessionId, pane: r.zellij.pane } : undefined,
    cmux: r.cmux ? { socket: r.cmux.socket, workspace: r.cmux.workspace, surface: r.cmux.surface } : undefined,
    command: [...r.command],
    path: r.path,
    shell: r.shell,
    env: { ...r.env },
    tmuxTmpdir: r.tmuxTmpdir || undefined,
    rexServer: r.rexServer || undefined,
    agentPid: r.agentPid || undefined,
  };
}

/** A computer request's reply as today's answer to the request it came from. */
export function computerReplyV1(requestId: string, r: ComputerReply | Rejection): SessionMessage {
  if (r.$typeName === "pirc.v2alpha1.Rejection") return errorReply(requestId, r.code === 4 ? ErrorCode.SESSION_GONE : ErrorCode.INVALID, r.message);
  if (r.body.case === "pastSessions") {
    const at = (v: bigint) => (v ? timestampFromMs(Number(v)) : undefined);
    return create(SessionMessageSchema, {
      body: {
        case: "pastSessions",
        value: {
          requestId,
          sessions: r.body.value.sessions.map((p) => ({ path: p.id, sessionId: p.sessionId || p.id, cwd: p.folder, name: p.title, firstPrompt: p.firstPrompt, createdAt: at(p.createdAt), modifiedAt: at(p.modifiedAt), messageCount: p.messages })),
          truncated: r.body.value.next !== "",
        },
      },
    });
  }
  return accepted(requestId);
}

// The session's conversation from pircd's copy and entries paged in.
function pathOf(s: SessionState, paged: Map<string, Entry>): { entries: Entry[]; missing: string } {
  const out: Entry[] = [];
  const seen = new Set<string>();
  let id = s.leaf;
  while (id && !seen.has(id)) {
    const e = findEntry(s, id) ?? paged.get(id);
    if (!e) return { entries: out.reverse(), missing: id };
    seen.add(id);
    out.push(e);
    id = e.parent;
  }
  return { entries: out.reverse(), missing: "" };
}

/**
 * pi's saved sessions, read with pi's own package from the command that
 * runs it (machine.ts listThroughPi), as a running pi lists them (host.ts
 * pastSessions): a page, newest change first.
 */
export async function piSavedSessions(command: string[], env: Record<string, string>, list: ListPastSessions, read = listThroughPi): Promise<PastSessions> {
  const ms = (d: unknown) => BigInt(new Date(d as string).getTime() || 0);
  const all = (await read(command, env, true))
    .filter((x) => !list.folder || x.cwd === list.folder)
    .map((x) => ({ id: x.path, sessionId: x.id, title: x.name ?? "", folder: x.cwd, firstPrompt: typeof x.firstMessage === "string" ? x.firstMessage : "", createdAt: ms(x.created), modifiedAt: ms(x.modified), messages: x.messageCount }));
  return create(PastSessionsSchema, { agent: "pi", ...page(all, list) });
}
