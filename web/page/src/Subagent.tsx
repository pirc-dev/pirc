// A subagent's own chat (the session model's child with a log of its own):
// what its parent asked it, then what it read, ran and said, as a session's
// chat shows them; under a header that names the parent, which it goes
// back to, and how it stands. Its box talks to it while it runs: a
// message it reads after the step it is on. Once it has ended, a line
// says how, as the agent takes nothing more.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ChildView } from "../../core/model.ts";
import type { ChatView, SessionView, UserItem } from "../../core/view.ts";
import { AgentName, agentName } from "./agents.tsx";
import { Items } from "./Chat.tsx";
import { Icon } from "./icons.tsx";
import { boxWords, callOf, childName, childState, endedWords, failed, running, splitLog, stopped } from "./tasks.ts";
import { childLogs, live } from "./live.ts";
import { useNow } from "./time.ts";
import { title } from "./names.ts";

const cap = (t: string) => t[0].toUpperCase() + t.slice(1);

interface Sent { key: number; text: string; refused?: string }

export function SubagentChat(p: {
  parent: SessionView;
  child: ChildView;
  chat: ChatView | undefined;
  wide?: boolean;
  back: () => void;
  // Each resolves with why it was refused, or undefined once taken.
  send: (text: string) => Promise<string | undefined>;
  stop: () => Promise<string | undefined>;
  // Pages in what came before, where the log has more.
  older?: () => void;
}) {
  const c = p.child;
  const now = useNow();
  const name = childName(c);
  const parent = agentName(p.parent);
  const state = childState(c, now);
  const call = callOf(c, name);
  const words = boxWords(c, call);
  const { asked, rest } = useMemo(() => splitLog(p.chat, c.task), [p.chat, c.task]);
  const [text, setText] = useState("");
  const [sent, setSent] = useState<Sent[]>([]);
  const [stopping, setStopping] = useState<string | boolean>(false);
  // A message is read once its log shows it.
  const said = useMemo(() => new Set((p.chat?.items ?? []).filter((x): x is UserItem => x.kind === "user").map((x) => x.text.trim())), [p.chat]);
  useEffect(() => {
    if (sent.some((x) => !x.refused && said.has(x.text.trim()))) setSent((xs) => xs.filter((x) => x.refused || !said.has(x.text.trim())));
  }, [said, sent]);
  const go = async () => {
    const t = text.trim();
    if (!t) return;
    const key = Date.now();
    setSent((xs) => [...xs, { key, text: t }]);
    setText("");
    const why = await p.send(t);
    if (why) setSent((xs) => xs.map((x) => (x.key === key ? { ...x, refused: why } : x)));
  };
  const head = asked && (
    <section className="flex flex-col gap-1 rounded-[14px] bg-card px-3.5 py-2.5 ring-1 ring-rule ring-inset" aria-label={`What ${parent} asked ${name}`}>
      <span className="text-[11.5px] font-semibold tracking-[0.04em] text-ink3 uppercase">{parent} asked {call}</span>
      <p className="font-read text-[15px] leading-snug whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{asked}</p>
    </section>
  );
  const tail = (
    <>
      {sent.map((x) => (
        <div key={x.key} className="flex flex-col items-end gap-1 self-end">
          <div className="max-w-[85%] rounded-[18px] bg-wash px-3.5 py-2 text-[15px] leading-snug whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{x.text}</div>
          <span className={`text-[12px] ${x.refused ? "text-block" : "text-ink3"}`} role={x.refused ? "alert" : undefined}>{x.refused ? `Not sent: ${x.refused}` : running(c) ? `${cap(call)} reads it after its current step` : "Sending"}</span>
        </div>
      ))}
      {!running(c) && (
        <p className="flex items-center gap-2.5 text-[12.5px] text-ink3" role="status">
          <span className="h-px flex-1 bg-rule" />{failed(c) ? `Failed · ${parent} was told` : stopped(c) ? `Stopped · ${parent} was told` : `Finished · its answer went to ${parent}`}<span className="h-px flex-1 bg-rule" />
        </p>
      )}
    </>
  );
  const status = (
    <span className={state.tone === "run" ? "text-brand" : state.tone === "bad" ? "text-block" : "text-ink3"}>{state.text}</span>
  );
  const facts = [c.model, c.cost !== undefined ? `$${c.cost.toFixed(2)}` : ""].filter(Boolean).join(" · ");
  return (
    <AgentName.Provider value={name}>
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <header className={`flex-none ${p.wide ? "border-b border-rule bg-card" : "pt-1 pb-2.5"}`}>
          {p.wide
            ? (
              <div className="flex min-h-12 items-center gap-3 px-3">
                <div className="flex min-w-0 flex-col leading-tight">
                  <button className="self-start text-[12.5px] text-ink2 hover:text-ink" onClick={p.back}>‹ {title(p.parent)}</button>
                  <h1 className="truncate text-[15px] font-semibold">{name}</h1>
                </div>
                <span className="flex-1" />
                <span className="flex-none text-[12.5px] text-ink2">{status}{facts && ` · ${facts}`}</span>
              </div>
            )
            : (
              <div className="flex items-center gap-2.5 px-3">
                <button className="grid size-11 flex-none place-items-center rounded-full bg-card text-ink shadow-[0_2px_12px_rgb(20_20_40/0.12)]" onClick={p.back} aria-label={`Back to ${title(p.parent)}`}>
                  <Icon name="back" className="size-5" />
                </button>
                <div className="flex min-w-0 flex-1 justify-center">
                  <div className="flex max-w-full min-w-0 flex-col items-center rounded-[22px] bg-card px-4 pt-1 pb-1.5 text-center leading-tight shadow-[0_2px_12px_rgb(20_20_40/0.08)]">
                    <span className="max-w-full truncate text-[11.5px] text-ink3">{title(p.parent)} ›</span>
                    <h1 className="max-w-full truncate text-[15px] font-semibold tracking-[-0.015em]">{name}</h1>
                    <span className="max-w-full truncate text-[11.5px] text-ink3">{status}{facts && ` · ${facts}`}</span>
                  </div>
                </div>
                <span className="size-11 flex-none" />
              </div>
            )}
        </header>
        <Items chat={rest} loading={!p.chat} working={running(c)} compacting={false} asking={false} pending={[]} retry={() => {}} edit={() => {}} dismiss={() => {}} top={0} head={head} tail={tail} older={p.older} />
        <div className="flex-none px-3 pt-1 pb-[max(env(safe-area-inset-bottom),12px)]">
          <div className="mx-auto max-w-[40rem]">
            {typeof stopping === "string" && <p className="px-2 pb-1 text-[12.5px] text-block" role="alert">Not stopped: {stopping}</p>}
            {words
              ? (
                <form className="flex items-end gap-2 rounded-[22px] bg-card px-3.5 py-2.5 shadow-[0_2px_12px_rgb(20_20_40/0.08)]" onSubmit={(e) => {
                  e.preventDefault();
                  void go();
                }}>
                  <label className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <textarea value={text} onChange={(e) => setText(e.target.value)} rows={1} placeholder={words.placeholder} aria-describedby="child-hint" className="max-h-40 min-h-7 w-full resize-none bg-transparent text-[16px] leading-snug outline-none placeholder:text-ink3" onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey && p.wide) {
                        e.preventDefault();
                        void go();
                      }
                    }} />
                    <span id="child-hint" className="text-[12px] text-ink3">{words.hint}</span>
                  </label>
                  {text.trim()
                    ? <button className="hit relative grid size-9 flex-none place-items-center rounded-full bg-brand text-lg font-semibold text-on-brand" aria-label={`Send to ${call}`}>↑</button>
                    : running(c) && c.canStop && (
                      <button type="button" className="hit relative grid size-9 flex-none place-items-center rounded-full bg-ink disabled:opacity-40" aria-label={`Stop ${call}`} disabled={stopping === true} onClick={async () => {
                        setStopping(true);
                        setStopping((await p.stop()) ?? false);
                      }}>
                        <span className="size-[11px] rounded-[2px] bg-paper" />
                      </button>
                    )}
                </form>
              )
              : (
                <div className="flex items-center justify-center gap-3 px-2 py-3">
                  <p className="text-center text-[13.5px] text-ink3">{endedWords(c, call, parent)}</p>
                  {running(c) && c.canStop && <button type="button" className="min-h-9 flex-none rounded-full bg-block-wash px-4 text-[13px] font-semibold text-block disabled:opacity-40" disabled={stopping === true} onClick={async () => {
                    setStopping(true);
                    setStopping((await p.stop()) ?? false);
                  }}>Stop</button>}
                </div>
              )}
          </div>
        </div>
      </div>
    </AgentName.Provider>
  );
}

// The live one: its log asked for while open (ChildLogs, live.ts), and let
// go when it closes; what it is sent and Stop go to its session's agent.
export function LiveSubagent(p: { parent: SessionView; childId: string; wide?: boolean; back: () => void }) {
  const logs = childLogs();
  const sid = p.parent.id;
  const child = p.parent.sessionModel?.children.find((c) => c.id === p.childId);
  // Asked for again when it is listed again: a child let go of drops its
  // log, as one does for a moment as it ends.
  const listed = child !== undefined;
  useEffect(() => {
    if (!logs || !listed) return;
    void logs.expand(sid, p.childId, true);
    return () => void logs.expand(sid, p.childId, false);
  }, [logs, sid, p.childId, listed]);
  const held = logs?.chat(sid, p.childId);
  // Its log lost while it is still listed is asked for again, once.
  const had = useRef(false);
  const lost = listed && !held && had.current;
  had.current = held !== undefined;
  useEffect(() => {
    if (lost && logs) void logs.expand(sid, p.childId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lost]);
  // Its leaf changes as the log grows: a new copy then, the same one else.
  const leaf = child?.leaf;
  const chat = useMemo<ChatView | undefined>(() => (held ? { items: held.items, earlier: held.earlier, truncated: false, loading: false } : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [held?.items, held?.earlier, leaf]);
  const paging = useRef(false);
  const older = useCallback(() => {
    if (!logs || paging.current) return;
    paging.current = true;
    void logs.older(sid, p.childId).finally(() => (paging.current = false));
  }, [logs, sid, p.childId]);
  const command = async (change: Record<string, unknown>) => {
    const r = await live.model(sid, { child: { childId: p.childId, ...change } }).catch((e: Error) => ({ ok: false as const, message: e.message }));
    return r.ok ? undefined : r.message;
  };
  if (!child) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-[15px] text-ink2">This subagent is no longer listed.</p>
        <button className="min-h-11 px-3 text-[15px] font-semibold text-accent" onClick={p.back}>Back to {title(p.parent)}</button>
      </div>
    );
  }
  return <SubagentChat parent={p.parent} child={child} chat={chat} wide={p.wide} back={p.back} older={chat?.earlier ? older : undefined} send={(text) => command({ change: 2, text })} stop={() => command({ change: 1 })} />;
}
