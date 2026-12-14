// Restarting a session's agent, and moving it to another Rex session, tmux
// session or herdr workspace (computer.proto: Restart, Move, ListGroups):
// what the computer's pircd does to the terminal the agent runs in. A
// restart, or a move that starts the agent again, answers with a launch's
// ID; the chat opens the new session once it announces it.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import type { SessionView } from "../../core/view.ts";
import { agentName } from "./agents.tsx";
import { afterLayers } from "./layer.ts";
import { live } from "./live.ts";
import { Answers, Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";

// How long a restarted agent has to connect again.
const CONNECT_MS = 45_000;

interface Group {
  id: string;
  kind: string;
  name: string;
  number?: number;
}

const KINDS: Record<string, string> = { rex: "Rex", tmux: "tmux", herdr: "herdr" };

type State = { kind: "idle" } | { kind: "working"; launchId?: string } | { kind: "failed"; message: string };

// Follows a launch's ID to the session that announces it, and opens it.
function useFollow(state: State, setState: (s: State) => void, close: () => void, open: (id: string) => void, agent: string) {
  const { sessions } = useSyncExternalStore(live.subscribe, live.getState);
  const launchId = state.kind === "working" ? state.launchId : undefined;
  const started = launchId ? sessions.find((x) => x.launchId === launchId) : undefined;
  const opened = useRef(false);
  useEffect(() => {
    if (!started || opened.current) return;
    opened.current = true;
    close();
    afterLayers(() => open(started.id));
  }, [started, close, open]);
  useEffect(() => {
    if (!launchId) return;
    const t = setTimeout(() => setState({ kind: "failed", message: `${agent} was started again but has not connected yet; it shows in the list once it does.` }), CONNECT_MS);
    return () => clearTimeout(t);
  }, [launchId, setState, agent]);
}

const said = "font-read text-[17px] leading-relaxed text-ink2 cards:text-[15.5px] cockpit:text-[15px]";

export function RestartSheet(p: { session: SessionView; close: () => void; back: () => void; open: (id: string) => void }) {
  const s = p.session;
  const agent = agentName(s);
  const [state, setState] = useState<State>({ kind: "idle" });
  useFollow(state, setState, p.close, p.open, agent);
  const go = async () => {
    setState({ kind: "working" });
    const r = await live.computer(s.id, { restart: {} }).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
    if (!r.ok) return setState({ kind: "failed", message: r.message });
    setState({ kind: "working", launchId: (r.reply as { launched?: { launchId?: string } }).launched?.launchId ?? "" });
  };
  return (
    <Sheet key="restart" title={`Restart ${agent}?`} close={p.close}>
      <div className="flex flex-col gap-3.5 px-5">
        <p className={said}>
          PiRC stops this {agent} and starts it again on the same session, in its terminal: typed into the shell it ran from, or in its place. A turn under way stops.
        </p>
        {state.kind === "working" && <p className="text-[14px] text-ink2">Restarting…</p>}
        {state.kind === "failed" && <p className="text-[14px] text-block" role="alert">{state.message}</p>}
        <Answers cancel={p.back} label="Restart" disabled={state.kind === "working"} go={() => void go()} />
      </div>
    </Sheet>
  );
}

export function MoveSheet(p: { session: SessionView; close: () => void; back: () => void; open: (id: string) => void; say: (s: string) => void }) {
  const s = p.session;
  const agent = agentName(s);
  const [groups, setGroups] = useState<Group[] | { error: string }>();
  const [state, setState] = useState<State>({ kind: "idle" });
  useFollow(state, setState, p.close, p.open, agent);
  useEffect(() => {
    let current = true;
    live.computer(s.id, { groups: {} }).then(
      (r) => current && setGroups(r.ok ? ((r.reply as { groups?: { groups?: Group[] } }).groups?.groups ?? []) : { error: r.message }),
      (e: Error) => current && setGroups({ error: e.message }),
    );
    return () => {
      current = false;
    };
  }, [s.id]);
  const here = (g: Group) => g.kind === s.place?.kind && g.name === s.place?.group;
  const go = async (g: Group) => {
    setState({ kind: "working" });
    const r = await live.computer(s.id, { move: { group: g.id } }).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
    if (!r.ok) return setState({ kind: "failed", message: r.message });
    const launchId = (r.reply as { launched?: { launchId?: string } }).launched?.launchId ?? "";
    if (launchId) return setState({ kind: "working", launchId });
    p.close();
    p.say(`Moved to ${KINDS[g.kind] ?? g.kind} ${g.name}`);
  };
  const list = Array.isArray(groups) ? groups : [];
  const kinds = [...new Set(list.map((g) => g.kind))];
  return (
    <Sheet key="move" title="Move to" sub={`Another session for this ${agent}'s terminal. Where it cannot go running (another multiplexer, a Rex tab it shares), it stops and starts again there on the same session.`} done="Back" close={p.back}>
      {groups === undefined && <p className="px-5 text-[14.5px] text-ink2 cards:px-3.5">Listing…</p>}
      {groups && !Array.isArray(groups) && <p className="px-5 text-[14.5px] text-block cards:px-3.5" role="alert">{groups.error}</p>}
      {Array.isArray(groups) && !groups.length && <p className="px-5 text-[14.5px] text-ink2 cards:px-3.5">No other session to move to.</p>}
      {state.kind === "working" && <p className="px-5 pb-2 text-[14px] text-ink2 cards:px-3.5">Moving…</p>}
      {state.kind === "failed" && <p className="px-5 pb-2 text-[14px] text-block cards:px-3.5" role="alert">{state.message}</p>}
      {kinds.map((k) => (
        <SheetGroup key={k}>
          <p className="px-5 pt-3 pb-1.5 text-[12.5px] font-medium tracking-[0.03em] text-ink2 uppercase cards:px-3.5 cockpit:font-mono cockpit:normal-case">{KINDS[k] ?? k}</p>
          {list.filter((g) => g.kind === k).map((g) => (
            <SheetRow key={g.id} label={g.name || `${KINDS[k] ?? k} ${g.number ?? ""}`} sub={here(g) ? "Here now" : undefined} disabled={here(g) || state.kind === "working"} onClick={() => void go(g)} />
          ))}
        </SheetGroup>
      ))}
    </Sheet>
  );
}
