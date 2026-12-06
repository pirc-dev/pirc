// A tool call and its result, and tool calls folded into one line.
import { createContext, memo, useContext, useState } from "react";
import type { ToolItem } from "../../core/view.ts";
import { Icon } from "./icons.tsx";
import { Thumbs } from "./Images.tsx";
import { useNow } from "./time.ts";
import { FullScreen, useFullScreen, Wide } from "./Wide.tsx";
import { diffLines, took } from "../../core/chat.ts";
import { useLook } from "./look.ts";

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
  // An edit shows its changes; its output says only that it was made.
  const diff = r?.diff && !r.isError ? r.diff : undefined;
  const label = "font-ui text-[10.5px] font-semibold tracking-[0.14em] text-ink3 uppercase";
  const pre = "max-h-96 overflow-auto whitespace-pre leading-[1.55]";
  const images = r?.images ?? [];
  // Open while it runs and shows output, unless the reader closed it; then
  // as the reader left it.
  const [open, toggled] = useFold(t.id, running && Boolean(t.progress));
  const screen = useFullScreen();
  const shown = out.length > 20000 ? `${out.slice(0, 20000)}\n…` : out;
  // Wider than the column, it grows beside it on a big screen, then offers
  // its output full screen (Wide.tsx).
  const tool = (
    <Wide scrollers={(el) => [...el.querySelectorAll<HTMLElement>("details[open] pre")]}>
      {(wide) => (
    <details open={open} onToggle={toggled} className={`font-mono text-[12.5px] cards:overflow-hidden cards:rounded-xl cards:border cards:bg-card native:bg-paper cockpit:overflow-hidden cockpit:rounded-lg cockpit:border new:overflow-visible new:rounded-none new:border-0 new:bg-transparent ${t.result?.isError ? "cards:border-block cockpit:border-block" : "cards:border-rule native:border-transparent cockpit:border-rule"}`}>
      <summary className="flex min-h-[30px] cursor-pointer list-none items-baseline gap-2.5 py-1 [&::-webkit-details-marker]:hidden cards:min-h-10 cards:items-center cards:gap-2 cards:px-3 cockpit:min-h-9 cockpit:items-center cockpit:gap-2 cockpit:px-2.5 new:min-h-8 new:items-baseline new:gap-2 new:px-0">
        <span className={`w-3 flex-none text-center font-semibold ${t.result?.isError ? "text-block" : waiting ? "text-attn" : running ? "animate-pulse text-work" : "text-done"}`}>{t.result?.isError ? "✕" : running || plain ? "●" : "✓"}</span>
        <span className="flex-none font-semibold text-ink cards:font-ui cards:text-sm cockpit:font-bold new:font-mono new:text-[12.5px]">{t.name || "tool"}</span>
        <span className="min-w-0 flex-1 truncate text-ink2 new:flex-initial new:text-ink">{summary(t)}</span>
        {plain && diff && <span className="flex-none text-ink3 tabular-nums">{changed(diff)}</span>}
        {plain && <span className="flex-1" />}
        {r?.exitCode !== undefined && r.exitCode !== 0 && <span className="flex-none font-semibold text-block">exit {r.exitCode}</span>}
        {waiting ? <span className="flex-none font-ui text-[12px] font-semibold text-accent new:text-attn">Waiting for you</span> : running ? <Running since={t.at} /> : r?.durationMs !== undefined && r.durationMs >= SHOWN_MS && <span className="flex-none text-ink3 tabular-nums">{took(r.durationMs)}</span>}
      </summary>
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
        <span className="w-3 flex-none text-center font-semibold text-done">{useLook() === "new" ? "●" : "✓"}</span>
        <span className="min-w-0 truncate"><span className="font-semibold text-ink cards:font-normal cards:text-ink3 new:text-ink2">{p.tools.length} tools</span> {p.tools.map((t) => t.name || "tool").join(", ")}</span>
        <Icon name="chevron" className="size-3 self-center transition-transform group-open:rotate-90" />
      </summary>
      <div className="ml-1.5 flex flex-col border-l border-rule pl-3 cards:mt-1.5 cards:ml-0 cards:gap-1.5 cards:border-l-0 cards:pl-0 cockpit:mt-1.5 cockpit:ml-0 cockpit:gap-1.5 cockpit:border-l-0 cockpit:pl-0 new:mt-0 new:ml-1 new:gap-0 new:border-l new:pl-3">{p.tools.map((t) => <Tool key={t.id} item={t} />)}</div>
    </details>
  );
}, (a, b) => a.tools.length === b.tools.length && a.tools.every((t, i) => t === b.tools[i]));
