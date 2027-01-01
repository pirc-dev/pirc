// A new agent's own screen from the moment its computer accepts the launch
// until its session connects, in a chat's place: the agent starting, with
// the seconds counted; a question it stops at before it can connect, its
// numbered choices as buttons (startmenu.ts), or its terminal to answer
// by hand; or that it closed first. Once its session announces the
// launch's ID, the chat opens in this screen's place, after taking up
// the conversation it was started to resume. What the terminal shows is a
// program's output, untrusted: plain text only.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { agentInfo } from "@pirc/protocol/agents";

import type { SessionView } from "../../core/view.ts";
import { AgentMark, agentText, agentTile } from "./agents.tsx";
import { hostOf } from "./beside.ts";
import { Icon } from "./icons.tsx";
import { LaunchSheet } from "./Launch.tsx";
import { afterLayers, useLayer } from "./layer.ts";
import { live } from "./live.ts";
import { PendingKeys } from "./PendingLaunch.tsx";
import { SideToggle } from "./SideToggle.tsx";
import { askedOf, keysFor } from "./startmenu.ts";
import { reported, startsStore } from "./starts.ts";

const WAITING = 1;
const ENDED = 2;
// After this long without connecting, it says so.
const SLOW_MS = 45_000;

export function Starting(p: { launchId: string; sessions: SessionView[]; launchers: SessionView[]; back: () => void; wide: boolean; open: (id: string) => void }) {
  const mine = useSyncExternalStore(startsStore.subscribe, () => startsStore.get(p.launchId));
  const all = [...p.sessions, ...p.launchers];
  const told = reported(all, p.launchId);
  const l = told?.launch;
  const via = told?.via ?? all.find((x) => x.id === mine?.via);
  const started = p.sessions.find((x) => x.launchId === p.launchId);
  const agent = l?.agent || mine?.agent || "";
  const name = via?.sessionModel?.agentsHere.find((a) => a.id === agent)?.name || mine?.agentName || agentInfo(agent)?.name || agent || "The agent";
  const folder = l?.folder || mine?.folder || "";
  const title = l?.name || mine?.name || folder.split("/").filter(Boolean).pop() || name;
  const where = mine?.where || (via ? hostOf(via) : "");
  const since = mine?.at ?? l?.openedAt ?? Date.now();
  const now = useTick();
  const [failed, setFailed] = useState("");
  const [terminal, setTerminal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");
  const [again, setAgain] = useState(false);
  const layer = useLayer(again, () => setAgain(false));
  const opened = useRef(false);

  // Connected: its name, the conversation it takes up, then its chat here.
  useEffect(() => {
    if (!started || opened.current) return;
    opened.current = true;
    const id = started.id;
    const done = () => {
      startsStore.remove(p.launchId);
      p.open(id);
    };
    const was = mine?.resume;
    if (!was) {
      if (mine?.name) void live.command(id, "rename", { name: mine.name }).catch(() => {});
      return done();
    }
    void (async () => {
      try {
        const r = await live.command(id, "past", { allFolders: true });
        if (!r.ok) return setFailed(r.message);
        const saved = r.result.kind === "pastSessions" ? r.result.sessions.find((x) => x.sessionId === was.sessionId) : undefined;
        if (!saved) return setFailed(`${was.agentName} has no saved session by its ID`);
        const back = await live.command(id, "resume", { path: saved.path });
        if (!back.ok) return setFailed(back.message);
        done();
      } catch (e) {
        setFailed((e as Error).message);
      }
    })();
    // Once, when it connects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started]);

  // Keys for the launch's pane, one request each, in order.
  const keys = async (list: number[]) => {
    if (!via || !l) return;
    setBusy(true);
    setSaid("");
    for (const key of list) {
      const r = await live.computer(via.id, { answerLaunch: { launchId: l.launchId, key } }).catch((e: Error) => ({ ok: false as const, message: e.message }));
      if (!r.ok) {
        setSaid(r.message ? r.message.charAt(0).toUpperCase() + r.message.slice(1) : "Not sent");
        break;
      }
    }
    setBusy(false);
  };
  const forget = async () => {
    startsStore.remove(p.launchId);
    if (via && l) await live.computer(via.id, { forgetLaunch: { launchId: l.launchId } }).catch(() => {});
    p.back();
  };

  const waiting = !l || l.state === WAITING;
  const asked = l && waiting && l.screen && !l.why ? askedOf(l.screen) : undefined;
  const state = started
    ? (failed ? "Connected" : mine?.resume ? "Resuming" : "Connected")
    : !waiting
      ? (l!.state === ENDED ? "Closed" : "Not connected")
      : asked
        ? "Asking you"
        : "Starting";
  const seconds = Math.max(0, Math.round((now - since) / 1000));
  const mark = (
    <span style={agentTile(agent).style} className={`${agentTile(agent).className} mx-auto mb-3 grid size-11 place-items-center rounded-[11px]`}>
      <AgentMark agent={agent || "pi"} className="size-6" />
    </span>
  );
  const place = (
    <p className="mt-1 text-[13.5px] text-ink2">
      {folder && <code className="font-mono text-[12.5px] text-ink">{folder}</code>}
      {folder && where && " · "}
      {where}
    </p>
  );
  const link = "min-h-11 px-2 text-[14.5px] font-semibold text-accent";
  const choice = "flex w-full flex-col items-start rounded-[14px] bg-wash px-4 py-3 text-left text-[15.5px] text-ink hover:bg-rule/60 disabled:opacity-50";

  let body: React.ReactNode;
  if (started) {
    body = (
      <div className="m-auto text-center">
        {mark}
        <h2 className="text-[19px] font-semibold">{failed ? `${name} is open` : `${name} connected`}</h2>
        {place}
        {failed
          ? <>
            <p className="mt-3 text-[14px] text-block" role="alert">This conversation was not resumed in it: {failed}. Resume, in its actions, picks it up.</p>
            <button className={`${link} mt-2`} onClick={() => p.open(started.id)}>Open its chat</button>
          </>
          : <p className="mt-4 text-[14px] text-ink2"><Spinner />Resuming the conversation…</p>}
      </div>
    );
  } else if (!waiting) {
    body = (
      <div className="m-auto w-full max-w-[34rem] text-center">
        {mark}
        <h2 className="text-[19px] font-semibold">{l!.state === ENDED ? `${name} closed before it connected` : `${name} did not connect within 15 minutes`}</h2>
        {place}
        {l!.screen && <pre aria-label={`${name}'s terminal`} className="mt-4 max-h-[40vh] overflow-auto rounded-xl bg-wash px-3 py-2 text-left font-mono text-[12px] leading-[1.4] whitespace-pre-wrap text-ink">{l!.screen}</pre>}
        <div className="mt-3 flex flex-col items-center">
          {via && <button className={link} onClick={() => {
            layer.show();
            setAgain(true);
          }}>Try again</button>}
          <button className="min-h-11 px-2 text-[13.5px] text-ink2" onClick={() => void forget()}>Remove from the list</button>
        </div>
      </div>
    );
  } else if (asked && !terminal) {
    body = (
      <>
        <div className="mx-auto pt-6 text-center">
          <span style={agentTile(agent).style} className={`${agentTile(agent).className} mx-auto mb-2 grid size-9 place-items-center rounded-[9px]`}><AgentMark agent={agent || "pi"} className="size-5" /></span>
          <p className="text-[13.5px] text-ink2">{name} stopped before connecting to PiRC</p>
        </div>
        <section aria-label={`${name} asks before it starts`} className="mx-auto mt-auto w-full max-w-[34rem] rounded-[24px] bg-card px-4 pt-4 pb-3 shadow-[0_-2px_18px_rgb(0_0_0/0.06)]">
          <p className="flex items-center gap-1.5 text-[12px] font-bold tracking-[0.06em] text-block uppercase"><span className="size-2 rounded-full bg-block" />{name} asks before it starts</p>
          {asked.title && <h2 className="mt-2.5 text-[19px] font-semibold">{asked.title}</h2>}
          {asked.text && <p className="mt-1 text-[14px] text-ink">{asked.text}</p>}
          <div className="mt-3 flex flex-col gap-2" role="group" aria-label="Choices">
            {asked.choices.map((c, i) => (
              <button key={i} className={choice} disabled={busy} onClick={() => void keys(keysFor(asked, i))}>
                <span>{c.label}</span>
                {c.note && <span className="text-[12.5px] text-ink2">{c.note}</span>}
              </button>
            ))}
          </div>
          {said && <p className="pt-2 text-[13.5px] text-block" role="alert">{said}</p>}
          <div className="mt-1 flex justify-between">
            <button className={link} onClick={() => setTerminal(true)}>Show its terminal</button>
          </div>
        </section>
      </>
    );
  } else if (l?.screen && !l.why) {
    body = (
      <section aria-label={`${name} has not connected yet`} className="mx-auto mt-auto w-full max-w-[40rem] rounded-[24px] bg-card px-4 pt-4 pb-3 shadow-[0_-2px_18px_rgb(0_0_0/0.06)]">
        <p className="text-[12px] font-bold tracking-[0.06em] text-ink2 uppercase">{name} has not connected yet</p>
        <p className="mt-2 text-[14px] text-ink">{terminal ? "Its terminal:" : "If it is asking something, answer it here. Its terminal shows:"}</p>
        <pre aria-label={`${name}'s terminal`} className="mt-2 max-h-[45vh] overflow-auto rounded-xl bg-wash px-3 py-2 font-mono text-[12px] leading-[1.4] whitespace-pre text-ink">{l.screen}</pre>
        {via && <PendingKeys launch={l} via={via} />}
        {terminal && <button className={link} onClick={() => setTerminal(false)}>Back to the choices</button>}
      </section>
    );
  } else {
    body = (
      <div className="m-auto text-center">
        {mark}
        <h2 className="text-[19px] font-semibold">Starting {name}</h2>
        {place}
        <p className="mt-4 text-[14px] text-ink2" aria-live="polite"><Spinner />Waiting for {name} to connect · {seconds}s</p>
        <p className="mt-1 text-[12.5px] text-ink3">{l?.why || (now - since > SLOW_MS ? `Longer than usual. It shows in the list once it connects.` : "Usually a few seconds")}</p>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col bg-paper">
      <header className={`flex-none ${p.wide ? "border-b border-rule bg-card" : "pt-1 pb-2.5"}`}>
        {p.wide
          ? (
            <div className="flex min-h-12 items-center gap-2 pr-3 pl-1">
              <SideToggle />
              <span {...agentText(agent, "text-ink2", "ml-1 flex-none")}><AgentMark agent={agent || "pi"} className="size-3.5" /></span>
              <h1 className="min-w-0 truncate text-[15px] font-semibold tracking-[-0.01em]">{title}</h1>
              <span className={`text-[12.5px] ${state === "Asking you" ? "font-semibold text-block" : "text-ink3"}`}>{state}</span>
            </div>
          )
          : (
            <div className="flex items-center gap-2.5 px-3">
              <button className="grid size-11 flex-none place-items-center rounded-full bg-card text-ink shadow-[0_2px_12px_rgb(20_20_40/0.12)]" onClick={p.back} aria-label="Sessions">
                <Icon name="back" className="size-5" />
              </button>
              <div className="flex min-w-0 flex-1 justify-center">
                <div className="flex max-w-full min-w-0 flex-col items-center rounded-[22px] bg-card px-4 pt-1 pb-1.5 text-center leading-tight shadow-[0_2px_12px_rgb(20_20_40/0.08)]">
                  <h1 className="max-w-full truncate text-[15px] font-semibold tracking-[-0.015em]">{title}</h1>
                  <p className={`text-[11.5px] ${state === "Asking you" ? "font-semibold text-block" : "text-ink3"}`}>{name} · {state}</p>
                </div>
              </div>
              <span className="size-11 flex-none" />
            </div>
          )}
      </header>
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 pb-3">{body}</div>
      {waiting && !started && (
        <div className="flex-none px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="mx-auto max-w-[40rem] rounded-[22px] bg-card px-4 py-3 text-[15px] text-ink3 opacity-60" aria-hidden="true">{name} is starting…</div>
        </div>
      )}
      {again && via && <LaunchSheet beside={via} cwd={folder || undefined} close={layer.close} open={(id) => afterLayers(() => p.open(id))} />}
    </div>
  );
}

function Spinner() {
  return <span className="mr-1.5 inline-block size-3.5 animate-spin rounded-full border-2 border-rule border-t-accent align-[-2px]" aria-hidden="true" />;
}

// The time now, once a second.
function useTick(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}
