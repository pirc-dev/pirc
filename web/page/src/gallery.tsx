// The page's screens with made-up content, for looking at the design
// without a relay, a pi or a sign-in: every state at once, which the demo
// cannot easily produce (docs/testing.md). Served by `vite` in development
// only, at /gallery.html?screen=…; never part of the built page. Requests
// the screens make are answered here, from the same made-up content.
// screen=settings opens Settings.
import { Starting } from "./Starting.tsx";
import { launchOf, startsStore } from "./starts.ts";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

import type { Answer, Body, CommandName } from "../../core/api.ts";
import type { ModelChoice } from "../../core/results.ts";
import type { AttachmentView, ChatItem, ChatView, DeviceView, ExtensionUiView, ImageView, PendingHostView, QuestionView, SessionView } from "../../core/view.ts";
import type { OptionView, RequestView, SessionModel } from "../../core/model.ts";
import { setHosted } from "./mode.ts";
import { Banner, Layout, Splash, useWide } from "./App.tsx";
import { Chat, type Pending } from "./Chat.tsx";
import { SubagentChat } from "./Subagent.tsx";
import { SideChildren } from "./tasks.ts";
import "./index.css";
import { api, live } from "./live.ts";
import { applyLook } from "./look.ts";
import type { Launcher } from "./beside.ts";
import { type RowUpload, type Scope, scopePath, Sessions } from "./Sessions.tsx";
import { Settings } from "./Settings.tsx";
import { Pair, SignIn } from "./SignIn.tsx";
import { withNews } from "./seen.ts";
import { markKey } from "../../core/conversation.ts";
import { waitingList } from "./title.ts";
import { fitViewport } from "./viewport.ts";

const now = Date.now();
const min = 60_000;
let n = 0;
// Windows numbered as a terminal would, each its own across a host's group.
const numbers = new Map<string, number>();
const session = (host: string, group: string | undefined, window: string, o: Partial<SessionView> & { said?: string; you?: boolean; ago?: number } = {}): SessionView => {
  const key = `${host}/${group}/${window}`;
  if (!numbers.has(key)) numbers.set(key, numbers.size);
  return {
    id: `s${n}`,
    sessionId: `pi-${n++}`,
    hostLabel: host,
    hostname: host,
    name: "",
    cwd: `~/src/${window}`,
    model: { provider: "anthropic", id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
    thinking: "medium",
    working: false,
    compacting: false,
    piVersion: "0.70.0",
    extensionVersion: "0.1.0",
    place: { kind: "tmux", ...(group ? { group } : {}), window, windowNumber: numbers.get(key) },
    // In tmux, a pi can open another beside it.
    ...(group ? { launcher: "tmux" } : {}),
    ...(o.said ? { last: { who: o.you ? "user" : "assistant", text: o.said, at: now - (o.ago ?? 5) * min } } : {}),
    // Spread over cheap and dear, and context from nearly empty to full.
    usage: { cost: ((n * 137) % 900) / 100, contextTokens: ((n * 23) % 97) * 10_000, contextWindow: 1_000_000 },
    requests: ["prompt", "abort", "rename", "stop", "set_muted", "set_pinned", "set_hidden"],
    ...o,
  };
};

// pi's commands as its list gives them: its own, a skill, built-ins run
// as actions or settings, and some only in the terminal.
// pi's /session, as the extension words it (pi/session-info.ts).
const SESSION_INFO = `Name: Reconnect after sleep
File: /home/dev/.pi/agent/sessions/--home-dev-src-relay--/2026-12-26T10-04-11_3f2a9c1e.jsonl
ID: 3f2a9c1e-77b0-4d2e-9a51-0c8e5d1b2f64

Messages
Total: 148
User: 12
Assistant: 68
Tools: 67 calls, 67 results

Tokens
Input: 4,812,306
  Cached: 4,501,220 (93.5%)
  Uncached: 311,086 (40,112 written to cache)
Output: 61,904
Total: 4,874,210

Context
84,120 of 200,000 (42.1%)

Cost
Total: $3.412`;

const COMMANDS = [
  { name: "review", description: "Review the changes since the last commit", hint: "<focus>" },
  { name: "skill:release-notes", description: "Write release notes from the log" },
  { name: "reload", description: "Reload extensions, skills and prompts", action: "pi/reload" },
  { name: "compact", description: "Compact the conversation", hint: "<instructions>", action: "compact", takes: 2 },
  { name: "name", description: "Name the session", hint: "<name>", action: "rename", takes: 2 },
  { name: "new", description: "Start a new session", action: "clear" },
  { name: "fork", description: "Fork from one of your messages", action: "fork", takes: 1 },
  { name: "tree", description: "Go back to an earlier point", action: "navigate", takes: 1 },
  { name: "resume", description: "Resume a saved session", action: "resume", takes: 3 },
  { name: "model", description: "Choose the model", setting: "model" },
  { name: "session", description: "Show session info and stats", action: "pi/session" },
  { name: "export", description: "Export the session", hint: "<path>", action: "pi/export", takes: 2 },
  { name: "copy", description: "Copy the last reply", action: "copy" },
  { name: "login", description: "Sign in to a provider", atComputer: true },
  { name: "settings", description: "pi's settings", atComputer: true },
  { name: "hotkeys", description: "Show the keys", atComputer: true },
];

// A session on the session model, run by another agent than pi.
const runs = (id: string, name: string, o: Partial<SessionModel> = {}): SessionModel => ({
  agent: { id, name, version: "" },
  status: 1, waitingFor: 0, waitingText: "", stopReason: 1, error: "", title: "", runsAt: 1, modelLabel: "", effortLabel: "",
  deliveries: [], historyPartial: false, requests: [], settings: [], actions: [], children: [], closed: [], agentsHere: [], relocates: false, tools: {}, commands: [], limits: [], notices: [],
  ...o,
});

// Claude Code's settings as its adapter gives them: the model and effort
// for this session; its permission mode, changed only at the computer.
const CLAUDE_SETTINGS: SessionModel["settings"] = [
  { id: "model", name: "Model", category: 1, scope: 1, kind: 1, current: "opus", known: true, atComputer: false, values: [{ id: "opus", label: "Opus 5.5", description: "Most capable", group: "", forModels: [] }, { id: "sonnet", label: "Sonnet 5.5", description: "Fast, for everyday tasks", group: "", forModels: [] }, { id: "haiku", label: "Haiku 5.5", description: "Fastest", group: "", forModels: [] }] },
  { id: "effort", name: "Effort", category: 2, scope: 1, kind: 1, current: "high", known: true, atComputer: false, values: ["low", "medium", "high", "max"].map((x) => ({ id: x, label: x, description: "", group: "", forModels: [] })) },
  { id: "mode", name: "Mode", category: 3, scope: 1, kind: 1, current: "default", known: true, atComputer: true, values: [{ id: "default", label: "Ask before edits", description: "", group: "", forModels: [] }, { id: "acceptEdits", label: "Accept edits", description: "", group: "", forModels: [] }, { id: "plan", label: "Plan", description: "", group: "", forModels: [] }] },
];

// pi's settings, with ?pi=settings: its models by provider, the same one
// through three of them, and the thinking level.
const piModel = (provider: string, id: string, label: string) => ({ id: `${provider}/${id}`, label, description: "", group: provider, forModels: [] });
const PI_SETTINGS: SessionModel["settings"] = [
  { id: "model", name: "Model", category: 1, scope: 1, kind: 1, current: "deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1214", known: true, atComputer: false, values: [
    piModel("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1214", "DeepSeek 4.1 Flash 1214"),
    piModel("fireworks", "accounts/fireworks/models/deepseek-v4p1-flash-1214", "DeepSeek 4.1 Flash 1214"),
    piModel("fireworks", "accounts/fireworks/models/kimi-k3", "Kimi K3"),
    piModel("fireworks", "accounts/fireworks/routers/kimi-k3-fast", "Kimi K3 Fast"),
    piModel("openrouter", "deepseek/deepseek-v4.1-flash-1214", "DeepSeek 4.1 Flash 1214"),
    piModel("zai", "glm-5.3", "GLM 5.3"),
    piModel("zai", "glm-5.3-flash", "GLM 5.3 Flash"),
  ] },
  { id: "thinking", name: "Thinking", category: 2, scope: 1, kind: 1, current: "medium", known: true, atComputer: false, values: ["off", "minimal", "low", "medium", "high", "xhigh"].map((x) => ({ id: x, label: x, description: "", group: "", forModels: [] })) },
];

// The agents a v2 computer has: one cannot start there.
const AGENTS_HERE: SessionModel["agentsHere"] = [{ id: "pi", name: "pi", launch: true, why: "", headless: false, pastSessions: true }, { id: "claude-code", name: "Claude Code", launch: true, why: "", headless: false, pastSessions: true }, { id: "codex", name: "Codex", launch: false, why: "codex is not on the PATH", headless: false, pastSessions: false }];

// What Claude Code started beside the turn.
const child = (id: string, kind: number, title: string, o: Partial<SessionModel["children"][number]> = {}) => ({ id, parentId: "", kind, title, detail: "", status: 2, stopReason: 0, model: "", canStop: true, canMessage: false, hasEntries: false, ...o });
const CLAUDE_CHILDREN: SessionModel["children"] = [
  child("c1", 1, "Find the half-open paths", { detail: "Explore", model: "haiku", canMessage: true }),
  child("c2", 3, "npm test -- --watch", { detail: "npm test -- --watch" }),
  child("c3", 1, "Check the old close codes", { detail: "Explore", status: 1, stopReason: 1 }),
];

// Its actions as Claude Code's adapter lists them, while a turn runs.
const action = (id: string, label: string, o: Partial<SessionModel["actions"][number]> = {}) => ({ id, label, available: true, unavailableReason: "", atComputer: false, takes: [], ...o });
const CLAUDE_ACTIONS: SessionModel["actions"] = [
  action("stop", "Stop"),
  action("compact", "Compact", { available: false, unavailableReason: "stop the turn first", takes: [2] }),
  action("rename", "Rename", { takes: [2] }),
  action("mute", "Mute notifications"),
  action("rewind", "Rewind", { atComputer: true, takes: [1] }),
  action("resume", "Resume", { available: false, unavailableReason: "stop the turn first", takes: [3] }),
  action("clear", "New session", { available: false, unavailableReason: "stop the turn first" }),
  action("quit", "Quit", { available: false, unavailableReason: "stop the turn first" }),
];

// Named by pi's /name, or else by the first message; two windows hold
// two agents each.
const sessions: SessionView[] = [
  session("studio", "work", "api", { name: "Migrations for orgs", said: "All 42 tests pass. I left the migration unapplied.", ago: 12 }),
  session("studio", "work", "api", { first: "Why is the users endpoint slow on cold start?", said: "The pool warms on first request; I moved it to boot.", ago: 40, sessionModel: runs("claude-code", "Claude Code", { usage: { contextWindow: 200_000 } }) }),
  // Pinned first in the list, on every device.
  session("studio", "work", "web", { name: "Bundle diet", said: "The bundle is down to 182 kB. Open a PR?", ago: 3, pinned: 2 }),
  // Its extension takes files as well as images.
  session("studio", "work", "relay", { name: "Reconnect after sleep", working: true, said: "Go with B and add a test for it", you: true, ago: 1, requests: ["prompt", "attachment_chunk", "abort"], sessionModel: runs("pi", "pi", { status: 2, agentsHere: AGENTS_HERE, noPerson: ["e7"], children: [
    { id: "m1", parentId: "", kind: 5, title: "live updates for artifact https://claude.ai/artifact/3f2a9c…", detail: "live updates for artifact https://claude.ai/artifact/3f2a9c1e-77b0-4d2e-9a51-0c8e5d1b2f64", status: 2, stopReason: 0, model: "", canStop: true, canMessage: false, hasEntries: false, startedAt: Date.now() - 2 * 3_600_000 - 600_000 },
    { id: "b1", parentId: "", kind: 3, title: "S=/private/tmp/agent-scratch/run-checks…", detail: 'S=/private/tmp/agent-scratch/run-checks; tail -f "$S/sim.log" | grep --line-buffered TestFlight', status: 2, stopReason: 0, model: "", canStop: true, canMessage: false, hasEntries: false, startedAt: Date.now() - 4 * 86_400_000 - 3_600_000 },
    { id: "a1", parentId: "", kind: 1, title: "Explore how the relay closes idle sockets", handle: "scout", detail: "", status: 2, stopReason: 0, model: "haiku", canStop: true, canMessage: true, hasEntries: true, cost: 0.04, startedAt: Date.now() - 2 * 60_000 },
    { id: "r1", parentId: "", kind: 1, title: "Review last week's auth change", detail: "", status: 1, stopReason: 1, model: "sonnet", canStop: false, canMessage: false, hasEntries: true, cost: 0.11 },
    { id: "t1", parentId: "", kind: 1, title: "Run the app tests", detail: "", status: 1, stopReason: 3, model: "sonnet", canStop: false, canMessage: false, hasEntries: true, cost: 0.02, error: "rate limited (429)" },
    { id: "f0", parentId: "", kind: 1, title: "Check the release notes", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f1", parentId: "", kind: 1, title: "Find where retries are counted", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f2", parentId: "", kind: 1, title: "Read the push token code", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f3", parentId: "", kind: 1, title: "List the flaky tests", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f4", parentId: "", kind: 1, title: "Compare the two backoff curves", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f5", parentId: "", kind: 1, title: "Look for unused exports", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f6", parentId: "", kind: 1, title: "Summarise the open TODOs", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "f7", parentId: "", kind: 1, title: "Trace the sign-in redirect", detail: "", status: 1, stopReason: 1, model: "haiku", canStop: false, canMessage: false, hasEntries: true, cost: 0.01 },
    { id: "b2", parentId: "", kind: 3, title: "Run the app tests", detail: "bash sh/app.sh", status: 1, stopReason: 3, model: "", canStop: false, canMessage: false, hasEntries: false },
  ], notices: [{ id: "n1", severity: 2, title: "Context nearly full", text: "It compacts at 90%; 84% used." }] }) }),
  session("studio", "work", "relay", { first: "Review the relay's half-open handling", launcher: "tmux", working: true, said: "Reading the passkey code next.", ago: 2, sessionModel: runs("claude-code", "Claude Code", { status: 2, usage: { contextTokens: 300_000, contextWindow: 1_000_000 }, settings: CLAUDE_SETTINGS, actions: CLAUDE_ACTIONS, children: CLAUDE_CHILDREN, queue: { complete: true, entries: [{ id: "q1", text: "Also check the reconnect backoff", delivery: 1, editable: true, mine: false }] }, closed: [{ requestId: "r0", title: "Bash", outcome: 2, mine: false, reason: "", at: now }], agentsHere: AGENTS_HERE, limits: [{ window: "five_hour", usedPercent: 64, resetsAt: now + 2 * 3600_000, status: 1 }, { window: "seven_day", usedPercent: 91, resetsAt: now + 3 * 86400_000, status: 2 }] }) }),
  session("studio", "work", "docs", { first: "Tidy the README's install section", said: "thanks, that's all for today", you: true, ago: 180 }),
  // Hidden, folded at the end of its host's.
  session("studio", "work", "billing", { name: "Invoice template", said: "Updated the invoice template and its snapshot.", ago: 60 * 24 * 2, hidden: true }),
  // Its last turn failed.
  session("studio", "infra", "backups", { name: "Restic check", said: "Checking the repository.", ago: 25, sessionModel: runs("codex", "Codex", { stopReason: 3, error: "Repository is locked by another process" }) }),
  session("studio", "infra", "deploy", { first: "Roll the relay to the new image", said: "Rolling the relay.", ago: 6, sessionModel: runs("claude-code", "Claude Code", { status: 3, waitingFor: 3, waitingText: "five-hour limit, resets at 14:00" }) }),
  session("studio", "infra", "terraform", { first: "Plan the DNS changes for the new relay", compacting: true, usage: { cost: 4.12, contextWindow: 1_000_000 }, said: "Planning 3 changes to dns.tf", ago: 1 }),
  session("studio", "infra", "grafana", { name: "Relay latency panel", said: "Added the relay latency panel.", ago: 300, sessionModel: runs("agy", "Antigravity", { modelLabel: "Gemini Helium (Low)" }) }),
  session("studio", "notes", "journal", { first: "Add Sunday's entry", said: "Added Sunday's entry.", ago: 60 * 24 }),
  session("laptop", "main", "pirc", { name: "Deploy pipeline", said: "Pushed to master; the deploy is green.", ago: 60, pinned: 1 }),
  session("laptop", "main", "blog", { first: "Draft a post about sleepy sockets", working: true, said: "Writing the post about sleepy sockets.", ago: 0, doing: { kind: 2, summary: "posts/sleepy-sockets.md" } }),
  // Its notifications muted.
  session("laptop", "main", "photos", { name: "Photo import", said: "keep the originals", you: true, ago: 300, notificationsMuted: true, requests: ["prompt", "abort", "rename", "stop", "set_muted"] }),
  session("laptop", "main", "scripts", { first: "Add a dry-run flag to sync.sh", said: "Added --dry-run to sync.sh.", ago: 60 * 24 * 10, hidden: true }),
  session("build-box", "ci", "runners", { name: "arm64 runners", working: true, said: "Rebuilding the arm64 image.", ago: 4, doing: { kind: 6, summary: "docker buildx build --platform linux/arm64 ." } }),
  session("build-box", "ci", "cache", { first: "Why did the cache hit rate drop?", said: "The cache hit rate is back to 94%.", ago: 90 }),
  session("build-box", "bench", "rel-bench", { name: "Reconnect bench", said: "p95 reconnect is 0.8 s on arm64.", ago: 60 * 24 * 3 }),
  session("build-box", undefined, "~/sandbox", { cwd: "~/sandbox", usage: undefined }),
];
// Finished since last opened: their latest message is newer than what this
// browser read, which is nothing, so mark the rest read.
const fresh = new Set(["Migrations for orgs", "Bundle diet", "Restic check", "Deploy pipeline"]);
try {
  const seen: Record<string, number> = {};
  for (const s of sessions) if (s.last) seen[markKey(s)] = fresh.has(s.name) ? s.last.at - 1 : s.last.at;
  localStorage.setItem("pirc.seen", JSON.stringify(seen));
  // &activity=need or place: the list with Activity on, so grouped.
  const activity = new URLSearchParams(location.search).get("activity");
  localStorage.setItem("pirc.sessions.activity", JSON.stringify({ on: !!activity, by: activity === "place" ? "place" : "need", quiet: false }));
  localStorage.setItem("pirc.sessions.folded", JSON.stringify(["g:laptop/main", "g:studio/notes", "g:build-box/bench"]));
} catch {
  // Shown without.
}

// A picture the gallery has (Thumbs takes a url in place of a key), to
// open full screen.
const picture = { mimeType: "image/png", url: "/icon-192.png" } as ImageView;

let i = 0;
const at = () => now - 30 * min + i++ * 20_000;
const user = (text: string, images: ImageView[] = [], attachments: AttachmentView[] = []): ChatItem =>
  ({ kind: "user", id: `i${i}`, turnId: "", at: at(), text, images, ...(attachments.length ? { attachments } : {}) });
const reply = (text: string, o: Partial<Extract<ChatItem, { kind: "assistant" }>> = {}): ChatItem =>
  ({ kind: "assistant", id: `i${i}`, turnId: "", at: at(), blocks: [{ kind: "text", text }], streaming: false, stop: "stop", ...o });
type Facts = { durationMs?: number; exitCode?: number; diff?: string };
const tool = (name: string, args: Record<string, unknown>, result?: string, isError = false, progress?: string, facts: Facts = {}): ChatItem =>
  ({ kind: "tool", id: `i${i}`, turnId: "", at: at(), name, args: JSON.stringify(args), ...(progress ? { progress } : {}), ...(result !== undefined ? { result: { text: result, isError, ...facts } } : {}) });

const patch = `--- src/relay/socket.ts
+++ src/relay/socket.ts
@@ -84,7 +84,11 @@ export function onClose(socket: Socket) {
   socket.on("close", (code) => {
-    if (code === 4409) return; // gives up
-    scheduleReconnect(backoff.next());
+    if (code === 4409) {
+      // Replaced by a newer connection: reconnect at once.
+      return scheduleReconnect(0);
+    }
+    scheduleReconnect(backoff.next());
   });
 }`;

const answer = `### What happens

The laptop's socket stays half-open while it sleeps. The relay holds it for 90 seconds, so your phone's new connection is refused with \`4409\`, and the client stops trying:

\`\`\`ts src/relay/socket.ts
socket.on("close", (code) => {
  if (code === 4409) return; // gives up
  log.warn("relay closed the socket", { code, reason: socket.closeReason, after: Date.now() - openedAt, attempt: backoff.attempt });
  scheduleReconnect(backoff.next());
});
\`\`\`

| Option | Change | Reconnect | Risk | Effort |
|---|---|--:|---|--:|
| A | Ping every 15 s | ≤ 15 s | More traffic | 1 h |
| B | Replace the old connection on a duplicate | < 1 s | The old tab loses its stream | 3 h |
| C | Resume token | < 1 s | Protocol change | 2 d |

1. **A** is the smallest change but leaves a 15 second gap.
2. **B** fixes the reconnect at once; the old tab is closed with a reason.
3. **C** is the cleanest, but every client needs an update.

> RFC 6455 §7.4 lists the close codes.

I would start with **B**; see [the RFC](https://www.rfc-editor.org/rfc/rfc6455#section-7.4) and [the trace](file:///home/me/src/relay/reconnect%20trace.har).`;

const finished: ChatItem[] = [
  // Saved by pi (an entry ID): tapping it offers going back or a fork.
  { ...user("Why does my phone stop getting updates after the laptop sleeps?", [picture]), entryId: "e1" } as ChatItem,
  { kind: "assistant", id: `i${i}`, turnId: "", at: at(), blocks: [{ kind: "thinking", text: "The close code 4409 means a duplicate connection. The client treats it as final. Check the relay's half-open handling." }], streaming: false, stop: "tool_use" },
  tool("grep", { pattern: "4409", path: "src/relay" }, "src/relay/socket.ts:88:  if (code === 4409) return;\nsrc/relay/socket.test.ts:41:  it(\"stops after 4409, the duplicate connection close code, without scheduling a reconnect\", async () => {", false, undefined, { durationMs: 38 }),
  // As pi sends them: an empty message of its own before each call.
  reply("", { stop: "tool_use", blocks: [] }),
  tool("read", { path: "src/relay/socket.ts" }, "…120 lines…", false, undefined, { durationMs: 12 }),
  reply(answer),
];

// Subagents' own logs: what pi asked each, then its work.
const childLogs: Record<string, ChatItem[]> = {
  a1: [
    user("Find where the relay closes idle sockets and which close code it sends. Report each place as file:line."),
    tool("grep", { pattern: "close(", path: "relay" }, "14 matches", false, undefined, { durationMs: 30 }),
    tool("read", { path: "relay/socket.ts" }, "…180 lines…", false, undefined, { durationMs: 9 }),
    reply("It closes them after 60 s without a ping, at `relay/socket.ts:131`, with code 1001. The close on replace, at line 88, sends 4000. Now checking whether anything else closes them.", { stop: "tool_use" }),
    user("Also check the heartbeat timer in app/resume.ts"),
    tool("read", { path: "relay/close-codes.ts" }, "", false, undefined, { durationMs: 0 }),
  ],
  r1: [
    user("Review last week's auth change for bugs. List each with file:line."),
    tool("bash", { command: "git log --since='1 week' -- src/auth" }, "4 commits", false, undefined, { durationMs: 80 }),
    tool("read", { path: "src/auth.ts" }, "…", false, undefined, { durationMs: 8 }),
    reply("**3 issues.**\n\n- Token not rotated on refresh (`auth.ts:88`)\n- No rate limit on `/login`\n- A stale comment in `session.ts`"),
  ],
  t1: [
    user("Run the app tests and report any that fail, with the first lines of each failure."),
    tool("bash", { command: "bash sh/app.sh" }, "412 of 700 run", false, undefined, { durationMs: 61_000 }),
    reply("412 of 700 tests have run, none failed so far.", { stop: "error" }),
  ],
};

const working: ChatItem[] = [
  ...finished,
  { kind: "compaction", id: `i${i}`, turnId: "", at: at(), summary: "The user asked why updates stop after sleep; the relay refuses duplicates with 4409 and the client gives up. Three options were compared; B chosen.", tokensBefore: 182_000 },
  { kind: "branchSummary", id: `i${i}`, turnId: "", at: at(), summary: "The user explored a different conversation branch before returning here.\nSummary of that exploration:\n\nOption A was tried: a second region. It still left a 15 second gap." },
  // A background agent's result, as pi-subagents puts it in the chat.
  { kind: "extension", id: `i${i}`, turnId: "", at: at(), type: "subagent-notify", images: [], text: "Background task completed: **scout**\n\nFound 3 callers of `reconnect()`:\n\n- `src/relay/socket.ts:88`, after a close\n- `src/relay/socket.ts:131`, on a heartbeat timeout\n- `src/app/resume.ts:22`, when the page is shown again\n\nNone of them checks for 4409 before scheduling.\n\nSession: ~/.pi/agent/sessions/scout-7f3a.jsonl\n\nParent action: Read the saved results above and resume the already-authorized parent task, or report completion." },
  // The user's own code: a block and inline code; other marks as typed.
  user("Still failing after `pnpm test`, *only* on CI:\n\n```ts src/relay/socket.test.ts\nError: expected reconnect after 4409, got none\n    at Object.<anonymous> (src/relay/socket.test.ts:41:5)\n```\n\nAny idea?"),
  // A message no person sent (a finished task's notice): a quiet line.
  { ...user("Task done: the full test suite passed (412 tests)"), entryId: "e7" } as ChatItem,
  // The turn under way, which the composer times from its first message.
  ...([
    user("Go with B and add a test for it", [picture], [{ name: "relay-close-codes.md", mimeType: "text/markdown", size: 4_812 }, { name: "socket-trace.har", mimeType: "application/json", size: 1_480_000 }]),
    tool("edit", { path: "src/relay/socket.ts" }, "Successfully replaced 1 block(s) in src/relay/socket.ts.", false, undefined, { durationMs: 21, diff: patch }),
    tool("SymbolSearch", { query: "reconnect" }, "3 references", false, undefined, { durationMs: 210 }),
    tool("bash", { command: "psql -h db.internal -U app -d production -c 'select count(*) from users where email is null and created_at > now() - interval 30 days'" }, "psql: error: connection to server at db.internal (10.0.0.5), port 5432 failed: Connection refused. Is the server running on that host and accepting TCP/IP connections?\npsql: error: connection refused\n\nCommand exited with code 2", true, undefined, { durationMs: 1_840, exitCode: 2 }),
    { kind: "notification", id: `i${i}`, turnId: "", at: at(), level: "warning", text: "Auto mode blocked bash: psql -c 'drop table sessions'" },
    { kind: "notification", id: `i${i}`, turnId: "", at: at(), level: "info", text: "Context is 80% full; it compacts at 90%." },
    { kind: "notification", id: `i${i}`, turnId: "", at: at(), level: "error", text: "The classifier failed: overloaded (529)" },
    { kind: "extension", id: `i${i}`, turnId: "", at: at(), childIds: ["a1", "t1"], type: "subagent-notification", text: "✓ Explore how the relay closes idle sockets finished\n✗ Run the app tests failed\n\n**Explore how the relay closes idle sockets**\n\nIt closes them after 60 s without a ping (`relay/socket.ts:131`).\n\n**Run the app tests**\n\nrate limited (429)", images: [] },
    { kind: "extension", id: `i${i}`, turnId: "", at: at(), type: "subagent-notify", text: "**reviewer** finished: 3 issues.\n\n- Token not rotated on refresh (`auth.ts:88`)\n- No rate limit on `/login`\n- A stale comment in `session.ts`", images: [] },
    // A message to another session, as Claude Code sends one: a line of its own.
    tool("SendMessage", { to: "relay-review", summary: "Close codes settled: 4000 replaces, 4409 refuses", message: "The relay now closes a replaced tab with **4000** and refuses a duplicate with **4409**. Check the client handles both before you merge." }, "Message sent to relay-review", false, undefined, { durationMs: 40 }),
    // What the agent sent the person (Claude Code's SendUserFile).
    { kind: "extension", id: `i${i}`, turnId: "", at: at(), type: "Sent to you", text: "The reconnect timeline, before and after the fix\n\nreconnect-trace.har", images: [picture] },
    reply("There are **18,204** users; 312 have no email.", { stop: "aborted" }),
    reply("", { stop: "error", error: "overloaded (529)" }),
    tool("bash", { command: "npm test -- relay/reconnect", description: "Run the reconnect tests" }, undefined, false, "✓ reconnects after sleep (812 ms)\n… 3 more"),
    { kind: "assistant", id: `i${i}`, turnId: "", at: at(), blocks: [{ kind: "text", text: "The replace path works in the unit test. Now I am checking that the old tab gets a clean `4000` close instead of an error, so that its" }], streaming: true },
  ] as ChatItem[]).map((x) => ({ ...x, turnId: "t2" })),
];

// The Claude Code session describes its calls (session model): a tool the
// page does not know by name, and the psql run cancelled, not failed.
{
  const claude = sessions.find((x) => x.sessionModel?.agent?.id === "claude-code" && x.sessionModel.actions.length);
  const named = (n: string) => working.flatMap((x) => (x.kind === "tool" && x.name === n ? [x.id] : []));
  const v = (o: Partial<SessionModel["tools"][string]>) => ({ kind: 10, status: 3, summary: "", description: "", added: 0, removed: 0, ...o });
  if (claude?.sessionModel) claude.sessionModel.tools = {
    ...Object.fromEntries(named("SymbolSearch").map((id) => [id, v({ kind: 5, summary: "reconnect in src/relay", description: "Find who calls reconnect" })])),
    ...Object.fromEntries(named("bash").slice(0, 1).map((id) => [id, v({ kind: 6, status: 5 })])),
  };
}

const models: ModelChoice[] = [
  ["anthropic", "claude-opus-5-5", "Opus 5.5", 1_000_000],
  ["anthropic", "claude-sonnet-5-5", "Sonnet 5.5", 1_000_000],
  ["anthropic", "claude-haiku-5-5", "Haiku 5.5", 200_000],
  ["openai", "gpt-6", "GPT-6", 400_000],
  ["openai", "gpt-6-mini", "GPT-6 mini", 400_000],
  ["google", "gemini-3-pro", "Gemini 3 Pro", 2_000_000],
  ["openrouter", "z-ai/glm-5.3-flash", "", 128_000],
  // One model through three providers.
  ["deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1214", "DeepSeek 4.1 Flash 1214", 160_000],
  ["deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash-1214-flex", "DeepSeek 4.1 Flash 1214 (flex)", 160_000],
  ["fireworks", "accounts/fireworks/models/deepseek-v4p1-flash-1214", "DeepSeek 4.1 Flash 1214", 160_000],
  ["fireworks", "accounts/fireworks/routers/deepseek-v4p1-flash-1214-spot", "DeepSeek 4.1 Flash 1214 (spot)", 160_000],
  ["openrouter", "deepseek/deepseek-v4.1-flash-1214", "DeepSeek 4.1 Flash 1214", 160_000],
].map(([provider, id, name, contextWindow]) => ({ model: { provider: provider as string, id: id as string, name: name as string }, reasoning: true, contextWindow: contextWindow as number, images: true }));

// Requests answered from here: a message with "refuse" in it is refused.
const answers: { [K in CommandName]?: (body: Body<K>) => Answer<K> } = {
  models: () => ({ ok: true, result: { kind: "models", models } }),
  stats: () => ({ ok: true, result: { kind: "stats", cost: 1.84, input: 412_000, output: 23_000, cacheRead: 380_000, cacheWrite: 12_000, contextTokens: 610_000, contextWindow: 1_000_000 } }),
  branches: () => ({
    ok: true,
    result: {
      kind: "tree",
      truncated: false,
      branches: [
        { leafId: "b0", current: true, prompt: "Go with B and add a test for it", last: "The replace path works in the unit test.", modified: Date.now() - 60_000, messages: 14 },
        { leafId: "b1", current: false, prompt: "Go with A instead; keep it small", last: "A works, but the phone still misses 15 seconds of updates.", modified: Date.now() - 40 * 60_000, messages: 6 },
        { leafId: "b2", current: false, prompt: "What would C take?", last: "Every client would need the new close code first.", modified: Date.now() - 3 * 3600_000, messages: 2 },
      ],
    },
  }),
  past: () => ({
    ok: true,
    result: {
      kind: "pastSessions",
      truncated: false,
      sessions: ["~/src/api", "~/src/web", "~/src/scratch"].map((cwd, i) => ({ path: `/s/${i}.jsonl`, sessionId: `p${i}`, cwd, name: "", firstPrompt: ["Why does the socket drop after sleep?", "Add a retry to the upload", ""][i], created: now - i * 3600_000, modified: now - i * 3600_000, messages: 4 })),
    },
  }),
  // A folder with "missing" in it does not exist on the host.
  checkFolder: (body) => body.path.includes("missing")
    ? { ok: false, code: "INVALID", message: `no such folder: ${body.path}` }
    : { ok: true, result: { kind: "accepted" } },
  launch: (body) => body.cwd.includes("missing")
    ? { ok: false, code: "INVALID", message: `no such folder: ${body.cwd}` }
    : { ok: true, result: { kind: "accepted" } },
  prompt: (body) => body.text.includes("refuse")
    ? { ok: false, code: "BUSY", message: "the session is being replaced" }
    : body.text.trim() === "/session"
      ? { ok: true, result: { kind: "accepted", text: SESSION_INFO } }
      : body.text.startsWith("/export")
        ? { ok: true, result: { kind: "accepted", text: "Exported to /home/dev/src/relay/pi-session-2026-12-26T10-04-11_3f2a9c1e.html" } }
        : { ok: true, result: { kind: "accepted" } },
};
// Each command is logged, to see what a key or a button sent.
live.command = async <K extends CommandName>(_id: string, name: K, body: Body<K>): Promise<Answer<K>> => {
  console.info("command", name, JSON.stringify(body));
  await new Promise((r) => setTimeout(r, 400));
  // Pinning and hiding change the list, as the host's next announcement would.
  const i = sessions.findIndex((s) => s.id === _id);
  if (i >= 0 && (name === "pin" || name === "hide")) {
    const b = body as { pinned?: number; hidden?: boolean };
    const { pinned: _p, hidden: _h, ...rest } = sessions[i];
    sessions[i] = { ...rest, ...(name === "pin" ? (b.pinned ? { pinned: b.pinned } : {}) : _p ? { pinned: _p } : {}), ...(name === "hide" ? (b.hidden ? { hidden: true as const } : {}) : _h ? { hidden: true as const } : {}) };
    redraw();
  }
  if (name === "commands") return { ok: true, result: { kind: "commands", commands: COMMANDS } } as Answer<K>;
  const answer = answers[name] as ((body: Body<K>) => Answer<K>) | undefined;
  // Every other command is accepted.
  return answer ? answer(body) : ({ ok: true, result: { kind: "accepted" } } as Answer<K>);
};

// Machines' launchers (beside.ts): one with no agents, one away, one
// beside agents, a newer release out, and one that cannot start agents.
const launcherOn = (host: string, o: Partial<SessionView> = {}): SessionView => ({
  ...session(host, "pirc", "launcher"),
  id: `launcher-${host}`,
  name: "",
  startsAgents: true,
  launcher: "tmux",
  launcherLabel: "new tmux window",
  launcherDescription: "a window in tmux session pirc",
  requests: ["launch", "list_past_sessions", "check_folder"],
  cwd: "~",
  ...o,
});
const launchers: Launcher[] = [
  { session: launcherOn("nas") },
  { session: launcherOn("old-mac"), offlineSince: now - 47 * min },
  { session: launcherOn("studio", { updateAvailable: "0.4.1", hostLabel: "studio" }) },
  { session: launcherOn("bare", { launcher: undefined, launcherLabel: undefined, launcherDescription: undefined, launcherUnavailable: "tmux is not installed: install it, or set launch in host.json" }) },
];

// Machines asking to join, on screen=join; one named with "refuse" in it
// cannot be decided on.
const joining: PendingHostView[] = [
  { key: "q3Vh0bXy2kLr9w1ZsT8nPcA6eJmD4fGiU7oKxYvB5tE", label: "build-box", software: "pirc-extension/0.1.9", remote: "203.0.113.24:51022", firstSeen: now - 2 * min },
  { key: "Zp0Wn4cR7dLs2xHq9mT1vBf6yKj3gEoA8uIiN5aSeCw", label: "refuse-me", software: "pirc-extension/0.1.8", remote: "198.51.100.7:40188 via 192.0.2.10", firstSeen: now - 50 * min },
];
let setJoining: (h: PendingHostView[]) => void = () => {};
let shownJoining = joining;
live.decide = async (key, _approve, label) => {
  await new Promise((r) => setTimeout(r, 400));
  const h = shownJoining.find((x) => x.key === key);
  if (!h || h.label.includes("refuse") || label?.includes("refuse")) return { ok: false, code: "INVALID", message: "no host awaiting approval has that key" };
  shownJoining = shownJoining.filter((x) => x !== h);
  setJoining(shownJoining);
  return { ok: true };
};

// The devices Settings lists; a name with "refuse" in it is refused,
// renaming to it or removing one under it.
let devices: DeviceView[] = [
  { key: "Hq2Lm8vB0xT5nR7cW1yK4dZs9pF3gJ6aEoUiN2bCtVw", role: "host", label: "desk", addedAt: now - 40 * 24 * 60 * min, online: true, self: false, push: false },
  { key: "Rk7Ts1nW9cM4xB2vL6yQ0dZh3pF8gJ5aEoUiN1bCuXe", role: "host", label: "build-box", addedAt: now - 9 * 24 * 60 * min, online: false, self: false, push: false },
  { key: "Wd5Yp3kC8nB1xT6vL0yQ2dZs7mF4gJ9aEoUiN3bRhGs", role: "client", label: "web", addedAt: now - 40 * 24 * 60 * min, online: true, self: true, push: false },
  { key: "Ab4Cd6Ef8Gh0Ij2Kl4Mn6Op8Qr0St2Uv4Wx6Yz8AbCd", role: "client", label: "cli", addedAt: now - 30 * 24 * 60 * min, online: false, self: false, push: false },
  { key: "Pn3Hx7Jq1Vb5Mc9Lz2Kd6Wf0Ty4Rg8Se1Ua3Oi5Ep7N", role: "client", label: "iPhone", addedAt: now - 2 * 24 * 60 * min, online: false, self: false, push: true },
];
let setDevices: (d: DeviceView[]) => void = () => {};
live.rename = async (key, label) => {
  await new Promise((r) => setTimeout(r, 400));
  if (label.includes("refuse")) return { ok: false, code: "INVALID", message: "label is too long" };
  devices = devices.map((d) => (d.key === key ? { ...d, label } : d));
  setDevices(devices);
  return { ok: true };
};
// A made-up token; a name with "refuse" in it is refused.
live.invite = async (_role, label) => {
  await new Promise((r) => setTimeout(r, 400));
  if (label.includes("refuse")) return { ok: false, code: "INVALID", message: "label is too long" };
  return { ok: true, token: "q3Vt8LmZ0xR5nW7cK1yB4d", expiresAt: Date.now() + 15 * min, relay: "wss://relay.example:7400" };
};
live.remove = async (key) => {
  await new Promise((r) => setTimeout(r, 400));
  if (devices.find((d) => d.key === key)?.label.includes("refuse")) return { ok: false, code: "INVALID", message: "no such key" };
  devices = devices.filter((d) => d.key !== key);
  setDevices(devices);
  return { ok: true };
};

// Signing out shows the sign-in, as it would.
live.signOut = async () => {
  await new Promise((r) => setTimeout(r, 400));
  location.search = "?screen=signin";
};

const screen = new URLSearchParams(location.search).get("screen") ?? "list";
// A hosted account with no computer yet.
if (screen === "first") setHosted({ leave() {} });
const banner = new URLSearchParams(location.search).get("banner");
applyLook();

// Notifications as Settings shows them, by &notify=off (the default), on,
// blocked or unsupported: the browser's push and permission are made up
// here, since the gallery registers no service worker.
const notify = new URLSearchParams(location.search).get("notify") ?? "off";
{
  let subscribed = notify === "on";
  const sub = { endpoint: "https://push.example/gallery", toJSON: () => ({}), options: {}, unsubscribe: async () => (subscribed = false, true) };
  const reg = { pushManager: { getSubscription: async () => (subscribed ? sub : null), subscribe: async () => (subscribed = true, sub) } };
  if (notify === "unsupported") Reflect.deleteProperty(window, "PushManager");
  else Object.defineProperty(navigator, "serviceWorker", { value: { ready: Promise.resolve(reg), addEventListener() {}, removeEventListener() {} }, configurable: true });
  let permission = notify === "blocked" ? "denied" : notify === "on" ? "granted" : "default";
  Object.defineProperty(window, "Notification", { value: { get permission() { return permission; }, requestPermission: async () => (permission = "granted") }, configurable: true });
  const real = api.call;
  api.call = (async (path: string, body?: unknown) => {
    if (path === "/api/push") return { publicKey: "AA" };
    // A row held: the chat it peeks at.
    if (path.startsWith("/api/chat/") && !path.endsWith("/older")) return { chat: { items: working, truncated: true, loading: false } };
    if (path.startsWith("/api/push/")) {
      console.info("push", path);
      return { ok: true };
    }
    return real(path, body);
  }) as typeof api.call;
}

// The question on screen=asks, by &ask=guard|select|confirm|input|editor|questionnaire|plan|permission|review|choose;
// permission, review and choose are Claude Code's, from the session model;
// guard is pi-automode's, asked before a command runs, which the chat
// shows waiting.
const QUESTIONS: Record<string, QuestionView> = {
  guard: { id: "q-guard", kind: "confirm", title: "Auto mode permission ask", message: 'Rule: bash(ssh *)\n\nAction:\nbash {\n  "command": "ssh web-2 \'grep -r 502 /srv/api/logs\'"\n}\n\nAllow this action to continue to auto-mode classification?', answerable: true, askedAt: 0 },
  select: { id: "q-select", kind: "select", title: "Which branch should the release be cut from?", options: ["main", "release/2.4", "hotfix/payments-timeout-on-retry-after-gateway-503"], answerable: true, askedAt: 0 },
  confirm: { id: "q-confirm", kind: "confirm", title: "Delete 14 files?", message: "build/ and dist/ go; nothing else is touched.", answerable: true, askedAt: 0 },
  // As derive.ts makes Claude Code's AskUserQuestion: a questionnaire.
  choose: {
    id: "r-ask#1", kind: "questionnaire", title: "Devices", message: "Claude has a question", answerable: true, askedAt: 0,
    items: [{ header: "Devices", question: "Which devices should still reach the endpoint once the new one is up?", options: [
      { label: "Only the phones", description: "The two phones and the tablet keep their access; the laptops go through the other one." },
      { label: "Phones and laptops", description: "Every personal device keeps its access; the servers lose theirs." },
      { label: "Every peer", description: "Nothing changes for now; I only add the logging." },
      { label: "Not sure", description: "I check which devices stay connected, then come back with what I find." },
    ] }],
  },
  input: { id: "q-input", kind: "input", title: "Name for the new branch", placeholder: "e.g. fix/login", answerable: true, askedAt: 0 },
  editor: { id: "q-editor", kind: "editor", title: "Edit the commit message", answerable: false, askedAt: 0 },
  // As today's protocol derives them: the options not only at the computer.
  permission: { id: "r-perm#1", kind: "select", title: "Bash", message: "Claude wants to run a command", options: ["Yes", "Yes, and don't ask again for ssh web-2:*", "No, and tell Claude what to do differently"], answerable: true, askedAt: 0 },
  review: { id: "r-plan#1", kind: "select", title: "Ready to code?", message: "Claude has written up a plan", options: ["Tell Claude what to change"], answerable: true, askedAt: 0 },
  secret: { id: "r-key#1", kind: "custom", title: "Unlock the deploy key", message: "The key is encrypted", answerable: false, askedAt: 0 },
  // pi-plan-mode's, once its plan is drafted, the plan in the chat above.
  plan: { id: "q-plan", kind: "select", title: "Proposed plan ready. What next?", options: ["Implement here", "Save for later", "Stay in Plan mode", "Discard plan and exit"], answerable: true, askedAt: 0 },
  questionnaire: {
    id: "q-questionnaire", kind: "questionnaire", title: "Which caching strategy for the API client?", answerable: true, askedAt: 0,
    items: [
      { header: "Caching", question: "Which caching strategy for the API client?", options: [{ label: "In memory (Recommended)", description: "Fast, lost on restart" }, { label: "Redis", description: "Shared, one more service" }] },
      { header: "Expiry", question: "Which responses should expire early?", options: [{ label: "User profiles", description: "Change when a user edits them" }, { label: "Search results" }, { label: "Prices", description: "Change every few minutes" }], multiSelect: true },
    ],
  },
};
// Other extensions' widgets and status texts, over the box while pi works.
// As rpiv-todo, pi-subagents and pi-plan-mode draw them, 60 columns wide.
const strip: ExtensionUiView = {
  widgets: [
    { key: "rpiv-todos", lines: ["● Todos (2/4)", "├─ ✓ read the schema", "├─ ✓ write the migration", "├─ ◐ run it on the dev database (Running the migration)", "└─ ○ update the API types"] },
    { key: "subagent-async", lines: ["● Async agents · background", "├─ ⠹ reviewer · 4 tools · 1m 12s", "│    ⎿  reading src/relay/socket.ts", "└─ ✓ scout · 2 tools · 38s", "     ⎿  found 3 callers of reconnect()"] },
  ],
  statuses: [{ key: "plan", text: "⚠️ planning" }, { key: "subagent-slash", text: "2 tools | reviewer live detail" }],
};
const asked = new URLSearchParams(location.search).get("ask") ?? "guard";
const asking = QUESTIONS[asked] ?? QUESTIONS.guard;
// The same two as the session model has them, in Claude Code's terms.
const opt = (id: string, label: string, kind: number, o: Partial<OptionView> = {}): OptionView => ({ id, label, description: "", kind, rule: "", effect: "", atComputer: false, takesReply: false, ...o });
const REQUESTS: Record<string, RequestView> = {
  permission: {
    id: "r-perm", revision: 1, entryId: "", childId: "", title: "Bash", text: "Claude wants to run a command", expiresAt: 0, blocking: true, atComputer: false,
    kind: { case: "permission", subject: 1, target: "ssh web-2 'grep -r 502 /srv/api/logs'", folder: "~/src/api", reason: "Look for 502s in the api logs on web-2", options: [opt("yes", "Yes", 1), opt("always", "Yes, and don't ask again for ssh web-2:*", 3, { rule: "Bash(ssh web-2:*)" }), opt("no", "No, and tell Claude what to do differently", 4, { takesReply: true })] },
  },
  review: {
    id: "r-plan", revision: 1, entryId: "", childId: "", title: "Ready to code?", text: "Claude has written up a plan", expiresAt: 0, blocking: true, atComputer: false,
    kind: { case: "planReview", plan: "## Find the 502s\n\n1. Grep the api logs on web-2 for 502s in the last day\n2. Group them by upstream\n3. Report the top three with a sample request each", path: "~/.claude/plans/find-502s.md", takesReply: true, options: [opt("approve", "Approve", 1, { atComputer: true }), opt("change", "Tell Claude what to change", 4, { takesReply: true })] },
  },
  // Claude Code's AskUserQuestion: one question, its options, and words of one's own.
  choose: {
    id: "r-ask", revision: 1, entryId: "", childId: "", title: "Devices", text: "Claude has a question", expiresAt: 0, blocking: true, atComputer: false,
    kind: { case: "form", questions: [
      { id: "devices", header: "Devices", text: "Which devices should still reach the endpoint once the new one is up?", kind: 4, options: [
        opt("phones", "Only the phones", 0, { description: "The two phones and the tablet keep their access; the laptops go through the other one." }),
        opt("personal", "Phones and laptops", 0, { description: "Every personal device keeps its access; the servers lose theirs." }),
        opt("all", "Every peer", 0, { description: "Nothing changes for now; I only add the logging." }),
        opt("unsure", "Not sure", 0, { description: "I check which devices stay connected, then come back with what I find." }),
      ], other: true, secret: false, required: true },
    ] },
  },
  secret: {
    id: "r-key", revision: 1, entryId: "", childId: "", title: "Unlock the deploy key", text: "The key is encrypted", expiresAt: 0, blocking: true, atComputer: false,
    kind: { case: "form", questions: [
      { id: "pass", header: "Passphrase", text: "For ~/.ssh/deploy_ed25519", kind: 1, options: [], other: false, secret: true, required: true },
      { id: "remember", header: "Keep it unlocked", text: "", kind: 4, options: [opt("turn", "For this turn", 0), opt("session", "For the session", 0)], other: false, secret: false, required: false },
    ] },
  },
};
// screen=rows: the same session asking, seen from the list.
if (screen === "asks" || screen === "rows") sessions[3] = {
  ...sessions[3],
  working: true,
  questions: [asking, ...(asked === "guard" ? [] : [QUESTIONS.confirm])],
  ...(REQUESTS[asked] ? { sessionModel: runs("claude-code", "Claude Code", { status: 3, waitingFor: 1, requests: [REQUESTS[asked]] }) } : {}),
};
// screen=pending: Claude Code launched on the first session's computer,
// waiting at a question in its terminal before it connects.
if (screen === "pending") sessions[0] = {
  ...sessions[0],
  sessionModel: runs("pi", "pi", {
    agentsHere: AGENTS_HERE,
    pendingLaunches: [
      { launchId: "L1", agent: "claude-code", folder: "~/src/new-thing", name: "new-thing", state: 1, openedAt: now - 20_000, screenAt: now, why: "", screen: " Do you trust the files in this folder?\n\n ~/src/new-thing\n\n Claude Code may read, write or run files here.\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit\n\n Enter to confirm · Esc to cancel" },
      { launchId: "L2", agent: "codex", folder: "~/src/old", name: "old", state: 2, openedAt: now - 60_000, screenAt: now - 40_000, why: "", screen: "error: unexpected argument '--resume' found\n\nUsage: codex [OPTIONS] [PROMPT]" },
    ],
  }),
};
// screen=waiting: Claude Code launched on nas, which runs no session,
// waiting at a question in its terminal.
if (screen === "waiting") launchers[0] = { session: { ...launchers[0]!.session, pendingLaunches: [
  { launchId: "L3", agent: "claude-code", folder: "~/untrusted", name: "", state: 1, openedAt: now - 20_000, screenAt: now, why: "", screen: " Do you trust the files in this folder?\n\n ~/untrusted\n\n ❯ 1. Yes, I trust this folder\n   2. No, exit" },
] } };
// Agents starting on studio (Starting.tsx): one this page started, not
// yet reported (starting); one stopped at Codex's hooks question
// (start-asks); one whose terminal shows no menu (start-other); one that
// closed first (start-ended).
const CODEX_HOOKS = "\n  Hooks need review\n  5 hooks are new or changed.\n  Hooks can run outside the sandbox after you trust\n\n\n› 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm · esc skip\n";
const STARTS: Record<string, string> = { starting: "L9", "start-asks": "L4", "start-other": "L5", "start-ended": "L6" };
if (screen === "starting") startsStore.add({ launchId: "L9", agent: "codex", agentName: "Codex", folder: "~/src/convert", name: "convert", via: "studio-launcher", host: "studio", where: "studio › agents", at: now - 4_000 });
if (screen?.startsWith("start-")) launchers[2] = { session: { ...launchers[2]!.session, pendingLaunches: [
  { launchId: "L4", agent: "codex", folder: "~/src/convert", name: "convert", state: 1, openedAt: now - 12_000, screenAt: now, why: "", screen: CODEX_HOOKS },
  { launchId: "L5", agent: "codex", folder: "~/src/api", name: "", state: 1, openedAt: now - 30_000, screenAt: now, why: "", screen: "Sign in to continue\nOpen this link in your browser:\nhttps://auth.example/device\nThen enter the code: QX4-7PL\n\nPress Enter when done" },
  { launchId: "L6", agent: "codex", folder: "~/src/web", name: "web", state: 2, openedAt: now - 90_000, screenAt: now - 60_000, why: "", screen: "error: config.toml line 12:\nunknown key \"hook\"" },
] } };
// What the page asked of a computer, for the tests: keys for a launch.
(window as unknown as { asked: unknown[] }).asked = [];
let launched = 0;
live.computer = async (_id, request) => {
  (window as unknown as { asked: unknown[] }).asked.push(request);
  if ("launch" in request) return { ok: true, reply: { launched: { launchId: `G${++launched}` } } };
  if ("forgetLaunch" in request) {
    const id = (request.forgetLaunch as { launchId: string }).launchId;
    for (const l of launchers) if (l.session.pendingLaunches) l.session = { ...l.session, pendingLaunches: l.session.pendingLaunches.filter((x) => x.launchId !== id) };
    redraw();
    return { ok: true, reply: {} };
  }
  if ("answerLaunch" in request) return { ok: true, reply: {} };
  return { ok: false, code: "NOT_OFFERED", message: "not in the gallery" };
};
// The chat a question holds up: its command, not yet run.
const planned = tool("plan_mode_complete", {}, "## Tiny todo app\n\nA single-file Python CLI that keeps todos in `todo.json`.\n\n### Commands\n\n- `add <text>` adds a task\n- `list` shows them, open first\n- `done <id>` marks one done\n- `rm <id>` removes one\n\n### Storage\n\n`todo.json` in the current folder, written whole on each change; a missing file is an empty list.\n\n### Checks\n\nRun each command in a scratch folder and compare the output.");
const waiting: ChatItem[] = [
  ...finished,
  ...((asked === "plan" ? [user("/plan design a tiny todo app"), planned] : [user("find the 502s in the api logs"), tool("bash", { command: "ssh web-2 'grep -r 502 /srv/api/logs'" })]) as ChatItem[]).map((x) => ({ ...x, turnId: "t3" })),
];

// As the app lays them out: on a phone the list or a chat, on a laptop
// both. A session opened from the list shows the made-up chat.
let redraw = () => {};

function Gallery() {
  const wide = useWide();
  const [drawn, setDrawn] = useState(0);
  redraw = () => setDrawn((n) => n + 1);
  const [open, setOpen] = useState<string>();
  // A start's own screen: one opened, or the screen's (STARTS).
  const startOpen = open !== undefined ? launchOf(open) : STARTS[screen ?? ""];
  // A subagent's chat, opened from the background tasks (&child=a1|r1|t1).
  // A subagent opened is a step in the history, as in the app (App.tsx's
  // go): Back leaves it, and a step back that lands late undoes it.
  const childNow = () => new URLSearchParams(location.search).get("child") ?? undefined;
  const [child, setChildShown] = useState<string | undefined>(childNow);
  useEffect(() => {
    const popped = () => setChildShown(childNow());
    window.addEventListener("popstate", popped);
    return () => window.removeEventListener("popstate", popped);
  }, []);
  const setChild = (id: string | undefined) => {
    const u = new URL(location.href);
    if (id === undefined) u.searchParams.delete("child");
    else u.searchParams.set("child", id);
    history.pushState(null, "", u);
    setChildShown(id);
  };
  // &host=<name>: that machine's own page.
  const [scope, setScope] = useState<Scope>(() => { const h = new URLSearchParams(location.search).get("host"); return h ? { host: h } : {}; });
  const [settings, setSettings] = useState(screen === "settings");
  const relay = sessions[3];
  if (new URLSearchParams(location.search).get("pi") === "settings" && relay.sessionModel) relay.sessionModel.settings = PI_SETTINGS;
  const [pendingHosts, setPendingHosts] = useState(screen === "join" ? joining : []);
  setJoining = setPendingHosts;
  const [shownDevices, setShownDevices] = useState(devices);
  setDevices = setShownDevices;
  const chatOf = (items: ChatItem[], loading = false): ChatView => ({ items, truncated: true, loading, ...(items === working || items === waiting ? { ui: strip } : {}) });
  if (screen === "signin") return <SignIn />;
  if (screen === "pair") return <Pair done={() => {}} />;
  if (screen === "splash") return <Splash />;
  if (screen === "unreachable") return <Splash unreachable />;
  const list = <Sessions key={scopePath(scope)} sessions={screen === "empty" || screen === "cold" || screen === "first" ? [] : drawn >= 0 ? [...sessions] : sessions} launchers={screen === "cold" || screen === "first" ? [] : launchers} listing={screen === "cold" ? "loading" : "listed"} pendingHosts={pendingHosts} scope={scope} open={(id) => { setSettings(false); setOpen(id); }} go={setScope} selected={open} settings={() => setSettings(!settings)} inSettings={settings} wide={wide} uploads={screen === "uploads" ? { [relay.id]: rowOf(uploading(upState)[0]) } : undefined} />;
  const back = () => setOpen(undefined);
  let chat: React.ReactNode;
  const kid = child ? relay.sessionModel?.children.find((c) => c.id === child) : undefined;
  if (kid && !settings) chat = <SubagentChat key={kid.id} parent={relay} child={kid} chat={{ ...chatOf(childLogs[kid.id] ?? []), truncated: false }} wide={wide} back={() => setChild(undefined)} send={async () => undefined} stop={async () => undefined} />;
  else if (settings) chat = <Settings back={() => setSettings(false)} wide={wide} devices={shownDevices} connected />;
  else if (screen === "loading") chat = <Chat id={relay.id} session={sessions[4]} chat={{ items: [], truncated: false, loading: true }} back={back} wide={wide} />;
  // A session with no messages yet, as New leaves it.
  else if (screen === "blank") chat = <Chat id={relay.id} session={{ ...relay, working: false, name: "", first: "", usage: undefined, questions: undefined, requests: relay.requests && [...relay.requests, "list_past_sessions"], sessionModel: relay.sessionModel && { ...relay.sessionModel, children: [], notices: [], usage: undefined } }} chat={{ items: [], truncated: false, loading: false }} back={back} wide={wide} />;
  // A chat opened by its link, before the first snapshot.
  else if (screen === "cold") chat = <Chat id={relay.id} session={undefined} chat={undefined} loading back={back} wide={wide} />;
  // Seen running, then gone: on a machine where another pi can open one in
  // its place, or (&alone) where none can.
  else if (screen === "ended") chat = <Ended was={sessions[5]} alone={new URLSearchParams(location.search).has("alone")} chat={chatOf(finished)} back={back} wide={wide} open={setOpen} />;
  // Files on their way, in each state (&upload=sending|paused|failed),
  // with the row's line and bar in the list.
  else if (screen === "uploads") chat = <Chat key={upState} id={relay.id} session={{ ...relay, working: false }} chat={chatOf(finished)} back={back} wide={wide} pending={uploading(upState)} />;
  else if (startOpen) chat = <Starting key={startOpen} launchId={startOpen} sessions={sessions} launchers={launchers.map((l) => l.session)} wide={wide} back={back} open={setOpen} />;
  else if (screen === "chat" || screen === "working" || screen === "asks" || open !== undefined) {
    const picked = sessions.find((s) => s.id === open) ?? relay;
    const done = screen === "chat" || (open !== undefined && !picked.working);
    const idle = new URLSearchParams(location.search).has("idle");
    // &idle: no turn running, as with a command's dialog (/mcp's).
    chat = <Chat key={open ?? screen} id={picked.id} session={{ ...picked, working: !done && !idle, ...(idle && picked.requests ? { requests: picked.requests.filter((r) => r !== "abort") } : {}) }} chat={chatOf(done ? finished : screen === "asks" && open === undefined ? waiting : working)} back={back} wide={wide} sessions={sessions} follow={setOpen} show={(s) => {
      setScope(s);
      if (!wide) setOpen(undefined);
    }} openChild={picked === relay ? setChild : undefined} />;
  }
  return (
    <SideChildren.Provider value={wide ? { open: (sid, cid) => { setOpen(sid); setChild(cid); }, selected: child } : undefined}>
    <Layout
      wide={wide}
      banner={banner && <Banner relay={banner === "refused" ? "refused" : banner === "connecting" ? "ready" : "offline"} reason={banner === "refused" ? "its key is not on the allowed list" : undefined} stream={banner === "connecting" ? "connecting" : "open"} />}
      list={list}
      chat={chat}
      skip={screen === "settings" ? "Skip to Settings" : "Skip to the chat"}
      waiting={screen === "empty" || screen === "cold" ? [] : waitingList(sessions, withNews(sessions))}
      none={screen === "empty"}
      open={(id) => {
        setSettings(false);
        setOpen(id);
      }}
    />
    </SideChildren.Provider>
  );
}

const upState = (new URLSearchParams(location.search).get("upload") ?? "sending") as "sending" | "paused" | "failed";
const MB = 1024 * 1024;
// A picture and a spreadsheet, partly sent.
function uploading(state: "sending" | "paused" | "failed"): Pending[] {
  const files = [
    { name: "Screenshot.png", mimeType: "image/png", size: 210 * MB, data: "", url: "/icon-192.png" },
    { name: "sales-2026.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 180 * MB, data: "" },
  ];
  const uploads = [{ name: files[0].name, sent: 80 * MB, total: 210 * MB }, { name: files[1].name, sent: 0, total: 180 * MB }];
  return [{ key: 1, requestId: "up-1", text: "Here it is, dragging down twice.", files, uploads, sent: 80 * MB, total: 390 * MB, upload: state, ...(state === "failed" ? { why: "the computer is offline" } : {}), state: "sending", before: new Set() }];
}
const rowOf = (x: Pending): RowUpload => ({ uploads: x.uploads!, sent: x.sent!, total: x.total!, upload: x.upload! });

fitViewport();
createRoot(document.getElementById("root")!).render(<StrictMode><Gallery /></StrictMode>);

// A chat whose session was there as it opened, and ended.
function Ended(p: { was: SessionView; alone: boolean; chat: ChatView; back: () => void; wide: boolean; open: (id: string) => void }) {
  const [session, setSession] = useState<SessionView | undefined>(p.was);
  useEffect(() => setSession(undefined), []);
  // ?replaced: a clear started another process, which took its place.
  const replaced = new URLSearchParams(location.search).has("replaced");
  const others = p.alone ? [] : sessions.filter((s) => s.id !== p.was.id);
  const listed = replaced && !session ? [...others, { ...p.was, id: `${p.was.id}-cleared`, sessionId: "cleared", name: "After the clear", replaces: p.was.id }] : others;
  const [to, setTo] = useState<string>();
  const next = listed.find((s) => s.id === to);
  if (next) return <Chat key={next.id} id={next.id} session={next} chat={{ items: [], truncated: false, loading: false }} sessions={listed} back={p.back} wide={p.wide} open={p.open} />;
  return <Chat id={p.was.id} session={session} chat={p.chat} sessions={listed} back={p.back} wide={p.wide} open={p.open} follow={replaced ? setTo : undefined} />;
}
