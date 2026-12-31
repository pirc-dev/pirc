// What runs beside a session on the session model (core/model.ts), above
// its box: one line for the background tasks its agent started (the
// subagents, teammates, background shells, tasks and monitors), which opens
// a sheet of them, each named readably, with what it is and how it stands,
// its full text, Stop and a message where the agent takes them; and the
// messages queued for it from other devices or the computer, each to
// change, take back or send now where the agent allows. Messages queued
// from this device show already as its own pending ones. And a line for a
// question that closed other than by this device's answer, and the notices
// of a host that does not say when they were shown (the rest are in the
// chat).
import { createContext, useContext, useState } from "react";

import type { ChildView, SessionModel } from "../../core/model.ts";
import type { SessionView } from "../../core/view.ts";
import { agentName, useAgentName } from "./agents.tsx";
import { useNow } from "./time.ts";
import { afterLayers, useLayer } from "./layer.ts";
import { live } from "./live.ts";
import { Sheet } from "./Sheet.tsx";
import { childState, failed, foldWords, kindOf, running, taskName, tasksLine, taskStatus, unfolded } from "./tasks.ts";
import { noFill } from "./fill.ts";


// Opens a child's own chat, where the page can show one: its subagents with
// a log of their own then open as chats rather than taking a message here.
export const OpenChild = createContext<((childId: string) => void) | undefined>(undefined);

// The open session's children, for what names them (a notice that they
// ended).
export const Children = createContext<ChildView[]>([]);

// Whether a task opens as a chat of its own.
export const opens = (c: ChildView, open: unknown) => Boolean(open) && c.hasEntries && (c.kind === 1 || c.kind === 2);

// Commands on their way, so that a second tap does not send one again
// under a new key.
const sending = new Set<string>();

async function send(s: SessionView, command: Record<string, unknown>, said: (t: string) => void) {
  const k = `${s.id} ${JSON.stringify(command)}`;
  if (sending.has(k)) return;
  sending.add(k);
  const r = await live.model(s.id, command).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
  sending.delete(k);
  if (!r.ok) said(r.message);
}

export function Running(p: { session: SessionView }) {
  const m = p.session.sessionModel;
  const [problem, setProblem] = useState<string>();
  const now = useNow();
  const [seen, setSeen] = useState<string>();
  if (!m) return null;
  // The latest request closed other than by this device's answer, for a
  // couple of minutes: answered at the computer, expired, refused.
  const last = m.closed.at(-1);
  const closing = last && !last.mine && last.requestId !== seen && now - last.at < CLOSING_MS ? last : undefined;
  const children = m.children.filter((c) => !c.parentId && (running(c) || failed(c)));
  const queued = m.queue?.entries.filter((e) => !e.mine) ?? [];
  if (!children.length && !queued.length && !closing && !m.notices.length) return null;
  return (
    <div className="flex flex-col gap-1.5">
      {m.notices.map((n) => (
        <div key={n.id} className={`flex flex-col gap-0.5 rounded-[14px] px-3 py-2 text-[13px] ring-1 ring-inset ${n.severity === 3 ? "bg-block-wash text-block ring-block/30" : n.severity === 2 ? "text-attn ring-attn/40" : "text-ink2 ring-rule"}`} role={n.severity === 3 ? "alert" : "status"}>
          {n.title && <span className="font-semibold">{n.title}</span>}
          {n.text && <span className="whitespace-pre-wrap [overflow-wrap:anywhere]">{n.text}</span>}
        </div>
      ))}
      {closing && (
        <p className="flex items-center gap-2 rounded-[14px] bg-wash px-3 py-2 text-[13px] text-ink2" role="status">
          <span className="min-w-0 flex-1">{closedWords(closing, agentName(p.session))}</span>
          <button className="hit relative text-ink3 hover:text-ink" aria-label="Dismiss" onClick={() => setSeen(closing.requestId)}>✕</button>
        </p>
      )}
      {children.length > 0 && <Tasks session={p.session} children={children} all={m.children.filter((c) => !c.parentId)} />}
      {queued.length > 0 && <Queue session={p.session} model={m} said={setProblem} />}
      {problem && <p className="px-1 text-[12.5px] text-block" role="alert">{problem}</p>}
    </div>
  );
}

function Panel(p: { title: string; count: string; children: React.ReactNode }) {
  const [hidden, setHidden] = useState(false);
  return (
    <section className="overflow-hidden rounded-[14px] bg-card ring-1 ring-rule ring-inset" aria-label={p.title}>
      <header className="flex items-center gap-2 px-3 py-2 text-[12.5px]">
        <span className="font-semibold text-ink">{p.title}</span>
        <span className="text-ink3">{p.count}</span>
        <button className="hit relative ml-auto text-ink3 hover:text-ink" aria-expanded={!hidden} onClick={() => setHidden(!hidden)}>{hidden ? "Show" : "Hide"}</button>
      </header>
      {!hidden && <ul className="flex flex-col border-t border-rule">{p.children}</ul>}
    </section>
  );
}

// The line above the box; tapped, the sheet of the tasks.
function Tasks(p: { session: SessionView; children: ChildView[]; all: ChildView[] }) {
  const [open, setOpen] = useState(false);
  const openChild = useContext(OpenChild);
  // Those with chats, finished ones too: running first, then newest first; then the rest.
  const chats = p.all.filter((c) => opens(c, openChild)).reverse().sort((a, b) => Number(running(b)) - Number(running(a)));
  const others = p.children.filter((c) => !opens(c, openChild));
  const ended = chats.filter((c) => !running(c));
  // The ended ones fold behind one line, as beside the chat.
  const [unfold, setUnfold] = useState(unfolded.has(p.session.id));
  const fold = () => {
    if (unfold) unfolded.delete(p.session.id);
    else unfolded.add(p.session.id);
    setUnfold(!unfold);
  };
  const sheet = useLayer(open, () => setOpen(false));
  const row = (c: ChildView) => <ChildRow key={c.id} child={c} open={() => {
    sheet.close();
    afterLayers(() => openChild!(c.id));
  }} />;
  const agent = useAgentName();
  const none = !p.children.some(running);
  return (
    <>
      <button
        className={`flex min-h-9 items-center gap-1.5 self-start px-1 text-[13px] font-medium ${none ? "text-block" : "text-ink2 hover:text-ink"}`}
        aria-haspopup="dialog"
        onClick={() => {
          sheet.show();
          setOpen(true);
        }}
      >
        <svg viewBox="0 0 16 16" className="size-3.5 flex-none fill-none stroke-current stroke-[1.6]" aria-hidden="true">
          {none ? <><circle cx="8" cy="8" r="6.2" /><path d="M8 4.6v4.2M8 11.2v.2" strokeLinecap="round" /></> : <path d="M13.5 6.5A5.6 5.6 0 0 0 3 5M2.5 9.5A5.6 5.6 0 0 0 13 11M3 2.2V5h2.8M13 13.8V11h-2.8" strokeLinecap="round" strokeLinejoin="round" />}
        </svg>
        <span>{tasksLine(p.children)}</span>
        <svg viewBox="0 0 10 10" className="size-2.5 flex-none fill-none stroke-current stroke-[1.4] text-ink3" aria-hidden="true"><path d="M4 2l3 3-3 3" /></svg>
      </button>
      {open && (
        <Sheet title="Background tasks" done="Done" close={sheet.close}>
          <div className="flex flex-col gap-3 px-4 pb-5">
            <p className="px-1 text-[13.5px] leading-snug text-ink2">{agent} started these beside this chat. They keep going between its replies until they end or you stop them.</p>
            {p.children.length === 0 && chats.length === 0 && <p className="px-1 py-3 text-[15px] text-ink3">None now.</p>}
            {chats.length > 0 && (
              <section className="flex flex-col gap-1.5" aria-label="Subagents">
                {others.length > 0 && <h3 className="px-1 text-[12px] font-semibold tracking-[0.04em] text-ink3 uppercase">Subagents</h3>}
                <ul className="flex flex-col overflow-hidden rounded-xl border border-rule bg-sheet-card">
                  {chats.filter(running).map(row)}
                  {ended.length > 0 && (
                    <li className="border-t border-rule first:border-t-0">
                      <button className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-left text-[14px] text-ink2 hover:bg-wash" aria-expanded={unfold} onClick={fold}>
                        <span className="min-w-0 flex-1">{foldWords(ended)}</span>
                        <svg viewBox="0 0 10 10" className={`size-3 flex-none fill-none stroke-current stroke-[1.4] text-ink3 transition-transform ${unfold ? "-rotate-90" : "rotate-90"}`} aria-hidden="true"><path d="M4 2l3 3-3 3" /></svg>
                      </button>
                    </li>
                  )}
                  {unfold && ended.map(row)}
                </ul>
              </section>
            )}
            {others.length > 0 && chats.length > 0 && <h3 className="px-1 pt-1 text-[12px] font-semibold tracking-[0.04em] text-ink3 uppercase">Other tasks</h3>}
            {others.map((c) => <Task key={c.id} session={p.session} child={c} />)}
          </div>
        </Sheet>
      )}
    </>
  );
}

// A task with a chat of its own: its name, what it is and how it stands;
// tapped, its chat.
function ChildRow(p: { child: ChildView; open: () => void }) {
  const c = p.child;
  const now = useNow();
  const state = childState(c, now);
  return (
    <li className="border-t border-rule first:border-t-0">
      <button className="flex min-h-15 w-full items-center gap-3 px-3.5 py-2.5 text-left hover:bg-wash" onClick={p.open}>
        <span className={`size-2 flex-none rounded-full ${state.tone === "run" ? "bg-brand" : state.tone === "bad" ? "bg-block" : "bg-ink3/50"}`} aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="line-clamp-2 text-[15px] font-semibold text-ink [overflow-wrap:anywhere]">{taskName(c)}</span>
          <span className="text-[12.5px] text-ink3">{[kindOf(c), c.model, state.text, c.cost !== undefined ? `$${c.cost.toFixed(2)}` : ""].filter(Boolean).join(" · ")}</span>
        </span>
        <svg viewBox="0 0 10 10" className="size-3 flex-none fill-none stroke-current stroke-[1.4] text-ink3" aria-hidden="true"><path d="M4 2l3 3-3 3" /></svg>
      </button>
    </li>
  );
}

function Task(p: { session: SessionView; child: ChildView }) {
  const c = p.child;
  const now = useNow();
  const [stopping, setStopping] = useState(false);
  const [refused, setRefused] = useState<string>();
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const name = taskName(c);
  // The whole of what it runs or does, when the name is not it.
  const full = c.detail || c.title;
  const stop = () => {
    setStopping(true);
    setRefused(undefined);
    void send(p.session, { child: { childId: c.id, change: 1 } }, (why) => {
      setStopping(false);
      setRefused(why);
    });
  };
  return (
    <section className="flex flex-col gap-1 rounded-xl px-3.5 py-3 border border-rule bg-sheet-card" aria-label={name}>
      <h3 className="line-clamp-2 text-[15px] font-semibold text-ink [overflow-wrap:anywhere]">{name}</h3>
      <p className={`text-[13px] ${failed(c) ? "font-semibold text-block" : "text-ink2"}`}>{stopping && running(c) ? taskStatus(c, now).replace(/ · (running|waiting).*$/, " · stopping") : taskStatus(c, now)}</p>
      {full !== name && <p className="mt-0.5 line-clamp-3 font-mono text-[12px] leading-snug text-ink3 [overflow-wrap:anywhere]">{full}</p>}
      {refused && <p className="text-[13px] text-block" role="alert">Not stopped: {refused}</p>}
      {running(c) && (c.canStop || c.canMessage) && (
        <div className="mt-1.5 flex gap-2">
          {c.canStop && <button className="min-h-9 rounded-full bg-block-wash px-4 text-[13px] font-semibold text-block disabled:text-ink3" disabled={stopping} aria-label={`Stop ${name}`} onClick={stop}>{stopping ? "Stopping…" : "Stop"}</button>}
          {c.canMessage && <button className="min-h-9 rounded-full bg-wash px-4 text-[13px] font-semibold text-ink2 ring-1 ring-rule ring-inset" aria-expanded={writing} onClick={() => setWriting(!writing)}>Message</button>}
        </div>
      )}
      {writing && (
        <form className="mt-1 flex gap-1.5" onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          void send(p.session, { child: { childId: c.id, change: 2, text } }, setRefused);
          setText("");
          setWriting(false);
        }}>
          <input {...noFill} autoFocus value={text} onChange={(e) => setText(e.target.value)} aria-label={`Message to ${name}`} placeholder={`To ${name}`} className="min-w-0 flex-1 rounded-lg bg-wash px-2.5 py-1.5 text-[13.5px] outline-none" />
          <button className="rounded-lg bg-ink px-3 text-[13px] font-semibold text-paper disabled:opacity-40" disabled={!text.trim()}>Send</button>
        </form>
      )}
    </section>
  );
}

function Queue(p: { session: SessionView; model: SessionModel; said: (t: string) => void }) {
  const agent = useAgentName();
  const entries = p.model.queue!.entries.filter((e) => !e.mine);
  const [editing, setEditing] = useState<string>();
  const [text, setText] = useState("");
  // Some agents tell PiRC only how many wait, not all of them.
  const count = `${entries.length} waiting${p.model.queue!.complete ? "" : " or more"}`;
  return (
    <Panel title={`Queued for ${agent}`} count={count}>
      {entries.map((e) => (
        <li key={e.id} className="flex flex-col gap-1.5 border-t border-rule px-3 py-2 first:border-t-0">
          {editing === e.id
            ? (
              <form className="flex gap-1.5" onSubmit={(ev) => {
                ev.preventDefault();
                void send(p.session, { editQueue: { entryId: e.id, change: 1, text } }, p.said);
                setEditing(undefined);
              }}>
                <input {...noFill} autoFocus value={text} onChange={(ev) => setText(ev.target.value)} aria-label="Queued message" className="min-w-0 flex-1 rounded-lg bg-wash px-2.5 py-1.5 text-[13.5px] outline-none" />
                <button className="rounded-lg bg-ink px-3 text-[13px] font-semibold text-paper disabled:opacity-40" disabled={!text.trim()}>Save</button>
                <button type="button" className="px-2 text-[13px] text-ink2" onClick={() => setEditing(undefined)}>Cancel</button>
              </form>
            )
            : (
              <div className="flex items-center gap-4">
                <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{e.text}</span>
                {e.editable && (
                  <>
                    <button className="hit relative text-[12.5px] text-ink2 hover:text-ink" onClick={() => {
                      setText(e.text);
                      setEditing(e.id);
                    }}>Edit</button>
                    <button className="hit relative text-[12.5px] text-ink2 hover:text-ink" onClick={() => void send(p.session, { editQueue: { entryId: e.id, change: 3 } }, p.said)}>Send now</button>
                    <button className="hit relative text-[12.5px] text-block" aria-label={`Take back: ${e.text}`} onClick={() => void send(p.session, { editQueue: { entryId: e.id, change: 2 } }, p.said)}>Take back</button>
                  </>
                )}
              </div>
            )}
        </li>
      ))}
    </Panel>
  );
}

const CLOSING_MS = 2 * 60_000;

// How a request closed, in words (session.proto, RequestClosed.outcome).
function closedWords(c: SessionModel["closed"][number], agent: string): string {
  const what = c.title ? `“${c.title}”` : "Its question";
  switch (c.outcome) {
    case 1: return `${what} was answered on another device`;
    case 2: return `${what} was answered at the computer`;
    case 3: return `${what} expired unanswered`;
    case 4: return `${agent} withdrew ${c.title ? what : "its question"}`;
    case 5: return `${agent} refused the answer to ${what}${c.reason ? `: ${c.reason}` : ""}`;
    case 6: return `${what} was dismissed and the turn stopped`;
    default: return `${what} no longer waits`;
  }
}
