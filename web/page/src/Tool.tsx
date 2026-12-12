// A tool call and its result, and tool calls folded into one line.
import { createContext, memo, useContext, useState } from "react";
import type { ToolView } from "../../core/model.ts";
import type { ToolItem } from "../../core/view.ts";
import { Icon } from "./icons.tsx";
import { Thumbs } from "./Images.tsx";
import { useNow } from "./time.ts";
import { FullScreen, useFullScreen, Wide } from "./Wide.tsx";
import { diffLines, took, type Message } from "../../core/chat.ts";
import Markdown from "react-markdown";
import { useMarkdown } from "./Markdown.tsx";
import { useLook } from "./look.ts";
import { DiffView } from "./DiffView.tsx";

// A tool's time shows once it is a second or more: a quick tool's is noise.
const SHOWN_MS = 1000;

// How long a running tool has run, by the host's clock.
function Running(p: { since: number }) {
  const now = useNow(1000);
  const ms = now - p.since;
  return ms >= SHOWN_MS ? <span className="flex-none text-ink3 tabular-nums">{took(ms)}</span> : null;
}

// The tool call a question of pi's holds up, by its item's ID: the last in
// the chat, unfinished, while pi asks (Chat.tsx).
export const Waiting = createContext<string | undefined>(undefined);
// The session's calls as its agent describes them, on the session model
// (core/model.ts): a call it cancelled is not counted a failure.
export const ToolViews = createContext<Record<string, ToolView> | undefined>(undefined);
const cancelled = (views: Record<string, ToolView> | undefined, t: ToolItem) => views?.[t.id]?.status === 5;

// The folds the reader opened or closed in the chat, by key: kept by the
// chat (Chat.tsx), so that a tool's fold stays as it was left when the
// tool finishes, and when the run it is in folds into one line.
export const Opened = createContext<Map<string, boolean>>(new Map());

// A fold's open state and its toggle handler: as the reader left it, or
// else [auto]. A toggle the page made (its open changed with [auto]) is
// not the reader's.
function useFold(key: string, auto: boolean): [boolean, (e: React.SyntheticEvent<HTMLDetailsElement>) => void] {
  const opened = useContext(Opened);
  const [, changed] = useState(0);
  const open = opened.get(key) ?? auto;
  return [open, (e) => {
    if (e.currentTarget.open === open) return;
    opened.set(key, e.currentTarget.open);
    changed((n) => n + 1);
  }];
}

const LINE = { add: "bg-done-wash text-done", del: "bg-block-wash text-block", hunk: "text-ink3", same: "text-ink2" } as const;

function Diff(p: { diff: string }) {
  return (
    <pre className="max-h-96 overflow-auto leading-[1.55]">
      {/* As wide as the widest line, so that each line's colour spans it. */}
      <div className="inline-block min-w-full">
        {diffLines(p.diff).map((l, i) => <div key={i} className={`px-1 whitespace-pre ${LINE[l.kind]}`}>{l.text || " "}</div>)}
      </div>
    </pre>
  );
}

// New: a command's output, its last lines and the rest on asking; the
// command first in full, which the line cut. Lines that read as a failure
// or a pass in their (quiet) colours. pi's own last line on a failure,
// "Command exited with code 1", is on the tool's line already.
const TAIL = 8;
export const failing = /^(--- )?(FAIL|ERROR|Error|error|panic:|fatal:|FAILED)\b/;
export const passing = /^(ok|PASS|--- PASS)\b/;
function Output(p: { text: string; command?: string }) {
  const [all, setAll] = useState(false);
  const lines = p.text.replace(/\n*Command exited with code \d+\s*$/, "").replace(/\n+$/, "").split("\n").filter((l, _, a) => a.length > 1 || l !== "");
  const long = lines.length > TAIL;
  const shown = long && !all ? lines.slice(-TAIL) : lines;
  if (!p.command && lines.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-[10px] border border-rule bg-card font-mono text-[12.5px] leading-[1.55]">
      {long && (
        <div className="flex min-h-8 items-center justify-between gap-3 border-b border-rule px-3 font-ui text-[12px] text-ink3">
          <span>{all ? `${lines.length} lines` : `Last ${TAIL} of ${lines.length} lines`}</span>
          <button className="hit relative font-medium text-accent hover:underline" onClick={() => setAll(!all)}>{all ? "Show the last lines" : "Show all"}</button>
        </div>
      )}
      <pre className="max-h-[28rem] overflow-auto px-3 py-2 whitespace-pre">
        {p.command && <div className="text-ink3 whitespace-pre-wrap [overflow-wrap:anywhere]">$ {p.command}</div>}
        {shown.map((l, i) => <div key={i} className={failing.test(l.trim()) ? "text-del" : passing.test(l.trim()) ? "text-add" : "text-ink2"}>{l || " "}</div>)}
      </pre>
    </div>
  );
}

// A one-line summary of a tool call's arguments.
function summary(t: ToolItem): string {
  try {
    const a = JSON.parse(t.args) as Record<string, unknown>;
    const v = a.command ?? a.path ?? a.file_path ?? a.pattern ?? a.url ?? Object.values(a).find((x) => typeof x === "string");
    return typeof v === "string" ? v : "";
  } catch {
    return t.args;
  }
}

// A tool call's arguments as lines of name and value, the names lined up;
// anything nested, as indented JSON.
function argLines(t: ToolItem): string {
  try {
    const a = JSON.parse(t.args) as unknown;
    if (!a || typeof a !== "object" || Array.isArray(a)) return JSON.stringify(a, null, 2);
    const entries = Object.entries(a);
    if (entries.some(([, v]) => v !== null && typeof v === "object")) return JSON.stringify(a, null, 2);
    const width = Math.max(...entries.map(([k]) => k.length));
    return entries.map(([k, v]) => `${k.padEnd(width)}  ${String(v)}`).join("\n");
  } catch {
    return t.args;
  }
}

// An edit's lines added and removed, "+6 −2".
function changed(diff: string): string {
  const lines = diffLines(diff);
  return `+${lines.filter((l) => l.kind === "add").length} −${lines.filter((l) => l.kind === "del").length}`;
}

// A tool call as a line of a log; it opens to its arguments and output,
// and is open while it runs and shows output. In Triage, a small card; in
// New, a line again, its state a dot, an edit's changes counted on it.
export function Tool(p: { item: ToolItem }) {
  const t = p.item;
  const plain = useLook() === "new";
  const running = !t.result;
  const waiting = useContext(Waiting) === t.id && running;
  const r = t.result;
  const out = r?.text ?? t.progress ?? "";
  const views = useContext(ToolViews);
  const failed = Boolean(r && (r.isError || (r.exitCode ?? 0) !== 0)) && !cancelled(views, t);
  const bash = t.name === "bash";
  // An edit shows its changes; its output says only that it was made.
  const diff = r?.diff && !r.isError ? r.diff : undefined;
  const label = "font-ui text-[10.5px] font-semibold tracking-[0.14em] text-ink3 uppercase";
  const pre = "max-h-96 overflow-auto whitespace-pre leading-[1.55]";
  const images = r?.images ?? [];
  // Open while it runs and shows output, unless the reader closed it; then
  // as the reader left it.
  // In New, a failure opens too: its last lines are what matters.
  const [open, toggled] = useFold(t.id, (running && Boolean(t.progress)) || (plain && failed && !r?.diff));
  const screen = useFullScreen();
  const shown = out.length > 20000 ? `${out.slice(0, 20000)}\n…` : out;
  // Wider than the column, it grows beside it on a big screen, then offers
  // its output full screen (Wide.tsx).
  const tool = (
    <Wide scrollers={(el) => [...el.querySelectorAll<HTMLElement>("details[open] pre")]}>
      {(wide) => (
    <details data-tool={t.id} open={open} onToggle={toggled} className={`font-mono text-[12.5px] cards:overflow-hidden cards:rounded-xl cards:border cards:bg-card native:bg-paper cockpit:overflow-hidden cockpit:rounded-lg cockpit:border new:overflow-visible new:rounded-none new:border-0 new:bg-transparent ${t.result?.isError ? "cards:border-block cockpit:border-block" : "cards:border-rule native:border-transparent cockpit:border-rule"}`}>
      <summary className="flex min-h-[30px] cursor-pointer list-none items-baseline gap-2.5 py-1 [&::-webkit-details-marker]:hidden cards:min-h-10 cards:items-center cards:gap-2 cards:px-3 cockpit:min-h-9 cockpit:items-center cockpit:gap-2 cockpit:px-2.5 new:min-h-8 new:items-baseline new:gap-2 new:px-0">
        <span className={`w-3 flex-none text-center font-semibold ${t.result?.isError ? "text-block new:text-del" : waiting ? "text-attn" : running ? "animate-pulse text-work new:text-ink3" : "text-done new:text-ink3"} ${plain && !t.result?.isError ? "text-[10px]" : ""}`}>{t.result?.isError ? "✕" : running || plain ? "●" : "✓"}</span>
        <span className="flex-none font-semibold text-ink cards:font-ui cards:text-sm cockpit:font-bold new:font-mono new:text-[12.5px]">{t.name || "tool"}</span>
        <span className="min-w-0 flex-1 truncate text-ink2 new:flex-initial new:text-ink">{summary(t)}</span>
        {plain && diff && <span className="flex-none text-ink3 tabular-nums">{changed(diff)}</span>}
        {plain && <span className="flex-1" />}
        {!plain && r?.exitCode !== undefined && r.exitCode !== 0 && <span className="flex-none font-semibold text-block">exit {r.exitCode}</span>}
        {plain && !waiting && !running && (bash || (r?.durationMs ?? 0) >= SHOWN_MS) && (
          <span className={`flex-none font-ui text-[12px] tabular-nums ${failed ? "font-semibold text-del" : "text-ink3"}`}>
            {[bash && r?.exitCode !== undefined && `exit ${r.exitCode}`, r?.durationMs !== undefined && r.durationMs >= SHOWN_MS && took(r.durationMs)].filter(Boolean).join(" · ")}
          </span>
        )}
        {plain && !waiting && !running ? null : waiting ? <span className="flex-none font-ui text-[12px] font-semibold text-accent new:text-attn">Waiting for you</span> : running ? <Running since={t.at} /> : r?.durationMs !== undefined && r.durationMs >= SHOWN_MS && <span className="flex-none text-ink3 tabular-nums">{took(r.durationMs)}</span>}
      </summary>
      {plain ? (
        <div className="mt-1 mb-2.5 flex flex-col gap-1.5">
          {diff
            ? <DiffView diff={diff} path={summary(t)} />
            : (
              <>
                {!bash && <pre className="overflow-auto rounded-[10px] bg-wash/60 px-3 py-2 leading-[1.55] whitespace-pre text-ink2">{argLines(t)}</pre>}
                <Output text={out.length > 20000 ? `…\n${out.slice(-20000)}` : out} command={bash ? summary(t) : undefined} />
              </>
            )}
        </div>
      ) : (
      <div className="mt-0.5 mb-2 ml-1.5 flex flex-col gap-1.5 border-l border-rule py-1 pl-4 cards:m-0 cards:border-t cards:border-l-0 cards:bg-wash cards:px-3 cards:py-2 native:border-t-0 native:bg-transparent native:pt-0 cockpit:m-0 cockpit:border-t cockpit:border-l-0 cockpit:bg-card cockpit:px-2.5 cockpit:py-2 new:mt-0.5 new:mb-2 new:ml-1 new:border-l new:pl-3 new:py-1 new:pr-0">
        {diff
          ? (
            <>
              <span className={label}>Changes</span>
              <Diff diff={diff} />
            </>
          )
          : (
            <>
              <span className={label}>Arguments</span>
              <pre className={`${pre} text-ink2`}>{argLines(t)}</pre>
            </>
          )}
        {out && !diff && (
          <span className="flex items-baseline justify-between gap-3">
            <span className={label}>{running ? "Output so far" : "Output"}</span>
            {wide && <button className="hit relative font-ui text-[12px] font-medium text-ink3 hover:text-ink" onClick={screen.open}>Full screen</button>}
          </span>
        )}
        {out && !diff && <pre className={`${pre} ${t.result?.isError ? "text-block" : "text-ink2"}`}>{shown}</pre>}
        {screen.full && (
          <FullScreen label={`${t.name || "tool"} output`} title={`${t.name || "tool"} ${summary(t)}`} close={screen.close}>
            <pre className={`font-mono text-[12.5px] leading-[1.55] whitespace-pre ${t.result?.isError ? "text-block" : "text-ink2"}`}>{shown}</pre>
          </FullScreen>
        )}
      </div>
      )}
    </details>
      )}
    </Wide>
  );
  if (!images.length) return tool;
  // Shown open or folded: the result's point, often.
  return (
    <div className="flex flex-col gap-1.5">
      {tool}
      <Thumbs images={images} />
    </div>
  );
}

// Tool calls one after another, all finished well: one line, "✓ 3 tools:
// grep, read, edit", that opens to them.
// Open when the reader opened one of them while it ran.
export const Folded = memo(function Folded(p: { tools: ToolItem[] }) {
  const opened = useContext(Opened);
  const [open, toggled] = useFold(`tools ${p.tools[0].id}`, p.tools.some((t) => opened.get(t.id)));
  return (
    <details className="group" open={open} onToggle={toggled}>
      <summary className="flex min-h-[30px] cursor-pointer list-none items-baseline gap-2.5 py-1 font-mono text-[12.5px] text-ink2 [&::-webkit-details-marker]:hidden cards:items-center cards:gap-1.5 cards:font-ui cards:text-[13px] cards:text-ink3 new:gap-2 new:font-mono new:text-[12.5px]">
        <span className="w-3 flex-none text-center font-semibold text-done new:text-[10px] new:text-ink3">{useLook() === "new" ? "●" : "✓"}</span>
        <span className={`min-w-0 ${open ? "" : "truncate"}`}><span className="font-semibold text-ink cards:font-normal cards:text-ink3 new:text-ink2">{p.tools.length} tools</span> {p.tools.map((t) => t.name || "tool").join(", ")}</span>
        <Icon name="chevron" className="size-3 self-center transition-transform group-open:rotate-90" />
      </summary>
      <div className="ml-1.5 flex flex-col border-l border-rule pl-3 cards:mt-1.5 cards:ml-0 cards:gap-1.5 cards:border-l-0 cards:pl-0 cockpit:mt-1.5 cockpit:ml-0 cockpit:gap-1.5 cockpit:border-l-0 cockpit:pl-0 new:mt-0 new:ml-1 new:gap-0 new:border-l new:pl-3">{p.tools.map((t) => <Tool key={t.id} item={t} />)}</div>
    </details>
  );
}, (a, b) => a.tools.length === b.tools.length && a.tools.every((t, i) => t === b.tools[i]));

// Opens a run's calls out of the chat (Tools.tsx): the run by its first
// call, and the call to show, if one.
export const OpenTools = createContext<(first: string, at?: string) => void>(() => {});

// New: a run of tool calls as one line, "Called 3 tools", that opens the
// run beside the chat or over it (Tools.tsx); a run of one opens to its
// call. While one runs, "Calling"; a failure counted on it, and the call
// pi's question holds up.
export const Called = memo(function Called(p: { tools: ToolItem[] }) {
  const waitingOn = useContext(Waiting);
  const open = useContext(OpenTools);
  const n = p.tools.length;
  const running = p.tools.some((t) => !t.result);
  const views = useContext(ToolViews);
  const failed = p.tools.filter((t) => t.result && (t.result.isError || (t.result.exitCode ?? 0) !== 0) && !cancelled(views, t)).length;
  const waiting = p.tools.some((t) => t.id === waitingOn && !t.result);
  return (
    <div>
      <button
        data-run={p.tools[0].id}
        className="hit relative inline-flex min-h-[30px] items-center gap-1.5 rounded-full bg-wash px-3 text-sm font-medium text-ink3 hover:text-ink2"
        onClick={() => open(p.tools[0].id, n === 1 ? p.tools[0].id : undefined)}
      >
        <Icon name="tool" className={`size-3.5 ${running && !waiting ? "animate-pulse" : ""}`} />
        <span>{running ? "Calling" : "Called"} {n === 1 ? "a tool" : `${n} tools`}</span>
        {failed > 0 && <span className="text-del">· {failed} failed</span>}
        {waiting && <span className="font-semibold text-attn">· Waiting for you</span>}
        <Icon name="chevron" className="size-3" />
      </button>
    </div>
  );
}, (a, b) => a.tools.length === b.tools.length && a.tools.every((t, i) => t === b.tools[i]));

// A message the agent sent another session (core/chat.ts, messageOf), as
// the Claude app has it: one line, "Messaged @name" and its summary, that
// opens to the whole message; one not sent says so.
export function Messaged(p: { item: ToolItem; message: Message }) {
  const [open, setOpen] = useState(false);
  const markdown = useMarkdown();
  const m = p.message;
  const who = m.to ? `@${m.to}` : "another session";
  const failed = p.item.result?.isError;
  const verb = !p.item.result ? "Messaging" : failed ? "Not sent to" : "Messaged";
  return (
    <div className="flex flex-col gap-1.5">
      <button
        className={`hit relative flex min-h-[30px] max-w-full gap-1.5 self-start text-left text-sm text-ink3 hover:text-ink2 ${open ? "items-start py-1" : "items-center"}`}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <svg viewBox="0 0 24 24" className={`size-3.5 flex-none fill-none stroke-current stroke-[1.8] ${!p.item.result ? "animate-pulse" : ""}`} aria-hidden="true">
          <path d="M4 12l16-8-6 16-2.5-6.5L4 12z" strokeLinejoin="round" />
        </svg>
        <span className="min-w-0 truncate">
          <span className={`font-medium ${failed ? "text-del" : "text-ink2"}`}>{verb} {who}</span>
          {m.summary && <span> {m.summary}</span>}
        </span>
        <Icon name="chevron" className={`size-3 flex-none transition-transform ${open ? "rotate-90" : ""}`} />
      </button>
      {open && (
        <div className="flex flex-col gap-2.5 rounded-xl bg-wash px-3 py-2.5">
          {m.message && <div data-find="" className="prose-chat text-[14px]"><Markdown {...markdown}>{m.message}</Markdown></div>}
          {failed && <p className={`text-[13px] text-del ${m.message ? "border-t border-rule pt-2" : ""}`}>{p.item.result!.text}</p>}
        </div>
      )}
    </div>
  );
}
