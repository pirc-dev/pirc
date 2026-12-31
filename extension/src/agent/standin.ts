// A stand-in for pi's extension API, for a bridge between another coding
// agent's session and PiRC (claude/bridge.ts, codex/bridge.ts). The
// extension's own host and session code run against it, so that the session
// is announced, its conversation kept and its requests answered exactly as a
// pi session's are, through the computer's pircd: the same account, relay
// and devices as the pis beside it.
//
// The agent says what happens in its session through the calls this returns
// (the user's messages, the model's steps, tool calls and their results,
// turns); what PiRC's clients ask comes back to it through `Agent`.
//
// A bridge only ever joins a running pircd's account; it never joins or
// leaves an account, enrols, starts a launcher or connects to a relay by
// itself.
import type { Builtin } from "../pi/commands.ts";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";

import { requestName } from "@pirc/protocol";
import { RelayMode, type PircdFrame, type PircdWelcome } from "@pirc/protocol/local";

import { accountDir, hasAccount, readInfo, readSecrets, signingKeyOf } from "../account.ts";
import { configPath, pircdSettings } from "../config.ts";
import { Host } from "../host.ts";
import type { AgentMessage } from "../convert.ts";
import { pircdPaths } from "../pircd/files.ts";
import { ownReport, reportFrame } from "../launching.ts";
import { cleanEnv, PircdLink } from "../pircd/link.ts";
import type { PiFrameKind } from "../pircd/wire.ts";

export type Model = { provider: string; id: string; name: string; reasoning: boolean; contextWindow: number; input: string[] };

export type PromptPart = { type: string; text?: string; data?: string; mimeType?: string };

/** What the agent does for PiRC's clients. */
export interface Agent {
  /** The agent's name, as clients show it: "Claude Code", "Codex". */
  name: string;
  /** The bridge's version, as the announcement carries it. */
  version: string;
  /** The agent's own process, which a restart stops; unset when not known. */
  pid?: number;
  /**
   * The instance to connect to pircd as: another bridge's, to take its
   * session over (agy's, after its plugin is updated); a new one when unset.
   */
  instanceId?: string;
  /** The requests the agent answers; clients offer nothing else. */
  requests: string[];
  /** The agent's built-in slash commands, as clients run them (pi/commands.ts); none when unset. */
  builtins?: readonly Builtin[];
  /** The models offered, the session's own first. */
  models(): Model[];
  /** The model API name assistant messages carry ("anthropic-messages"). */
  api: string;
  /** A client's prompt; steer when the session is working and the client asked to steer. */
  prompt(parts: PromptPart[], steer: boolean): Promise<{ ok: boolean; text: string }>;
  abort(): void;
  compact(instructions: string | undefined): Promise<{ ok: boolean; text: string }>;
  rename(name: string): void;
  setModel(m: Model): Promise<void>;
  /** pi's thinking level: off, minimal, low, medium, high, xhigh. */
  setThinking(level: string): void;
  /** Words for the agent's status line, where it has one. */
  status(text: string): void;
  /** Where pircd's bundle is, beside the bridge; undefined when none is. */
  pircd: string | undefined;
  /** Why nothing is shared when pircd is turned off or there is no account. */
  offline(joined: boolean): string;
  /**
   * The session on the session model instead (local version 4), when the
   * agent has an adapter for it and pircd offers it: the link's sends, and
   * what to do as it connects, drops, and with pircd's frames.
   */
  model?: ModelHooks;
}

export interface ModelHooks {
  connected(send: (f: PiFrameKind) => boolean, version: number): void;
  lost(): void;
  /** True when the frame was the model's. */
  frame(f: PircdFrame): boolean;
}

export type StandIn = ReturnType<typeof standIn>;

export function standIn(agent: Agent, first: Model) {
  const SUPPORTED = new Set(agent.requests.map(requestName));
  const host = Host.succeeding(undefined, agent.instanceId || randomBytes(8).toString("hex"), { pi: agent.name, extension: `${agent.version} (${agent.name} bridge)` });
  // Not pi: none of pi's built-in commands.
  host.builtins = agent.builtins ?? [];
  const log = (s: string) => host.log(`${agent.name}: ${s}`);

  const entries: Record<string, unknown>[] = [];
  let leaf: string | null = null;
  const state = {
    sessionId: "",
    cwd: process.cwd(),
    file: "",
    started: new Date().toISOString(),
    name: undefined as string | undefined,
    model: first,
    thinking: "medium",
    working: false,
    context: undefined as number | undefined,
  };

  function append(e: Record<string, unknown>): string {
    const id = randomBytes(4).toString("hex");
    entries.push({ ...e, id, parentId: leaf, timestamp: new Date().toISOString() });
    leaf = id;
    return id;
  }

  const sessionManager = {
    getEntries: () => entries,
    getBranch: () => entries,
    getEntry: (id: string) => entries.find((e) => e.id === id),
    getLeafId: () => leaf,
    getSessionId: () => state.sessionId,
    getSessionFile: () => state.file,
    getHeader: () => ({ type: "session", id: state.sessionId, timestamp: state.started, cwd: state.cwd }),
    getCwd: () => state.cwd,
    getSessionDir: () => "",
    usesDefaultSessionDir: () => true,
    appendCustomMessageEntry: (customType: string, content: unknown, display: boolean, details?: unknown) =>
      append({ type: "custom_message", customType, content, display, details }),
  };

  // pi's dialogs: the agent's own dialog is the terminal's; these wait until
  // it has been answered there, when the bridge says the question has gone.
  function waitClosed(opts?: { signal?: AbortSignal }): Promise<undefined> {
    return new Promise((resolve) => {
      if (opts?.signal?.aborted) return resolve(undefined);
      opts?.signal?.addEventListener("abort", () => resolve(undefined), { once: true });
    });
  }
  const ui: Record<string, unknown> = {
    select: (_t: string, _o: string[], opts?: { signal?: AbortSignal }) => waitClosed(opts),
    confirm: (_t: string, _m: string, opts?: { signal?: AbortSignal }) => waitClosed(opts).then(() => false),
    input: (_t: string, _p: string, opts?: { signal?: AbortSignal }) => waitClosed(opts),
    editor: () => new Promise(() => {}),
    custom: () => new Promise(() => {}),
    notify: (m: string, level: string) => log(`notify ${level}: ${m}`),
    setStatus: () => {},
    setWidget: () => {},
    setTitle: () => {},
    setWorkingMessage: () => {},
    theme: {},
  };

  const notSupported = (what: string) => () => Promise.reject(new Error(`${what} is not available for a ${agent.name} session`));
  let pendingCompact: { onComplete?: () => void; onError?: (e: Error) => void } | undefined;
  const ctx = {
    mode: "tui",
    hasUI: true,
    get cwd() {
      return state.cwd;
    },
    get model() {
      return state.model;
    },
    modelRegistry: {
      getAvailable: () => agent.models(),
      find: (provider: string, id: string) => agent.models().find((m) => m.provider === provider && m.id === id),
    },
    sessionManager,
    ui,
    isIdle: () => !state.working,
    abort: () => agent.abort(),
    compact: (o: { customInstructions?: string; onComplete?: () => void; onError?: (e: Error) => void }) => {
      pendingCompact = o;
      live()?.onCompactStart();
      void agent.compact(o.customInstructions).then((r) => {
        const p = pendingCompact;
        pendingCompact = undefined;
        if (!r.ok) {
          live()?.onCompactEnd();
          return p?.onError?.(new Error(r.text || "compaction failed"));
        }
        const summary = `Conversation compacted by ${agent.name}.`;
        const id = append({ type: "compaction", summary, tokensBefore: state.context ?? 0, firstKeptEntryId: leaf });
        live()?.onCompact({ id, timestamp: new Date().toISOString(), summary, tokensBefore: state.context ?? 0 });
        p?.onComplete?.();
      });
    },
    newSession: notSupported("a new session"),
    fork: notSupported("forking"),
    navigateTree: notSupported("the session tree"),
    reload: notSupported("reloading"),
    switchSession: notSupported("resuming"),
    shutdown: () => {},
    getContextUsage: () => ({ tokens: state.context ?? null, contextWindow: state.model.contextWindow, percent: null }),
  };

  type Handler = (e: unknown, ctx: unknown) => unknown;
  const handlers = new Map<string, Handler[]>();
  const bus = new Map<string, ((d: unknown) => void)[]>();
  const pi = {
    on: (name: string, fn: Handler) => handlers.set(name, [...(handlers.get(name) ?? []), fn]),
    events: {
      on: (name: string, fn: (d: unknown) => void) => {
        bus.set(name, [...(bus.get(name) ?? []), fn]);
        return () => bus.set(name, (bus.get(name) ?? []).filter((f) => f !== fn));
      },
      emit: (name: string, d: unknown) => (bus.get(name) ?? []).forEach((f) => f(d)),
    },
    registerFlag: () => {},
    getFlag: () => undefined,
    registerCommand: () => {},
    registerEntryRenderer: () => {},
    getCommands: () => [],
    getAllTools: () => [],
    getSettings: () => ({}),
    getSessionName: () => state.name,
    setSessionName: (name: string) => {
      state.name = name;
      agent.rename(name);
    },
    getThinkingLevel: () => state.thinking,
    setThinkingLevel: (level: string) => {
      state.thinking = level;
      agent.setThinking(level);
      live()?.onAnnouncementChanged();
    },
    setModel: async (m: Model) => {
      state.model = m;
      await agent.setModel(m);
      live()?.onAnnouncementChanged();
      return true;
    },
    appendEntry: (customType: string, data: unknown) => append({ type: "custom", customType, data }),
    sendUserMessage: (content: string | PromptPart[], o?: { deliverAs?: string }) => void sendPrompt(content, o?.deliverAs),
  };

  const live = () => host.liveFor(pi as never);

  // --- Messages, as pi would have them ------------------------------------

  const userMessage = (content: unknown): AgentMessage => ({ role: "user", content, timestamp: Date.now() }) as AgentMessage;

  function endMessage(m: AgentMessage): void {
    const l = live();
    l?.onMessageStart(m);
    l?.onMessageEnd(m);
    append({ type: "message", message: m });
  }

  // A client's prompt, shown to clients as they sent it once the agent has
  // taken it. An agent that reports its user messages itself (Codex) says so
  // with `echo: false`.
  let echo = true;
  async function sendPrompt(content: string | PromptPart[], deliverAs?: string): Promise<void> {
    const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
    live()?.onInput();
    const r = await agent.prompt(parts, deliverAs === "steer" && state.working);
    if (!r.ok) return log(`prompt failed: ${r.text}`);
    if (echo) endMessage(userMessage(typeof content === "string" ? content : parts));
  }

  const emptyUsage = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });

  let assistant: { message: AgentMessage & Record<string, unknown>; blocks: Map<string | number, Record<string, unknown>>; tools: { id: string; name: string }[] } | undefined;

  function stepStart(model = state.model.id): void {
    const message = {
      role: "assistant",
      content: [] as Record<string, unknown>[],
      api: agent.api,
      provider: state.model.provider,
      model,
      usage: emptyUsage(),
      stopReason: "stop",
      timestamp: Date.now(),
    } as unknown as AgentMessage & Record<string, unknown>;
    assistant = { message, blocks: new Map(), tools: [] };
    live()?.onMessageStart(message);
  }

  function delta(kind: "text" | "thinking", block: string | number, text: string): void {
    if (!assistant) stepStart();
    const a = assistant!;
    let b = a.blocks.get(block);
    if (!b) {
      b = kind === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" };
      a.blocks.set(block, b);
      (a.message.content as unknown as Record<string, unknown>[]).push(b);
    }
    if (kind === "text") b.text = String(b.text) + text;
    else b.thinking = String(b.thinking) + text;
    const index = (a.message.content as unknown as Record<string, unknown>[]).indexOf(b);
    live()?.onMessageUpdate({ type: "message_update", message: a.message, assistantMessageEvent: { type: kind === "text" ? "text_delta" : "thinking_delta", contentIndex: index, delta: text, partial: a.message } } as never);
  }

  /** A block's whole text, when the agent gives it at its end: replaces what streamed. */
  function settle(kind: "text" | "thinking", block: string | number, text: string): void {
    if (!assistant) stepStart();
    const b = assistant!.blocks.get(block);
    if (!b) return delta(kind, block, text);
    if (kind === "text") b.text = text;
    else b.thinking = text;
  }

  function toolBlock(id: string, name: string): void {
    if (!assistant) stepStart();
    assistant!.tools.push({ id, name });
  }

  type StepEnd = { answer?: string; stopReason?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; toolUses?: { id: string; name: string; input: unknown }[] };
  /** Ends the step under way; with `always`, one that streamed nothing too. */
  function stepEnd(e: StepEnd = {}, always = false): void {
    if (!assistant) {
      if (!always) return;
      stepStart();
    }
    const a = assistant!;
    assistant = undefined;
    const content = a.message.content as unknown as Record<string, unknown>[];
    if (!content.some((b) => b.type === "text") && e.answer) content.push({ type: "text", text: e.answer });
    (e.toolUses ?? []).forEach((u, i) => content.push({ type: "toolCall", id: a.tools[i]?.id ?? u.id, name: a.tools[i]?.name ?? u.name, arguments: u.input ?? {} }));
    if (e.usage) {
      const { input, output, cacheRead, cacheWrite } = e.usage;
      a.message.usage = { ...emptyUsage(), input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite };
      state.context = input + cacheRead + cacheWrite + output;
    }
    a.message.stopReason = e.stopReason ?? "stop";
    live()?.onMessageEnd(a.message);
    append({ type: "message", message: a.message });
  }

  /** A tool call as its own assistant step: started, then its result. */
  function toolCall(id: string, name: string, args: unknown): void {
    stepEnd();
    stepStart();
    toolBlock(id, name);
    stepEnd({ stopReason: "toolUse", toolUses: [{ id, name, input: args }] });
    live()?.onToolStart(id);
  }

  function toolResult(id: string, name: string, text: string, isError: boolean): void {
    live()?.onToolEnd(id);
    endMessage({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: Date.now() } as AgentMessage);
  }

  function working(on: boolean): void {
    state.working = on;
    if (!on) stepEnd();
    live()?.onWorking(on);
  }

  function user(text: string): void {
    live()?.onInput();
    endMessage(userMessage(text));
  }

  function rename(name: string | undefined): void {
    if (!name || name === state.name) return;
    state.name = name;
    live()?.onAnnouncementChanged();
  }

  // Spending, kept as pi keeps it outside its messages: a usage entry.
  function spent(usd: number): void {
    if (usd > 0) append({ type: "usage", usage: { ...emptyUsage(), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: usd } } });
  }

  function context(tokens: number | undefined, window?: number): void {
    if (tokens !== undefined) state.context = tokens;
    if (window) state.model = { ...state.model, contextWindow: window };
    live()?.onAnnouncementChanged();
  }

  // --- History --------------------------------------------------------------

  const history = {
    user: (text: string) => append({ type: "message", message: userMessage(text) }),
    assistant: (text: string, toolUses: { id: string; name: string; input: unknown }[] = [], thinking?: string) => {
      const content: Record<string, unknown>[] = [];
      if (thinking) content.push({ type: "thinking", thinking });
      if (text) content.push({ type: "text", text });
      for (const u of toolUses) content.push({ type: "toolCall", id: u.id, name: u.name, arguments: u.input ?? {} });
      append({ type: "message", message: { role: "assistant", content, api: agent.api, provider: state.model.provider, model: state.model.id, usage: emptyUsage(), stopReason: toolUses.length ? "toolUse" : "stop", timestamp: Date.now() } });
    },
    toolResult: (id: string, name: string, text: string, isError: boolean) =>
      append({ type: "message", message: { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError, timestamp: Date.now() } }),
  };

  // --- Questions ------------------------------------------------------------

  const closers = new Map<string, () => void>();
  /**
   * Asks clients to pick one of the options, as pi's dialogs are asked
   * (questions.ts); undefined when the question closed first, answered in
   * the terminal or by another client.
   */
  async function select(id: string, title: string, options: string[]): Promise<string | undefined> {
    const closing = new AbortController();
    closers.set(id, () => closing.abort());
    try {
      return await (ui.select as (t: string, o: string[], opts: object) => Promise<string | undefined>)(title, options, { signal: closing.signal });
    } finally {
      closers.delete(id);
    }
  }
  /** Asks clients for a line of text, as pi's input dialog does. */
  async function input(id: string, title: string, placeholder = ""): Promise<string | undefined> {
    const closing = new AbortController();
    closers.set(id, () => closing.abort());
    try {
      return await (ui.input as (t: string, p: string, opts: object) => Promise<string | undefined>)(title, placeholder, { signal: closing.signal });
    } finally {
      closers.delete(id);
    }
  }
  /** One question of a questionnaire, as pi's questionnaires ask it. */
  type Ask = { header: string; question: string; multiSelect: boolean; options: { label: string; description: string }[] };
  /** A questionnaire's answer: one per question, as clients give it. */
  type Reply = { questionIndex: number; optionIndexes?: number[]; text?: string; notes?: string };
  /**
   * Asks clients several questions at once, with options described, picked
   * one or several, or answered in the person's own words, as pi's own
   * questionnaires are asked (questions.ts, through pi's event bus);
   * undefined when it closed first or was dismissed.
   */
  function questionnaire(id: string, questions: Ask[]): Promise<{ answers: Reply[]; globalNote?: string } | undefined> {
    return new Promise((resolve) => {
      const done = (v: { answers: Reply[]; globalNote?: string } | undefined) => {
        off();
        closers.delete(id);
        resolve(v);
      };
      const off = pi.events.on("rpiv:ask-user:answer", (d) => {
        const a = d as { toolCallId?: string; requestId?: string; cancel?: boolean; answers?: Reply[]; globalNote?: string };
        if (a.toolCallId !== id) return;
        pi.events.emit("rpiv:ask-user:answer-result", { requestId: a.requestId, ok: true });
        done(a.cancel ? undefined : { answers: a.answers ?? [], ...(a.globalNote ? { globalNote: a.globalNote } : {}) });
      });
      closers.set(id, () => {
        pi.events.emit("rpiv:ask-user:blocked", { active: false, toolCallId: id });
        done(undefined);
      });
      pi.events.emit("rpiv:ask-user:prompt", { toolCallId: id, questions });
    });
  }
  const closeQuestion = (id: string) => closers.get(id)?.();

  // --- pircd ----------------------------------------------------------------

  let link: PircdLink | undefined;
  // What launching beside this agent needs, for pircd (local version 3):
  // its place, and no pi command. Again whenever the place changes.
  let reportsTo: PircdLink | undefined;
  async function report(): Promise<void> {
    const to = reportsTo;
    if (!to) return;
    const r = await ownReport(process.env, []).catch(() => undefined);
    if (r && agent.pid) r.agentPid = agent.pid;
    if (r && to === reportsTo) to.sendFrame(reportFrame(r));
  }
  host.places.listen(() => void report());
  function linkPircd(): PircdLink {
    const config = configPath();
    const dir = accountDir(config);
    const carried = (w: PircdWelcome) => ({ kind: "carried" as const, send: (k: PiFrameKind) => l.sendFrame(k), signingKey: w.signingKey });
    let mode = RelayMode.UNSPECIFIED;
    const l: PircdLink = new PircdLink({
      paths: pircdPaths(config, pircdSettings(config)),
      uid: process.getuid?.() ?? -1,
      instanceId: host.instanceId,
      version: agent.version,
      expected: () => {
        try {
          return { accountId: readInfo(dir).accountId, signingKey: signingKeyOf(readSecrets(dir).signing) };
        } catch {
          return undefined;
        }
      },
      enabled: () => pircdSettings(config).enabled && hasAccount(dir),
      command: () => (agent.pircd && existsSync(agent.pircd) ? [process.execPath, agent.pircd] : ["/usr/bin/false"]),
      // The bridge's pircd joins the computer's builds, so that the newest
      // installed runs (pircd/builds.ts); agent.version is the PiRC release.
      ...(agent.pircd ? { build: { version: agent.version, file: agent.pircd } } : {}),
      ...(agent.model && pircdSettings(config).model ? { maxVersion: 5 } : {}),
      // The model's settings reach the pircd it starts only with the model on.
      env: cleanEnv(process.env, !!agent.model && pircdSettings(config).model),
      systemd: process.platform === "linux" && existsSync(`/run/user/${(process.getuid?.() ?? -1)}/systemd/private`),
      cwd: homedir(),
      log: (line) => host.log(line),
      say: (text) => process.stderr.write(`pirc: ${text}\n`),
      onState: (st) => {
        switch (st.kind) {
          case "connected":
            mode = RelayMode.UNSPECIFIED;
            reportsTo = st.welcome.version >= 3 ? l : undefined;
            void report();
            if (st.welcome.version >= 4 && agent.model) {
              // The session goes on the model; the stand-in's own carrying waits.
              agent.status("shared on PiRC");
              agent.model.connected((f) => l.sendFrame(f), st.welcome.version);
              return host.usePircd({ kind: "waiting" });
            }
            agent.model?.lost();
            if (st.welcome.version >= 2) {
              agent.status("shared on PiRC");
              return host.usePircd(carried(st.welcome));
            }
            agent.status("PiRC: this computer's pircd is too old");
            return;
          case "connecting":
            reportsTo = undefined;
            agent.model?.lost();
            agent.status("PiRC: connecting");
            return host.usePircd({ kind: "waiting" });
          case "direct":
            reportsTo = undefined;
            agent.model?.lost();
            // No connection of its own: the session waits for pircd.
            agent.status(st.why === "pircd is turned off" ? agent.offline(hasAccount(dir)) : `PiRC: ${st.why}`);
            return host.usePircd({ kind: "waiting" });
          case "stopped":
            reportsTo = undefined;
            agent.model?.lost();
            agent.status(`PiRC: ${st.why}`);
            return host.usePircd({ kind: "stopped", why: st.why });
        }
      },
      onFrame: (f) => {
        if (agent.model?.frame(f)) return;
        const k = f.kind;
        switch (k.case) {
          case "relay":
            host.pircdRelayState(k.value);
            if (k.value.mode === mode || l.state.kind !== "connected") return;
            mode = k.value.mode;
            if (mode === RelayMode.DIRECT) agent.status("PiRC: not shared on this relay");
            else {
              agent.status("shared on PiRC");
              host.usePircd(carried(l.state.welcome));
            }
            return;
          case "request":
            return host.carriedRequest(k.value.id, k.value.sessionId, k.value.clientKey, k.value.message);
          case "pushed":
            return host.pushed(k.value.sessionId, k.value.number);
        }
      },
    });
    host.usePircd({ kind: "waiting" });
    l.start();
    return l;
  }

  /** Announces the session; the history, if any, appended first. */
  function start(s: { sessionId: string; cwd: string; file: string; name?: string; echo?: boolean }): void {
    state.sessionId = s.sessionId;
    state.cwd = s.cwd;
    state.file = s.file;
    state.name = s.name;
    echo = s.echo ?? true;
    link = linkPircd();
    host.dialogs.install(ui as never, () => host.dialogs);
    host.widgets.install(ui as never, () => host.widgets);
    // Questionnaires (questionnaire() above) go through pi's event bus, as
    // another extension's do.
    host.dialogs.listen(pi.events);
    host.bind(pi as never, ctx as never, { type: "session_start", reason: "startup" } as never);
    announced();
    log(`session ${s.sessionId} in ${s.cwd}`);
  }

  // The session's announcement, with only the requests this agent takes.
  function announced(): void {
    const l = live();
    if (!l) return;
    const own = l.announcement.bind(l);
    l.announcement = () => {
      const a = own();
      a.requests = a.requests.filter((r) => SUPPORTED.has(r));
      return a;
    };
    l.onAnnouncementChanged();
  }

  /**
   * Another session in this process in place of this one (a clear, a
   * resume): the old one ends as pi's does for the reason, on the same link.
   */
  function replace(s: { sessionId: string; cwd: string; file: string; name?: string }, reason: "new" | "resume", fill: () => void = () => {}): void {
    host.unbind(pi as never, reason);
    entries.length = 0;
    leaf = null;
    // Its history, before it is bound, as at the start.
    fill();
    state.sessionId = s.sessionId;
    state.cwd = s.cwd;
    state.file = s.file;
    state.name = s.name;
    state.started = new Date().toISOString();
    state.working = false;
    host.bind(pi as never, ctx as never, { type: "session_start", reason } as never);
    announced();
    log(`session ${s.sessionId} in ${s.cwd} (${reason})`);
  }

  function end(): void {
    host.unbind(pi as never, "quit");
    link?.close();
  }

  return {
    host,
    state,
    log,
    live,
    start,
    replace,
    end,
    user,
    working,
    stepStart,
    delta,
    settle,
    stepEnd,
    toolBlock,
    toolCall,
    toolResult,
    rename,
    spent,
    context,
    history,
    select,
    input,
    questionnaire,
    closeQuestion,
    announce: () => live()?.onAnnouncementChanged(),
  };
}
