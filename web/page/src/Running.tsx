// What runs beside a session on the session model (core/model.ts), above
// its box: its children, the subagents, teammates, background shells and
// tasks it started, each with Stop and a message where the agent takes
// them; and the messages queued for it from other devices or the
// computer, each to change, take back or send now where the agent allows.
// Messages queued from this device show already as its own pending ones.
// And a line for a question that closed other than by this device's answer,
// and the notices the agent keeps beside the conversation, current ones only.
import { useState } from "react";

import type { ChildView, SessionModel } from "../../core/model.ts";
import type { SessionView } from "../../core/view.ts";
import { agentName, useAgentName } from "./agents.tsx";
import { useNow } from "./time.ts";
import { live } from "./live.ts";

const KIND = ["", "Subagent", "Teammate", "Background shell", "Background task", "Monitor"];
// A child's state (session.proto, State): working, waiting, compacting
// and starting are under way; idle has ended, as its stop reason says.
const live_ = (c: ChildView) => c.status >= 2 && c.status <= 5;
const failed = (c: ChildView) => c.status === 1 && c.stopReason === 3;
const said = (c: ChildView) => (c.status === 3 ? "waiting" : live_(c) ? "running" : failed(c) ? "failed" : c.stopReason === 2 ? "stopped" : "done");

// Whether a detail says more than the title: not when the title is it, or
// the start of it.
const more = (detail: string, title: string) => !!detail && !detail.startsWith(title.replace(/…$/, ""));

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
  const children = m.children.filter((c) => !c.parentId && (live_(c) || failed(c)));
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
      {children.length > 0 && <Children session={p.session} model={m} children={children} said={setProblem} />}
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

function Children(p: { session: SessionView; model: SessionModel; children: ChildView[]; said: (t: string) => void }) {
  const running = p.children.filter(live_).length;
  return (
    <Panel title="Running beside it" count={`${running} running`}>
      {p.children.map((c) => <Child key={c.id} session={p.session} child={c} said={p.said} />)}
    </Panel>
  );
}

function Child(p: { session: SessionView; child: ChildView; said: (t: string) => void }) {
  const c = p.child;
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  // What it is and how it stands first, so a long command after it never
  // hides them; the detail only when it says more than the title.
  const what = [KIND[c.kind] ?? "", c.model, said(c), more(c.detail, c.title) ? c.detail : ""].filter(Boolean).join(" · ");
  return (
    <li className="flex flex-col gap-1.5 border-t border-rule px-3 py-2 first:border-t-0">
      <div className="flex items-center gap-2">
        <span className={`size-2 flex-none rounded-full ${failed(c) ? "bg-block" : c.status === 3 ? "bg-attn" : "bg-work"}`} aria-hidden="true" />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13.5px] font-medium text-ink">{c.title || KIND[c.kind]}</span>
          <span className="block truncate text-[12px] text-ink3">{what}</span>
        </span>
        {c.canMessage && live_(c) && <button className="hit relative rounded-full px-2.5 py-1 text-[12.5px] text-ink2 ring-1 ring-rule ring-inset hover:text-ink" aria-expanded={writing} onClick={() => setWriting(!writing)}>Message</button>}
        {c.canStop && live_(c) && <button className="hit relative rounded-full px-2.5 py-1 text-[12.5px] text-block ring-1 ring-block/40 ring-inset" aria-label={`Stop ${c.title}`} onClick={() => void send(p.session, { child: { childId: c.id, change: 1 } }, p.said)}>Stop</button>}
      </div>
      {writing && (
        <form className="flex gap-1.5" onSubmit={(e) => {
          e.preventDefault();
          if (!text.trim()) return;
          void send(p.session, { child: { childId: c.id, change: 2, text } }, p.said);
          setText("");
          setWriting(false);
        }}>
          <input autoFocus value={text} onChange={(e) => setText(e.target.value)} aria-label={`Message to ${c.title}`} placeholder={`To ${c.title || "it"}`} className="min-w-0 flex-1 rounded-lg bg-wash px-2.5 py-1.5 text-[13.5px] outline-none" />
          <button className="rounded-lg bg-ink px-3 text-[13px] font-semibold text-paper disabled:opacity-40" disabled={!text.trim()}>Send</button>
        </form>
      )}
    </li>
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
                <input autoFocus value={text} onChange={(ev) => setText(ev.target.value)} aria-label="Queued message" className="min-w-0 flex-1 rounded-lg bg-wash px-2.5 py-1.5 text-[13.5px] outline-none" />
                <button className="rounded-lg bg-ink px-3 text-[13px] font-semibold text-paper disabled:opacity-40" disabled={!text.trim()}>Save</button>
                <button type="button" className="px-2 text-[13px] text-ink2" onClick={() => setEditing(undefined)}>Cancel</button>
              </form>
            )
            : (
              <div className="flex items-center gap-2">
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
