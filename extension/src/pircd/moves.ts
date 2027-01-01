// Restarting and moving a session's agent, and its tab following a rename
// (computer.proto: Restart, Move, ListGroups), done by pircd with the
// agent's report (relocate.ts). One at a time per session.
import { randomBytes } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import type { Manifest } from "@pirc/protocol/local";
import { SessionCommandSchema, type SessionCommand, type SessionState } from "@pirc/protocol/v2";

import type { Opened, Report } from "../launching.ts";
import type { Asked } from "./pending.ts";
import { launchName } from "../launch.ts";
import type { Found, Relocator, Start } from "../relocate.ts";
import { terminalOf } from "../terminals/index.ts";
import { agentCommand } from "./carry.ts";

export interface MovesOptions {
  relocator: Relocator;
  // A session as pircd holds it.
  state: (instance: string, session: string) => SessionState | undefined;
  // The newest report of the agent instance that runs a session; every
  // agent's newest.
  report: (instance: string) => Report | undefined;
  reports: () => Report[];
  // The manifest of an agent instance's adapter.
  manifest: (instance: string) => Manifest | undefined;
  // The operator's own arguments for an agent (config.ts, agentArgs).
  agentArgs: (agent: string) => string[];
  // The environment a new agent gets on top of its terminal's (Launching.env).
  env: (r: Report, launchId: string) => Record<string, string>;
  // A new tab beside the agent, as a launch beside it opens one, with the
  // manifest's environment on top of what a launch gives.
  beside: (r: Report, command: string[], extra: Record<string, string>, folder: string, name: string, launchId: string) => Promise<Opened | undefined>;
  // The pane an agent started again in, for its launch (pending.ts).
  opened?: (launchId: string, asked: Asked, pane: Opened | undefined) => void;
  // Asks the session's agent to quit, when it offers that; whether it took it.
  quit: (instance: string, session: string) => Promise<boolean>;
  log: (line: string) => void;
}

export class Moves {
  private readonly busy = new Set<string>();
  // The name each session had, to follow its changes.

  constructor(private readonly o: MovesOptions) {}

  /** The groups an agent can move to. */
  groups(): Promise<Found[]> {
    return this.o.relocator.groups(this.o.reports());
  }

  // What starting the session again takes, or why it cannot be.
  private prepare(instance: string, session: string, launchId: string): { r: Report; pid: number; start: Start; agent: string; extra: Record<string, string> } {
    const st = this.o.state(instance, session);
    if (!st?.info) throw new Error("no such session");
    const info = st.info;
    const r = this.o.report(instance);
    if (!r || !terminalOf(r)) throw new Error("this session's agent runs in none of Rex, tmux, herdr, zellij and cmux");
    const pid = r.agentPid ?? 0;
    if (!pid) throw new Error("this session's agent does not say which process it is: update its PiRC adapter");
    const m = this.o.manifest(instance);
    const agent = info.agent?.id ?? m?.agent?.id ?? "";
    if (!m?.launchCommand.length) throw new Error(`${agent || "this agent"} cannot be started here`);
    if (!m.resumeArgs.length || !info.pastId) throw new Error(`${agent || "this agent"} cannot resume this session`);
    const command = agentCommand(m, { name: "", resume: info.pastId }, this.o.agentArgs(agent));
    const env = { ...this.o.env(r, launchId), ...m.launchEnv };
    return { r, pid, agent, extra: { ...m.launchEnv }, start: { command, env, folder: info.folder } };
  }

  private async once<T>(instance: string, session: string, run: () => Promise<T>): Promise<T> {
    const key = `${instance}\n${session}`;
    if (this.busy.has(key)) throw new Error("this session is being restarted or moved already");
    this.busy.add(key);
    try {
      return await run();
    } finally {
      this.busy.delete(key);
    }
  }

  /** Stops the session's agent and starts it again in its pane. */
  restart(instance: string, session: string, launchId: string): Promise<void> {
    return this.once(instance, session, async () => {
      const p = this.prepare(instance, session, launchId);
      const shape = await this.o.relocator.shape(p.r, p.pid);
      const r = this.o.relocator.current(p.r, shape);
      await this.o.relocator.keepPane(r, shape);
      await this.stopFor(instance, session, p.pid);
      const opened = shape.how === "beside" ? await this.o.beside(r, p.start.command, p.extra, p.start.folder, launchName(shape.label), launchId) : await this.o.relocator.startInPlace(r, shape, p.start);
      this.o.opened?.(launchId, { agent: p.agent, folder: p.start.folder, name: shape.label }, opened);
      this.o.log(`restarted ${p.agent} ${session} (${shape.how})`);
    });
  }

  /** Moves the session's agent to group `id`: the launch ID when it started again, else "". */
  move(instance: string, session: string, id: string, launchId: string): Promise<string> {
    return this.once(instance, session, async () => {
      const g = (await this.groups()).find((x) => x.id === id);
      if (!g) throw new Error("no such group here now: list them again");
      const reported = this.o.report(instance);
      if (!reported || !terminalOf(reported)) throw new Error("this session's agent runs in none of Rex, tmux, herdr, zellij and cmux");
      const pid = reported.agentPid ?? 0;
      const shape = pid ? await this.o.relocator.shape(reported, pid) : undefined;
      const r = shape ? this.o.relocator.current(reported, shape) : reported;
      if (shape && this.o.relocator.movesLive(r, shape, g)) {
        await this.o.relocator.moveLive(r, shape, g);
        this.o.log(`moved ${session} to ${g.kind} ${g.name}`);
        return "";
      }
      const p = this.prepare(instance, session, launchId);
      // Its pane is not kept: it starts elsewhere.
      await this.stopFor(instance, session, p.pid);
      const opened = await this.o.relocator.startIn(g, r, p.start, shape?.label ?? "");
      this.o.opened?.(launchId, { agent: p.agent, folder: p.start.folder, name: shape?.label ?? "" }, opened);
      this.o.log(`moved ${session} to ${g.kind} ${g.name}, starting it again there`);
      return launchId;
    });
  }

  private async stopFor(instance: string, session: string, pid: number): Promise<void> {
    await this.o.relocator.stop(pid, () => this.o.quit(instance, session));
  }

  /**
   * A client renamed the session (its rename action, accepted): the
   * agent's tab takes the name, when the agent is alone in it. A name the
   * agent gave itself (Claude Code titles a new session) renames nothing.
   */
  renamed(instance: string, session: string, cmd: SessionCommand): void {
    if (cmd.body.case !== "action" || cmd.body.value.id !== "rename") return;
    const name = cmd.body.value.text.trim();
    const r = this.o.report(instance);
    if (!name || !r) return;
    this.o.relocator.rename(r, name).then(
      (done) => done && this.o.log(`renamed ${session}'s tab to ${name}`),
      (e) => this.o.log(`renaming ${session}'s tab: ${(e as Error).message}`),
    );
  }
}

/** A quit for the session's agent, as a client's command: whether it ran. */
export function quitCommand(idempotencyKey = randomBytes(16).toString("hex")) {
  return create(SessionCommandSchema, { idempotencyKey, body: { case: "action", value: { id: "quit" } } });
}
