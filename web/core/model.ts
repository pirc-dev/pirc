// What the page shows of a session on the session model (pirc.v2alpha1,
// session.proto) beyond what today's protocol says: the agent, why it
// waits or stopped, its requests in the agent's own terms, its settings,
// queue, actions, children, commands and limits. Plain JSON, carried on the
// session's view (view.ts, SessionView.sessionModel); open values stay numbers, as
// session.proto has them, so a value a later model adds reaches the page,
// which shows it by its label. Nothing here runs only on Node.
import { rows, type Computer, type Option as OptionMsg, type Request as RequestMsg, type SessionState } from "@pirc/protocol/v2";

/** A photo sent with a user message, its bytes to fetch by ref. */
export interface PhotoRef {
  ref: string;
  mediaType: string;
  name: string;
  size: number;
}

export interface SessionModel {
  agent?: { id: string; name: string; version: string };
  // State.status: 1 idle, 2 working, 3 waiting for the person, 4
  // compacting, 5 starting, 6 unknown.
  status: number;
  // When waiting: 1 a request, 2 a dialog at the computer, 3 a limit, 4 a
  // background task; with the agent's words for it.
  waitingFor: number;
  waitingText: string;
  // When idle after a turn: 1 ended, 2 stopped, 3 failed, 4 a limit.
  stopReason: number;
  error: string;
  title: string;
  // 1 this computer, 2 the vendor's cloud.
  runsAt: number;
  modelLabel: string;
  effortLabel: string;
  // Prompt.delivery values the session takes.
  deliveries: number[];
  historyPartial: boolean;
  requests: RequestView[];
  settings: SettingView[];
  // How full its context is, and what it has cost when the agent counts it.
  usage?: { contextTokens?: number; contextWindow: number; cost?: number };
  // Messages waiting for the agent; `mine`, sent from this device (shown
  // already as its own pending messages).
  queue?: { entries: { id: string; text: string; delivery: number; editable: boolean; mine: boolean }[]; complete: boolean };
  actions: ActionView[];
  children: ChildView[];
  // The tool calls of the session's conversation as the agent describes
  // them, by the call's entry ID (the same as today's tool call's): its
  // status the result's, else the running tool's (Live).
  tools: Record<string, ToolView>;
  // A user message's photos, or a custom entry's images, that came without their bytes, by its entry
  // id: each fetched by its ref (ItemDetail part 4).
  photos?: Record<string, PhotoRef[]>;
  // The user messages no person sent (a task's notice, another agent, a
  // schedule), by entry id: shown as a quiet line.
  noPerson?: string[];
  // The agents its computer has, and whether each can be started there
  // (computer.proto, AgentInfo).
  agentsHere: { id: string; name: string; launch: boolean; why: string; headless: boolean; pastSessions: boolean }[];
  // Whether its computer can stop its agent and start it again on the same
  // session (computer.proto, Restart), or move it to another Rex session,
  // tmux session or herdr workspace (Move): it runs in one of them, says
  // what resumes it, and pircd there does it.
  relocates: boolean;
  // Launches on its computer whose session has not announced itself
  // (computer.proto, PendingLaunch); absent for none.
  pendingLaunches?: PendingLaunchView[];
  // Requests closed lately, newest last: outcome as RequestClosed's, `mine`
  // when this device answered.
  closed: { requestId: string; title: string; outcome: number; mine: boolean; reason: string; at: number }[];
  commands: { name: string; description: string; kind: number; argumentHint: string; atComputer: boolean; action: string }[];
  limits: { window: string; usedPercent: number; resetsAt: number; status: number }[];
  notices: { id: string; severity: number; title: string; text: string }[];
}

export interface OptionView {
  id: string;
  label: string;
  description: string;
  // 1 allow once, 2 for the session, 3 always (saves `rule`), 4 reject,
  // 5 reject always, 6 reject and stop; 0 the agent's own.
  kind: number;
  rule: string;
  effect: string;
  atComputer: boolean;
  takesReply: boolean;
}

export interface RequestView {
  id: string;
  revision: number;
  entryId: string;
  childId: string;
  title: string;
  text: string;
  expiresAt: number;
  blocking: boolean;
  atComputer: boolean;
  // Which kind, with its own parts; "other" for one this client does not
  // know, shown by title and text.
  kind:
    | { case: "permission"; subject: number; target: string; folder: string; options: OptionView[]; reason: string }
    | { case: "form"; questions: { id: string; header: string; text: string; kind: number; options: OptionView[]; other: boolean; secret: boolean; required: boolean }[] }
    | { case: "picker"; entries: OptionView[]; other: boolean }
    | { case: "url"; url: string }
    | { case: "planReview"; plan: string; path: string; options: OptionView[]; takesReply: boolean }
    | { case: "other" };
}

export interface SettingView {
  id: string;
  name: string;
  // 1 model, 2 effort, 3 mode, 4 speed, 0 other.
  category: number;
  // 1 this session, 2 the agent's saved default.
  scope: number;
  // 1 one of the values, 2 on or off, 3 text.
  kind: number;
  values: { id: string; label: string; description: string; group: string; forModels: string[] }[];
  current: string;
  known: boolean;
  atComputer: boolean;
}

export interface ActionView {
  id: string;
  label: string;
  available: boolean;
  unavailableReason: string;
  atComputer: boolean;
  takes: number[];
}

export interface ToolView {
  // ToolCall.kind, and ToolResult.status or LiveTool.status (session.proto).
  kind: number;
  status: number;
  summary: string;
  description: string;
  added: number;
  removed: number;
}

export interface ChildView {
  id: string;
  parentId: string;
  // 1 subagent, 2 teammate, 3 background shell, 4 background task, 5 monitor.
  kind: number;
  title: string;
  detail: string;
  // State.status, and once idle how it ended (State.stop_reason).
  status: number;
  stopReason: number;
  model: string;
  canStop: boolean;
  canMessage: boolean;
  hasEntries: boolean;
  cost?: number;
  // When it started, in ms; absent when not known.
  startedAt?: number;
  // When it ended, in ms; absent while it runs.
  endedAt?: number;
  // Its tools called so far.
  toolUses?: number;
  // What it is addressed by ("scout" for "@scout"); "" when none.
  handle?: string;
  // Why it failed, or stopped.
  error?: string;
  // The task it was given: its log's first entry (a user entry from 4).
  task?: string;
  // The entry of its log whose reply went back to the session; "" when none.
  resultEntry?: string;
  // Present while its log is asked for (expanded): the log's newest entry,
  // "" before one came. It changes as the log grows.
  leaf?: string;
}

const option = (o: OptionMsg): OptionView => ({ id: o.id, label: o.label, description: o.description, kind: o.kind, rule: o.rule, effect: o.effect, atComputer: o.atComputer, takesReply: o.takesReply });

function request(r: RequestMsg): RequestView {
  const k = r.kind;
  const kind: RequestView["kind"] =
    k.case === "permission" ? { case: "permission", subject: k.value.subject, target: k.value.target, folder: k.value.folder, options: k.value.options.map(option), reason: k.value.reason }
    : k.case === "form" ? { case: "form", questions: k.value.questions.map((q) => ({ id: q.id, header: q.header, text: q.text, kind: q.kind, options: q.options.map(option), other: q.other, secret: q.secret, required: q.required })) }
    : k.case === "picker" ? { case: "picker", entries: k.value.entries.map(option), other: k.value.other }
    : k.case === "url" ? { case: "url", url: k.value.url }
    : k.case === "planReview" ? { case: "planReview", plan: k.value.plan, path: k.value.path, options: k.value.options.map(option), takesReply: k.value.takesReply }
    : { case: "other" };
  return { id: r.id, revision: r.revision, entryId: r.entryId, childId: r.childId, title: r.title, text: r.text, expiresAt: Number(r.expiresAt), blocking: r.blocking, atComputer: r.atComputer, kind };
}

// The photos of user messages, and of what the agent sent the person (a
// custom entry's images), that came without their bytes but with a ref,
// by entry id; undefined when there are none.
function photos(s: SessionState): Record<string, PhotoRef[]> | undefined {
  const out: Record<string, PhotoRef[]> = {};
  for (const { entry: e } of rows(s).rows) {
    const all = e.kind.case === "user" ? e.kind.value.attachments : e.kind.case === "custom" ? e.kind.value.images : undefined;
    if (!all) continue;
    const ph = all.filter((a) => a.mediaType.startsWith("image/") && !a.inline.length && a.ref).map((a) => ({ ref: a.ref, mediaType: a.mediaType, name: a.name, size: Number(a.size) }));
    if (ph.length) out[e.id] = ph;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * A launch waiting at startup: its pane's screen, untrusted text shown as
 * it is in a monospace block. state: 1 waiting, 2 ended, 3 given up.
 */
export interface PendingLaunchView {
  launchId: string;
  agent: string;
  folder: string;
  name: string;
  state: number;
  screen: string;
  openedAt: number;
  screenAt: number;
  why: string;
}

/** The page's view of a session's model state; `client` is this device as pircd names it (HostWelcome.client). */
/** A computer's launches waiting for their session, as shown. */
export function pendingLaunches(pending: Computer["pending"]): PendingLaunchView[] {
  return pending.map((p) => ({ launchId: p.launchId, agent: p.agent, folder: p.folder, name: p.name, state: p.state, screen: p.screen, openedAt: Number(p.openedAt), screenAt: Number(p.screenAt), why: p.why }));
}

export function sessionModel(s: SessionState, client = "", closed: { requestId: string; title: string; outcome: number; answeredBy: string; reason: string; at: number }[] = [], computer?: Computer): SessionModel {
  const info = s.info;
  const st = info?.state;
  return {
    agent: info?.agent ? { id: info.agent.id, name: info.agent.name, version: info.agent.version } : undefined,
    status: st?.status ?? 0,
    waitingFor: st?.waitingFor ?? 0,
    waitingText: st?.waitingText ?? "",
    stopReason: st?.stopReason ?? 0,
    error: st?.error ?? "",
    title: info?.title ?? "",
    runsAt: info?.runsAt ?? 0,
    modelLabel: info?.modelLabel ?? "",
    effortLabel: info?.effortLabel ?? "",
    deliveries: [...(info?.deliveries ?? [])],
    historyPartial: info?.historyPartial ?? false,
    requests: s.requests.map(request),
    settings: (s.settings?.settings ?? []).map((x) => ({
      id: x.id,
      name: x.name,
      category: x.category,
      scope: x.scope,
      kind: x.kind,
      values: x.values.map((v) => ({ id: v.id, label: v.label, description: v.description, group: v.group, forModels: [...v.forModels] })),
      current: x.current,
      known: x.known,
      atComputer: x.atComputer,
    })),
    ...(s.usage && s.usage.contextWindow > 0n ? { usage: { contextWindow: Number(s.usage.contextWindow), ...(s.usage.contextTokens > 0n ? { contextTokens: Number(s.usage.contextTokens) } : {}), ...(s.usage.cost !== undefined ? { cost: s.usage.cost } : {}) } } : {}),
    queue: s.queue ? { entries: s.queue.entries.map((e) => ({ id: e.id, text: e.text, delivery: e.delivery, editable: e.editable, mine: !!client && e.client === client })), complete: s.queue.complete } : undefined,
    actions: (s.actions?.actions ?? []).map((a) => ({ id: a.id, label: a.label, available: a.available, unavailableReason: a.unavailableReason, atComputer: a.atComputer, takes: [...a.takes] })),
    closed: closed.map((c) => ({ requestId: c.requestId, title: c.title, outcome: c.outcome, mine: !!client && c.answeredBy === client, reason: c.reason, at: c.at })),
    agentsHere: (computer?.agents ?? []).map((a) => ({ id: a.agent?.id ?? "", name: a.agent?.name ?? "", launch: a.launch, why: a.why, headless: a.headless, pastSessions: a.pastSessions })),
    relocates: !!computer?.moves && !!info?.pastId && ["rex", "tmux", "herdr", "zellij", "cmux"].includes(info?.place?.kind ?? ""),
    ...(computer?.pending.length ? { pendingLaunches: pendingLaunches(computer.pending) } : {}),
    photos: photos(s),
    noPerson: rows(s).rows.flatMap(({ entry: e }) => (e.kind.case === "user" && e.kind.value.from === 3 ? [e.id] : [])),
    tools: Object.fromEntries(
      rows(s).rows.flatMap(({ entry: e, result }) => {
        if (e.kind.case !== "call") return [];
        const r = result?.kind.case === "result" ? result.kind.value : undefined;
        const changes = r?.changes ?? [];
        const status = r?.status ?? s.live?.tools[e.id]?.status ?? 0;
        return [[e.id, { kind: e.kind.value.kind, status, summary: e.kind.value.summary, description: e.kind.value.description, added: changes.reduce((n, c) => n + c.added, 0), removed: changes.reduce((n, c) => n + c.removed, 0) }]];
      }),
    ),
    children: s.children.map((c) => ({
      id: c.id,
      parentId: c.parentId,
      kind: c.kind,
      title: c.title,
      detail: c.detail,
      status: c.state?.status ?? 0,
      stopReason: c.state?.stopReason ?? 0,
      model: c.model,
      canStop: c.canStop,
      canMessage: c.canMessage,
      hasEntries: c.hasEntries,
      cost: c.cost,
      ...(c.startedAt > 0n ? { startedAt: Number(c.startedAt) } : {}),
      ...(c.endedAt > 0n ? { endedAt: Number(c.endedAt) } : {}),
      ...(c.toolUses !== undefined ? { toolUses: c.toolUses } : {}),
      handle: c.handle,
      error: c.state?.error ?? "",
      task: c.task,
      resultEntry: c.resultEntry,
      ...(c.id in s.childLeaves ? { leaf: s.childLeaves[c.id]! } : {}),
    })),
    commands: (s.commands?.commands ?? []).map((c) => ({ name: c.name, description: c.description, kind: c.kind, argumentHint: c.argumentHint, atComputer: c.atComputer, action: c.action })),
    limits: (s.usage?.limits ?? []).map((l) => ({ window: l.window, usedPercent: l.usedPercent, resetsAt: Number(l.resetsAt), status: l.status })),
    // Those from a host that says when they were shown are in the chat at
    // that moment (logderive.ts, noticeItem); these are the rest.
    notices: (s.panels?.notices ?? []).filter((n) => !n.at).map((n) => ({ id: n.id, severity: n.severity, title: n.title, text: n.text })),
  };
}
