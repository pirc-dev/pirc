// What other pi extensions show (docs/design.md, section 8), as the apps
// show it (chat_screen.dart): a message one put in the conversation, such
// as a background agent's result, and the widgets and status texts they
// keep around pi's input, such as a todo list or "plan mode".
import { useContext, useState } from "react";
import Markdown from "react-markdown";

import type { ExtensionItem, ExtensionUiView, ToolItem } from "../../core/view.ts";
import { Thumbs } from "./Images.tsx";
import { useMarkdown } from "./Markdown.tsx";
import { plain as said, readWidget, type Tone, type WidgetLine } from "./widgetlines.ts";
import { foldText } from "./fold.ts";
import { Children, OpenChild, opens } from "./Running.tsx";
import { usePhotos } from "./photos.ts";

// What Claude Code sends the person (its SendUserFile), as its plugin
// labels the entry.
export const SENT = "Sent to you";

// A message from an extension, in the chat: a card apart from pi's own
// replies, under the extension's name for its kind, its text as markdown,
// its images, those too big to come with it fetched from the computer; a
// long one folded to its start, with Show all (fold.ts). What the agent
// sent the person is a card of its own, under who sent it.
export function FromExtension(p: { item: ExtensionItem }) {
  if (p.item.type === SUBAGENT_NOTICE) return <AgentsEnded item={p.item} />;
  return <Card item={p.item} />;
}

// pi-subagents' notice that agents ended, as the extension words it
// (convert.ts, subagentNotice): a line for each agent, and its result
// below on a tap.
export const SUBAGENT_NOTICE = "subagent-notification";

function AgentsEnded(p: { item: ExtensionItem }) {
  const markdown = useMarkdown();
  const [shown, setShown] = useState(false);
  const at = p.item.text.indexOf("\n\n");
  const lines = (at < 0 ? p.item.text : p.item.text.slice(0, at)).split("\n").filter((l) => l.trim());
  const rest = at < 0 ? "" : p.item.text.slice(at + 2).trim();
  const open = useContext(OpenChild);
  const children = useContext(Children);
  // A line about a subagent whose log is kept opens its chat.
  const chatOf = (i: number) => {
    const c = children.find((x) => x.id === p.item.childIds?.[i]);
    return c && opens(c, open) ? c.id : undefined;
  };
  // Before the extension worded it: pi-subagents' XML, never shown.
  if (!lines.length || !/^[✓✗] /.test(lines[0]!)) return <p className="text-[13px] text-ink3" role="note">An agent ended</p>;
  return (
    <div className="flex flex-col gap-1.5" role="group" aria-label="Agents ended">
      {lines.some((_, i) => chatOf(i))
        ? (
          <>
            {lines.map((l, i) => {
              const id = chatOf(i);
              const cls = `flex items-center gap-1 self-start text-left text-[13.5px] ${l.startsWith("✗") ? "text-block" : "text-ink2"}`;
              return id
                ? <button key={i} className={`hit relative ${cls} hover:text-ink`} onClick={() => open!(id)}>{l}<svg viewBox="0 0 10 10" className="size-2.5 flex-none fill-none stroke-current stroke-[1.4] text-ink3" aria-hidden="true"><path d="M4 2l3 3-3 3" /></svg></button>
                : <span key={i} className={cls}>{l}</span>;
            })}
            {rest && lines.some((_, i) => !chatOf(i)) && <button className="hit relative self-start text-[12.5px] font-medium text-ink3 hover:text-ink" aria-expanded={shown} onClick={() => setShown(!shown)}>{shown ? "Hide what they said" : "What they said"}</button>}
          </>
        )
        : (
          <button className="hit relative flex flex-col items-start gap-0.5 self-start text-left text-[13.5px] text-ink2 hover:text-ink" aria-expanded={rest ? shown : undefined} disabled={!rest} onClick={() => setShown(!shown)}>
            {lines.map((l, i) => (
              <span key={i} className={l.startsWith("✗") ? "text-block" : undefined}>{l}</span>
            ))}
          </button>
        )}
      {shown && rest && (
        <div data-find="" className="prose-chat rounded-[14px] bg-card px-3.5 py-3 ring-1 ring-rule ring-inset">
          <Markdown {...markdown}>{rest}</Markdown>
        </div>
      )}
    </div>
  );
}

function Card(p: { item: ExtensionItem }) {
  const it = p.item;
  const markdown = useMarkdown();
  const kind = it.type || "extension";
  const sent = it.type === SENT;
  const folded = foldText(it.text);
  const [all, setAll] = useState(false);
  const text = folded && !all ? folded.head : it.text;
  const photos = usePhotos(it.entryId);
  const images = photos.refs.length ? [...it.images, ...photos.refs.map((_, i) => ({ mimeType: photos.refs[i].mediaType, url: photos.urls[i] }))] : it.images;
  return (
    <div className="flex flex-col gap-2 rounded-[14px] bg-card px-3.5 py-3 ring-1 ring-rule ring-inset" role="group" aria-label={sent ? "Sent to you" : `From an extension, ${kind}`}>
      {sent
        ? (
          <span className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink2">
            <svg viewBox="0 0 24 24" className="size-3.5 flex-none fill-none stroke-current stroke-[1.8]" aria-hidden="true">
              <path d="M12 4v11m0 0l-4.5-4.5M12 15l4.5-4.5M5 19h14" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            <span>Sent to you</span>
          </span>
        )
        : (
          <span className="flex items-center gap-1.5 text-[12px] text-ink3">
            <svg viewBox="0 0 24 24" className="size-3.5 flex-none fill-none stroke-current stroke-[1.8]" aria-hidden="true">
              <path d="M10 4h4v3a2 2 0 1 0 0 0h3a1 1 0 0 1 1 1v3h-1a2 2 0 1 0 0 4h1v3a1 1 0 0 1-1 1h-3v-1a2 2 0 1 0-4 0v1H7a1 1 0 0 1-1-1v-3h1a2 2 0 1 0 0-4H6V8a1 1 0 0 1 1-1h3V4z" strokeLinejoin="round" />
            </svg>
            <span className="font-mono">{kind}</span>
          </span>
        )}
      {text.trim() && (
        <div data-find="" className="prose-chat">
          <Markdown {...markdown}>{text}</Markdown>
        </div>
      )}
      {folded && (
        <button className="hit relative -mt-0.5 self-start text-[13.5px] font-medium text-accent hover:underline" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show less" : `Show all · ${folded.more} more ${folded.more === 1 ? "line" : "lines"}`}
        </button>
      )}
      {images.length > 0 && <Thumbs images={images} />}
    </div>
  );
}

// The plan plan mode proposes (core/chat.ts, isPlan): whole and in
// Markdown, in a card of its own, as what is about to be approved is read
// before its question below.
export function Plan(p: { item: ToolItem }) {
  const markdown = useMarkdown();
  return (
    <div className="flex flex-col gap-2 rounded-[14px] border-l-[3px] border-accent px-3.5 py-3 bg-card ring-1 ring-rule ring-inset" role="group" aria-label="Proposed plan">
      <span className="text-[12px] font-semibold tracking-[0.04em] text-accent uppercase">Proposed plan</span>
      <div data-find="" className="prose-chat">
        <Markdown {...markdown}>{p.item.result!.text}</Markdown>
      </div>
    </div>
  );
}

// Their widgets, as pi's terminal has them around its input: those it shows
// above it above the message box, the others under it. Each its own card,
// in the terminal's lines, unwrapped (they are drawn 60 columns wide), its
// signs in their status colours (widgetlines.ts); a tree's first line is
// the card's heading, which folds it, kept folded for the visit. Only what
// shows now; none of it is in the chat, nor said as it changes. Not while
// pi asks something, whose question takes the room (Composer.tsx).
export function ExtensionWidgets(p: { ui: ExtensionUiView | undefined; below?: boolean }) {
  const widgets = (p.ui?.widgets ?? []).filter((w) => Boolean(w.belowEditor) === Boolean(p.below) && w.lines.some((l) => l.trim()));
  if (widgets.length === 0) return null;
  return (
    <div className="flex flex-col gap-1.5" role="group" aria-label="From other extensions">
      {widgets.map((w) => <WidgetCard key={w.key} id={w.key} lines={w.lines} />)}
    </div>
  );
}

// Their status texts, as pi's footer has them under its input: each its
// own small chip.
export function ExtensionStatuses(p: { ui: ExtensionUiView | undefined }) {
  const statuses = (p.ui?.statuses ?? []).filter((x) => x.text.trim());
  if (statuses.length === 0) return null;
  return (
    <ul className="-mt-1 flex flex-wrap gap-1.5" aria-label="Other extensions' status">
      {statuses.map((x) => (
        <li key={x.key} className="max-w-full truncate rounded-full bg-wash px-2.5 py-0.5 text-[12px] leading-[1.5] text-ink2">{x.text}</li>
      ))}
    </ul>
  );
}

const TONE: Record<Tone, string> = {
  tree: "text-ink3",
  done: "text-done",
  work: "text-work",
  idle: "text-ink3",
  accent: "text-accent",
  block: "text-block",
  dim: "text-ink3",
  text: "text-ink",
};

// A spinner's frame (braille, drawn a second apart) as the working sign,
// pulsing: the frame alone is a speck at this size.
const SPINNER = /^[⠀-⣿]$/u;

function Line(p: { line: WidgetLine }) {
  return <>{p.line.spans.map((s, i) => (SPINNER.test(s.text)
    ? <span key={i} className={`${TONE.work} animate-pulse`}>◐</span>
    : <span key={i} className={TONE[s.tone]}>{s.text}</span>))}</>;
}

// The widgets folded, by key, for as long as the page is open.
const folded = new Set<string>();

function WidgetCard(p: { id: string; lines: string[] }) {
  const read = readWidget(p.lines);
  const [shut, setShut] = useState(() => folded.has(p.id));
  const toggle = () => {
    if (shut) folded.delete(p.id);
    else folded.add(p.id);
    setShut(!shut);
  };
  if (read.heading && read.lines.some(signOf)) return <Checklist heading={read.heading} lines={read.lines} shut={shut} toggle={toggle} />;
  const mono = "font-mono text-[11.5px] leading-[1.45] whitespace-pre";
  return (
    <div className="overflow-hidden rounded-xl border border-rule bg-card">
      {read.heading && (
        <button className={`flex min-h-9 w-full items-center gap-2 px-2.5 text-left font-semibold ${mono}`} aria-expanded={!shut} onClick={toggle}>
          <span className="min-w-0 flex-1 truncate"><Line line={read.heading} /></span>
          <svg viewBox="0 0 24 24" className={`size-3.5 flex-none fill-none stroke-ink3 stroke-[1.8] transition-transform ${shut ? "" : "rotate-90"}`} aria-hidden="true">
            <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}
      {!shut && read.lines.length > 0 && (
        <pre className={`max-h-[min(9.5rem,16vh)] overflow-auto px-2.5 ${read.heading ? "-mt-1 pb-2" : "py-1.5"} ${mono}`}>
          {read.lines.map((l, i) => <span key={i} className="block"><Line line={l} /></span>)}
        </pre>
      )}
    </div>
  );
}

// A line's status sign, if it has one: a task's.
const SIGNS: Tone[] = ["done", "work", "idle", "block", "accent"];
const signOf = (l: WidgetLine): Tone | undefined => l.spans.find((x) => SIGNS.includes(x.tone))?.tone;

function Box(p: { tone: Tone }) {
  const box = "grid size-[13px] flex-none translate-y-[2px] place-items-center rounded-[4px] border-[1.5px] text-[9px] leading-none";
  if (p.tone === "done") return <span className={`${box} border-ink3 bg-ink3 text-card`} aria-label="Done">✓</span>;
  if (p.tone === "work") return <span className={`${box} border-ink`} aria-label="Doing"><span className="size-[5px] animate-pulse rounded-full bg-ink" /></span>;
  if (p.tone === "block") return <span className={`${box} border-del text-del`} aria-label="Failed">✕</span>;
  if (p.tone === "accent") return <span className={`${box} border-ink2`} aria-label="Active"><span className="size-[5px] rounded-full bg-ink2" /></span>;
  return <span className={`${box} border-ink3`} aria-label="To do" />;
}

// A widget that is a list of tasks under a heading (rpiv-todo's, a
// plan's steps, background agents) as a checklist above the message box:
// its name, how many are done, and the tasks, the one under way heavier,
// those done struck through; folded to its one line on asking.
function Checklist(p: { heading: WidgetLine; lines: WidgetLine[]; shut: boolean; toggle: () => void }) {
  const tasks = p.lines.filter(signOf);
  const done = tasks.filter((l) => l.done).length;
  const name = said(p.heading).replace(/^[●◉○◐✓✔]\s*/u, "").replace(/\s*\(\d+\s*\/\s*\d+\)\s*$/, "");
  const all = done === tasks.length;
  return (
    <div className="overflow-hidden rounded-xl border border-rule bg-card shadow-[0_2px_10px_rgb(20_20_40/0.05)]">
      <button className="flex min-h-9 w-full items-center gap-2.5 px-3 text-left text-[12.5px]" aria-expanded={!p.shut} onClick={p.toggle}>
        <span className="min-w-0 truncate font-semibold text-ink">{name}</span>
        <span className="flex-none text-ink3 tabular-nums">{all ? `${done} of ${tasks.length} done` : `${done} of ${tasks.length}`}</span>
        <span className="h-[3px] w-20 flex-none overflow-hidden rounded-full bg-wash2" aria-hidden="true"><span className="block h-full rounded-full bg-ink3" style={{ width: `${(done / tasks.length) * 100}%` }} /></span>
        <span className="ml-auto flex-none text-ink3">{p.shut ? "Show" : "Hide"}</span>
      </button>
      {!p.shut && (
        <ul className="max-h-[min(11rem,22vh)] overflow-auto border-t border-rule px-3 py-1.5 text-[13px] leading-[1.5]">
          {p.lines.map((l, i) => {
            const tone = signOf(l);
            const words = l.spans.filter((x) => x.tone === "text" || x.tone === "dim");
            const aside = words.at(-1) && /^\s\(.*\)$/.test(words.at(-1)!.text) ? words.at(-1)!.text.trim() : "";
            const body = (aside ? words.slice(0, -1) : words).map((x) => x.text).join("").trim();
            if (!tone) return body ? <li key={i} className="truncate pl-[21px] text-[12px] text-ink3">{body}</li> : null;
            return (
              <li key={i} className="flex min-w-0 items-baseline gap-2">
                <Box tone={tone} />
                <span className={`min-w-0 truncate ${l.done ? "text-ink3 line-through decoration-ink3/60" : tone === "work" ? "font-semibold text-ink" : "text-ink"}`}>{body}</span>
                {aside && <span className="min-w-0 flex-1 basis-0 truncate text-[12px] text-ink3">{aside}</span>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
