// The computer as a v2 client sees it (computer.proto): its agents, from
// their adapters' manifests, its launchers and the default, and each
// part's version and status; and its requests: launching an agent by its
// manifest's recipe, checking a folder, an agent's past sessions, and
// resuming one. A launch runs once per client and idempotency key.
import { create } from "@bufbuild/protobuf";
import type { Manifest } from "@pirc/protocol/local";
import { ComputerReplySchema, ComputerSchema, RejectionSchema, type Computer, type ComputerReply, type ComputerRequest, type PastSessions, type Rejection } from "@pirc/protocol/v2";

import { launchFolder } from "../launch.ts";
import { compareReleases, isRelease } from "./builds.ts";
import { MODEL, INVALID, NOT_OFFERED, type ModelHost } from "./model.ts";
import type { Moves } from "./moves.ts";
import type { PendingLaunches } from "./pending.ts";
import { KEYS } from "../pane.ts";
import { MODEL_MINOR } from "./wire.ts";

/** How long a launch's reply is kept for its repeats. */
export const LAUNCH_KEPT_MS = 10 * 60_000;
const KEPT = 256;

/** One launch, as pircd makes it. */
export interface AgentLaunch {
  agent: string;
  // The folder as the client gave it, and as checked.
  folder: string;
  path: string;
  launcher: string;
  name: string;
  // A past session resumed.
  resume?: string;
  launchId: string;
  manifest?: Manifest;
  // The agent instance whose session asked: the new one opens beside it.
  beside?: string;
}

// The session a launch opens beside: today's client's own, else the one a
// v2 client names.
function besideOf(as: LaunchAs | undefined, beside: string): LaunchAs | undefined {
  if (as?.beside || !beside) return as;
  return { launchId: as?.launchId ?? "", beside };
}

/** How today's clients' launches go: under their request's ID, beside their session. */
export interface LaunchAs {
  launchId: string;
  beside: string;
}

export interface ComputerOptions {
  // Whether pircd lists this agent's saved sessions itself, with none of
  // its adapters connected (ModelOptions.listSaved).
  listsSaved?: (agent: string) => boolean;
  // Restarting and moving agents (Restart, Move, ListGroups); unset where
  // pircd does not launch.
  moves?: Moves;
  // Launches whose sessions have not announced themselves (AnswerLaunch,
  // ForgetLaunch); unset where pircd does not launch.
  pending?: PendingLaunches;
  name: string;
  hostname: string;
  pircdVersion: string;
  model: ModelHost;
  // The launchers here, and the default.
  launchers: () => { id: string; name: string }[];
  launcher: () => string;
  // A folder typed in a client, checked: its full path, or why not.
  folder: (given: string) => { path: string } | { problem: string };
  // Starts an agent; rejects saying why it could not.
  launch: (l: AgentLaunch) => Promise<void>;
  newLaunchId: () => string;
  // The agents known here from before that can still be started
  // (known.ts), offered while none of their adapters is connected.
  known?: () => Manifest[];
  // The computer as clients see it, instead of one made from the
  // manifests (the shared cases give it whole).
  describe?: () => Computer;
  now?: () => number;
}

/** A folder typed in a client, checked; why not says the folder as typed. */
export function checkFolder(given: string, home?: string): { path: string } | { problem: string } {
  const f = launchFolder(given, home);
  if ("path" in f) return f;
  const g = given.trim();
  const full = g === "~" || g.startsWith("~/") ? undefined : g;
  return { problem: full ? f.problem : f.problem.replace(/: .*$/, `: ${g}`) };
}

// How long a computer made is used for, unless it changes sooner.
const COMPUTER_KEPT_MS = 2000;

const reject = (code: number, message: string): Rejection => create(RejectionSchema, { code, message });

/** The computer from what its adapters said, its launchers and versions. */
export function computerOf(o: Pick<ComputerOptions, "name" | "hostname" | "pircdVersion" | "launchers" | "launcher" | "moves" | "listsSaved">, manifests: Manifest[], known: Manifest[] = []): Computer {
  // Each agent once: the manifest of its newest adapter.
  const by = new Map<string, Manifest>();
  for (const m of manifests) {
    const id = m.agent?.id;
    if (!id) continue;
    const had = by.get(id);
    if (!had || compareReleases(m.agent!.adapterVersion, had.agent!.adapterVersion) > 0) by.set(id, m);
  }
  const agents = [...by.values()].map((m) => ({
    agent: m.agent,
    launch: m.launchCommand.length > 0,
    why: m.launchCommand.length > 0 ? "" : "its adapter cannot start it here",
    pastSessions: m.catalogueCommand.length > 0 || manifests.some((x) => x.agent?.id === m.agent!.id) || (o.listsSaved?.(m.agent!.id) ?? false),
    headless: m.headless,
  }));
  // An agent with none of its adapters connected, known from before and
  // still installed: offered to start, its past sessions by its catalogue.
  for (const m of known) {
    if (by.has(m.agent?.id ?? "") || !m.agent?.id) continue;
    agents.push({ agent: m.agent, launch: true, why: "", pastSessions: m.catalogueCommand.length > 0 || (o.listsSaved?.(m.agent.id) ?? false), headless: m.headless });
  }
  const parts = [{ name: "pircd", version: o.pircdVersion, status: 1, why: "" }];
  for (const m of by.values()) {
    const v = m.agent!.adapterVersion;
    let status = 1;
    let why = "";
    if (m.minor < MODEL_MINOR) {
      status = 3;
      why = `it speaks the session model's minor ${m.minor}, below this pircd's ${MODEL_MINOR}`;
    } else if (isRelease(v) && isRelease(o.pircdVersion) && compareReleases(v, o.pircdVersion) < 0) {
      status = 2;
      why = `${o.pircdVersion} or later is advised`;
    }
    parts.push({ name: `${m.agent!.name} adapter`, version: v, status, why });
  }
  return create(ComputerSchema, { name: o.name, hostname: o.hostname, models: [MODEL], pircdVersion: o.pircdVersion, agents, launchers: o.launchers(), launcher: o.launcher(), parts, moves: !!o.moves });
}

export class ComputerService {
  // Launch replies by client and idempotency key, and those under way.
  private readonly kept = new Map<string, { at: number; reply?: ComputerReply | Rejection; waiting: ((r: ComputerReply | Rejection) => void)[] }>();
  // Past sessions' folders, from the lists given, for resuming them.
  private readonly folders = new Map<string, string>();
  private readonly now: () => number;

  constructor(private readonly o: ComputerOptions) {
    this.now = o.now ?? Date.now;
  }

  // The computer made last, and when: finding the launchers reads PATH
  // and host.json, too slow for every event sent.
  private made?: { at: number; computer: Computer };

  computer(): Computer {
    if (this.o.describe) return this.o.describe();
    const now = this.now();
    if (this.made && now - this.made.at < COMPUTER_KEPT_MS) return this.made.computer;
    const computer = computerOf(this.o, this.o.model.agents(), this.o.known?.() ?? []);
    computer.pending = this.o.pending?.list() ?? [];
    this.made = { at: now, computer };
    return computer;
  }

  /** The agents or the launcher changed: the computer is made afresh. */
  changed(): void {
    this.made = undefined;
  }

  /** A client's request (ModelOptions.computerRequest). */
  request(r: ComputerRequest, client: string, as?: LaunchAs): Promise<ComputerReply | Rejection> {
    const b = r.body;
    switch (b.case) {
      case "checkFolder": {
        const f = this.o.folder(b.value.folder);
        return Promise.resolve("problem" in f ? reject(INVALID, f.problem) : create(ComputerReplySchema));
      }
      case "pastSessions": {
        const known = this.agent(b.value.agent);
        if (!known) return Promise.resolve(reject(INVALID, `no agent ${b.value.agent} on this computer`));
        if (!known.pastSessions) return Promise.resolve(reject(NOT_OFFERED, `${b.value.agent}'s past sessions are not listed here`));
        return this.o.model.pastSessions(b.value).then((out) => {
          if (out.$typeName === "pirc.v2alpha1.Rejection") return out;
          for (const p of out.sessions) this.remember(`${b.value.agent}\n${p.id}`, p.folder || b.value.folder);
          return create(ComputerReplySchema, { body: { case: "pastSessions", value: out as PastSessions } });
        });
      }
      case "launch":
        return this.once(client, r.idempotencyKey, () => this.launch(b.value.agent, b.value.folder, b.value.launcher, b.value.name, undefined, besideOf(as, b.value.beside)));
      case "resume": {
        const folder = this.folders.get(`${b.value.agent}\n${b.value.past}`);
        if (folder === undefined) return Promise.resolve(reject(INVALID, "list the agent's past sessions first: this one is not known here"));
        return this.once(client, r.idempotencyKey, () => this.launch(b.value.agent, folder, b.value.launcher, b.value.name, b.value.past, besideOf(as, b.value.beside)));
      }
      case "answerLaunch":
      case "forgetLaunch": {
        const pending = this.o.pending;
        if (!pending) return Promise.resolve(reject(NOT_OFFERED, "this computer's pircd does not start agents"));
        if (b.case === "forgetLaunch") {
          pending.forget(b.value.launchId);
          return Promise.resolve(create(ComputerReplySchema));
        }
        const v = b.value;
        const key = KEYS[v.key as keyof typeof KEYS];
        if (v.key && !key) return Promise.resolve(reject(INVALID, `no key ${v.key}`));
        if (key && (v.text || v.enter)) return Promise.resolve(reject(INVALID, "a key or text, not both"));
        // Keys typed once per client and key, as a launch runs once.
        return this.once(client, r.idempotencyKey, () => pending.answer(v.launchId, key ? { key } : { text: v.text, enter: v.enter }).then((why) => (why ? reject(INVALID, why) : create(ComputerReplySchema))));
      }
      case "restart":
      case "move":
      case "groups": {
        const moves = this.o.moves;
        if (!moves) return Promise.resolve(reject(NOT_OFFERED, "this computer's pircd does not start agents, so it cannot restart or move them"));
        if (b.case === "groups") return moves.groups().then((gs) => create(ComputerReplySchema, { body: { case: "groups", value: { groups: gs.map((g) => ({ id: g.id, kind: g.kind, name: g.name, number: g.number })) } } }));
        const v = b.value;
        return this.once(client, r.idempotencyKey, async () => {
          const launchId = this.o.newLaunchId();
          try {
            const started = b.case === "restart" ? (await moves.restart(v.instance, v.session, launchId), launchId) : await moves.move(v.instance, v.session, (v as { group: string }).group, launchId);
            return create(ComputerReplySchema, { body: { case: "launched", value: { launchId: started } } });
          } catch (e) {
            return reject(INVALID, (e as Error).message);
          }
        });
      }
    }
    return Promise.resolve(reject(INVALID, "an empty request"));
  }

  private agent(id: string) {
    return this.computer().agents.find((a) => a.agent?.id === id);
  }

  private async launch(agent: string, folder: string, launcher: string, name: string, resume?: string, as?: LaunchAs): Promise<ComputerReply | Rejection> {
    const known = this.agent(agent);
    if (!known) return reject(INVALID, `no agent ${agent} on this computer`);
    if (!known.launch) return reject(NOT_OFFERED, known.why || `${agent} cannot be launched here`);
    const f = this.o.folder(folder);
    if ("problem" in f) return reject(INVALID, f.problem);
    const c = this.computer();
    // A launcher the client named; none leaves it to the computer's setting.
    if (!known.headless && launcher && !c.launchers.some((l) => l.id === launcher)) return reject(INVALID, `no launcher ${launcher} on this computer`);
    const launchId = as?.launchId || this.o.newLaunchId();
    const manifest = this.o.model.agents().find((m) => m.agent?.id === agent) ?? this.o.known?.().find((m) => m.agent?.id === agent);
    try {
      await this.o.launch({ agent, folder, path: f.path, launcher: known.headless ? "" : launcher, name, resume, launchId, manifest, beside: as?.beside });
    } catch (e) {
      return reject(INVALID, (e as Error).message);
    }
    return create(ComputerReplySchema, { body: { case: "launched", value: { launchId } } });
  }

  // A launch or resume runs once per client and key: a repeat gets its
  // reply, or waits for the one under way. Refusals are not kept.
  private once(client: string, key: string, run: () => Promise<ComputerReply | Rejection>): Promise<ComputerReply | Rejection> {
    if (!key) return run();
    const k = `${client}\n${key}`;
    const old = this.now() - LAUNCH_KEPT_MS;
    for (const [x, v] of this.kept) if (v.at < old && v.reply) this.kept.delete(x);
    const seen = this.kept.get(k);
    if (seen?.reply) return Promise.resolve(seen.reply);
    if (seen) return new Promise((r) => seen.waiting.push(r));
    const entry: { at: number; reply?: ComputerReply | Rejection; waiting: ((r: ComputerReply | Rejection) => void)[] } = { at: this.now(), waiting: [] };
    this.kept.set(k, entry);
    if (this.kept.size > KEPT) this.kept.delete(this.kept.keys().next().value!);
    return run().then((reply) => {
      if (reply.$typeName === "pirc.v2alpha1.Rejection") this.kept.delete(k);
      else entry.reply = reply;
      for (const w of entry.waiting) w(reply);
      return reply;
    });
  }

  private remember(key: string, folder: string): void {
    this.folders.delete(key);
    this.folders.set(key, folder);
    if (this.folders.size > 4096) this.folders.delete(this.folders.keys().next().value!);
  }
}
