// Opening a new pi beside a running one, in its group (a tmux or Rex
// session, a herdr workspace: docs/design.md, section 4), or through a
// computer's launcher. The sheet asks its name first: the session's name
// in the list, given once it connects, and its window's or tab's; then
// shows its folder and, when there is a choice, where it opens, each on
// one line with Change. Change opens the folder search: the five folders
// the computer used last, every one its sessions have used as one types,
// or a path of one's own, checked there; or the places to open it,
// by computer, each saying how in its own words. Start opens the new pi;
// once it connects, its chat opens.
// For an ended session (resume), the new pi opens in its folder and, once
// it connects, resumes its conversation (pi's /resume) before its chat
// opens: one step for what was New agent, then Resume in its actions.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SessionView } from "../../core/view.ts";
import { afterLayers } from "./layer.ts";
import { live } from "./live.ts";
import { agentName, agentOf } from "./agents.tsx";
import { Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";
import { hostOf } from "./beside.ts";
import { rank } from "../../core/fuzzy.ts";
import { noFill } from "./fill.ts";
import { PendingLaunchCard, pendingFor } from "./PendingLaunch.tsx";

export { besideEnded, launchable } from "./beside.ts";

// How long a new pi has to connect before the sheet stops waiting for it.
const CONNECT_MS = 45_000;

// Where a new pi beside s opens, as the sheet says it; through a machine's
// launcher, the machine and how ("laptop · new tmux window").
export function besideWhere(s: SessionView): string {
  if (s.startsAgents) return `${hostOf(s)} · ${s.launcherLabel || s.launcher || "a new agent"}`;
  return s.place?.group ? `${hostOf(s)} › ${s.place.group}` : hostOf(s);
}

// "no such folder: /x" as the sheet says it.
const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// The line under a place: what the new agent opens as, by the terminal
// its group is in ("A new window in tmux session work", "A new tab in
// herdr workspace ci", "A new tab in Rex session main"), or as the
// launcher says it opens one.
const TERMINALS: Record<string, string> = { tmux: "tmux", herdr: "herdr", rex: "Rex", zellij: "zellij", cmux: "cmux" };
export function placeSub(s: SessionView): string | undefined {
  if (s.startsAgents) return s.launcherDescription ? sentence(s.launcherDescription) : undefined;
  const kind = s.place?.kind ?? "";
  const group = s.place?.group;
  if (!group) return `Beside ${nameOf(s)}`;
  if (kind === "herdr") return `A new tab in herdr workspace ${group}`;
  if (kind === "rex") return `A new tab in Rex session ${group}`;
  if (kind === "zellij") return `A new tab in zellij session ${group}`;
  if (kind === "cmux") return `A new tab in cmux workspace ${group}`;
  return `A new window in ${TERMINALS[kind] ?? kind} session ${group}`.replace(" ", " ");
}

// The pi a new one opens beside, as the sheet names it: its window, else
// its folder's last part.
const nameOf = (s: SessionView) => s.place?.window || folderName(s.cwd) || s.cwd;

// The window name a folder gives: its last part ("" for ~ or /, which
// leaves it to the multiplexer).
export function folderName(cwd: string): string {
  const last = cwd.replace(/\/+$/, "").split("/").pop() ?? "";
  return last === "~" ? "" : last;
}

const field = "min-w-0 flex-1 text-[15px] text-ink outline-none placeholder:text-ink3 touch:text-base! min-h-11 rounded-xl border border-rule bg-card px-3.5 py-0 focus:border-accent";

// [cwd]: an ended session's folder, chosen at first, for a new pi in its
// place. [resume]: the ended session, whose conversation the new pi takes
// up; its folder then is the one. [places]: from a list, the pis it may open beside instead
// (launchPlaces), one to each tmux session or herdr workspace; the sheet
// says which, and the machines where none can ([unable]).
export function LaunchSheet(p: { beside: SessionView; places?: SessionView[]; unable?: string[]; why?: Record<string, string>; cwd?: string; resume?: SessionView; close: () => void; open: (id: string) => void }) {
  const [s, setS] = useState(p.beside);
  const choosing = (p.places?.length ?? 0) > 1;
  const { sessions } = useSyncExternalStore(live.subscribe, live.getState);
  const [past, setPast] = useState<string[]>([]);
  // The sheet's view: its main one, or Change's folder or place.
  const [view, setView] = useState<"main" | "folder" | "where">("main");
  // The folder search's words, or a path typed into it.
  const [query, setQuery] = useState("");
  // The machine's saved sessions have been asked for and answered (or not).
  const [listed, setListed] = useState(false);
  // The folder chosen from the list; one typed in wins while there is one.
  // Through a launcher, which has no folder of its own, the machine's most
  // recent once they come.
  const [chosen, setChosen] = useState(p.cwd ?? (p.beside.startsAgents ? "" : p.beside.cwd));
  const [name, setName] = useState("");
  // The agent to start, on a computer that speaks the session model: any
  // of those it has; else the one beside.
  // A computer's own entry (startsAgents) has no session model: its
  // agents are those any session of the same computer lists.
  const agents = [s, ...sessions].find((x) => x.sessionModel?.agentsHere.length && x.hostLabel === s.hostLabel && x.hostname === s.hostname)?.sessionModel?.agentsHere ?? [];
  // A resume starts the ended session's own agent; else the one beside,
  // or the first the computer can start.
  const [picked, setAgent] = useState(p.resume ? agentOf(p.resume) : s.startsAgents ? "pi" : agentOf(s));
  const agent = p.resume || agents.some((a) => a.id === picked && a.launch) ? picked : agents.find((a) => a.launch)?.id ?? picked;
  const chosenAgent = agents.find((a) => a.id === agent);
  // Whether to ask the computer for the saved sessions of the agent to
  // start: on its own entry, unless it says it lists none of them.
  const lists = s.startsAgents === true && chosenAgent?.pastSessions !== false;
  // The agent whose saved sessions are asked for: the one to start, or pi,
  // as the sheet shows, where the computer lists none of its agents.
  const pastAgent = agents.length ? agent : "pi";
  const [state, setState] = useState<{ kind: "choosing" } | { kind: "starting"; requestId: string; cwd: string } | { kind: "resuming" } | { kind: "failed"; message: string }>({ kind: "choosing" });
  const opened = useRef(false);

  // The folders of the host's sessions, live, then saved, newest first.
  // A computer's own entry runs no agent to ask: the computer lists the
  // saved sessions of the agent to start, running or not.
  useEffect(() => {
    let current = true;
    setPast([]);
    setListed(false);
    const done = (cwds: string[]) => {
      if (!current) return;
      setPast(cwds);
      setChosen((c) => c || cwds[0] || "");
    };
    // Through today's protocol: a computer without the session model's
    // link answers it as a launcher, from the saved sessions.
    const byCommand = () =>
      live.command(s.id, "past", { allFolders: true }).then((r) => {
        if (r.ok && r.result.kind === "pastSessions") done(r.result.sessions.map((x) => x.cwd));
      });
    const asked = lists
      ? live.computer(s.id, { pastSessions: { agent: pastAgent, max: 200 } }).then((r) => {
          const out = r.ok ? (r.reply as { pastSessions?: { sessions?: { folder?: string }[] } }).pastSessions : undefined;
          if (out) return done((out.sessions ?? []).map((x) => x.folder ?? "").filter(Boolean));
          // Refused (no link, or an agent it does not list): today's way.
          if (!r.ok) return byCommand();
        })
      : byCommand();
    asked.then(() => current && setListed(true), () => current && setListed(true));
    return () => {
      current = false;
    };
  }, [s.id, lists, pastAgent]);

  const here = sessions.filter((x) => hostOf(x) === hostOf(s) && x.id !== s.id).map((x) => x.cwd);
  const own = s.startsAgents ? [] : [s.cwd];
  const folders = [...new Set([p.cwd ?? own[0], ...own, ...here, ...past].filter(Boolean))];
  // A path typed into the search, rather than words to find one by.
  const typed = /^\s*[~/]/.test(query) ? query.trim() : "";
  const found = query.trim() ? rank(query.trim(), folders, (f) => f).map((x) => x.item).slice(0, 20) : folders.slice(0, 5);

  // A typed folder, asked of the machine about 300 ms after the last key,
  // as Launch would take it; the last answer kept while the next comes. A
  // pi that cannot be asked leaves it to Launch.
  const checks = s.requests?.includes("check_folder") ?? false;
  const [check, setCheck] = useState<{ path: string; ok?: boolean; message?: string }>();
  useEffect(() => {
    const path = typed;
    if (!path || !checks) return setCheck(undefined);
    setCheck((c) => ({ path, message: c?.message }));
    let current = true;
    const t = setTimeout(() => {
      live.command(s.id, "checkFolder", { path }).then(
        (r) => current && setCheck(r.ok ? { path, ok: true } : { path, ok: false, message: sentence(r.message) }),
        (e: Error) => current && setCheck({ path, ok: false, message: e.message }),
      );
    }, 300);
    return () => {
      current = false;
      clearTimeout(t);
    };
  }, [typed, s.id, checks]);

  // The new pi, once it has connected.
  const started = state.kind === "starting" ? sessions.find((x) => x.launchId === state.requestId) : undefined;
  // The new agent waiting at startup, its terminal shown by the computer.
  const waiting = state.kind === "starting" ? pendingFor(sessions, s, state.requestId) : undefined;
  useEffect(() => {
    if (!started || opened.current) return;
    opened.current = true;
    const id = started.id;
    const open = () => {
      p.close();
      afterLayers(() => p.open(id));
    };
    const was = p.resume;
    // The name asked for, as pi's name for the session (Rename).
    if (!was) {
      if (name.trim()) void live.command(id, "rename", { name: name.trim() }).catch(() => {});
      return open();
    }
    // The ended conversation among the new pi's saved sessions, by pi's
    // ID for it, then resumed there.
    setState({ kind: "resuming" });
    const failed = (why: string) => setState({ kind: "failed", message: `The new agent is open, but this conversation was not resumed in it: ${why}. Resume, in its actions, picks it up.` });
    void (async () => {
      try {
        const r = await live.command(id, "past", { allFolders: true });
        if (!r.ok) return failed(r.message);
        const saved = r.result.kind === "pastSessions" ? r.result.sessions.find((x) => x.sessionId === was.sessionId) : undefined;
        if (!saved) return failed(`${agentName(was)} has no saved session by its ID`);
        const done = await live.command(id, "resume", { path: saved.path });
        if (!done.ok) return failed(done.message);
        open();
      } catch (e) {
        failed((e as Error).message);
      }
    })();
    // Once, when it appears.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [started]);
  useEffect(() => {
    if (state.kind !== "starting" || waiting) return;
    const t = setTimeout(() => setState({ kind: "failed", message: `${chosenAgent?.name || (agents.length ? agentName(s) : "pi")} opened in ${state.cwd} but has not connected yet; it shows in the list once it does.` }), CONNECT_MS);
    return () => clearTimeout(t);
  }, [state, !!waiting]);

  const launch = async (cwd: string) => {
    const requestId = crypto.randomUUID();
    setState({ kind: "starting", requestId, cwd });
    try {
      if (agents.length) {
        // Over the session model: the launch's ID comes back, and the new
        // session announces it.
        // Beside the session chosen, in its group; a computer's own entry
        // names none.
        const r = await live.computer(s.id, { launch: { agent, folder: cwd, name: name.trim() || folderName(cwd), beside: s.startsAgents ? "" : s.id } });
        if (!r.ok) return setState({ kind: "failed", message: r.message });
        const id = (r.reply as { launched?: { launchId?: string } }).launched?.launchId;
        if (id) setState({ kind: "starting", requestId: id, cwd });
        return;
      }
      const r = await live.command(s.id, "launch", { cwd, name: name.trim() || folderName(cwd), requestId });
      if (!r.ok) setState({ kind: "failed", message: r.message });
    } catch (e) {
      setState({ kind: "failed", message: (e as Error).message });
    }
  };

  const cwd = chosen;
  const start = () => {
    if (cwd && state.kind !== "starting") void launch(cwd);
  };
  const say = (text: string, bad = false) => <p className={`pb-3 text-[14.5px] px-3.5 ${bad ? "text-block" : "text-ink2"}`} role={bad ? "alert" : undefined}>{text}</p>;
  const starting = state.kind === "starting" || state.kind === "resuming";
  const change = <span className="flex-none text-[15px] text-accent">Change</span>;
  const label = "pt-3 pb-1.5 text-[12.5px] font-medium tracking-[0.03em] text-ink2 uppercase px-3.5 ";
  const note = "pt-2 text-[13px] text-ink2 px-3.5";
  // Those that cannot start one, and why.
  const unable = (p.unable ?? []).map((h) => ({ host: h, why: p.why?.[h] ?? "nothing there can start one: pi starts agents while it runs in Rex, herdr, zellij, tmux or cmux, or with none running once /pirc launcher has run there; Claude Code, only while one of its sessions is open there" }));

  if (view === "folder") {
    const ok = typed && (!checks || (check?.path === typed && check.ok === true));
    const choose = (f: string) => {
      setChosen(f);
      setQuery("");
      setView("main");
    };
    return (
      <Sheet title="Folder" done="Back" close={() => setView("main")}>
        <div className="pb-1 px-3.5">
          <input {...noFill}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault();
              if (ok) choose(typed);
              else if (!typed && found[0]) choose(found[0]);
            }}
            type="search"
            aria-label="Search folders, or type a path"
            aria-describedby="folder-check"
            placeholder="Search folders, or type a path"
            autoFocus
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className={`${field} w-full`}
          />
        </div>
        {found.length > 0 && <p className={label}>{query.trim() ? `${found.length} of ${folders.length} folders on ${hostOf(s)}` : `Recent on ${hostOf(s)}`}</p>}
        {found.length > 0 && (
          <SheetGroup>
            <div role="radiogroup" aria-label="Folder">
              {found.map((f) => <SheetRow key={f} label={folderName(f) || f} sub={f} checked={f === chosen} onClick={() => choose(f)} />)}
            </div>
          </SheetGroup>
        )}
        {query.trim() && !typed && found.length === 0 && <p className={note}>{`No folder on ${hostOf(s)} matches “${query.trim()}”. A path starting with ~ or / can be any folder there.`}</p>}
        {typed && (
          <>
            <p className={label}>A path of your own</p>
            <SheetGroup>
              <SheetRow label="Use this folder" sub={typed} disabled={!ok} onClick={() => choose(typed)} />
            </SheetGroup>
            <p id="folder-check" className={`${note} ${check?.ok === false ? "text-block" : ""}`} aria-live="polite">
              {!checks ? `Checked on ${hostOf(s)} when the agent starts.` : check?.path !== typed || check.ok === undefined ? `Checking on ${hostOf(s)}…` : check.ok ? `On ${hostOf(s)}.` : check.message}
            </p>
          </>
        )}
        {!query.trim() && <p className={note}>{`The ones ${hostOf(s)} used last. Type to search every folder its sessions have used, or a path of your own.`}</p>}
      </Sheet>
    );
  }

  if (view === "where") {
    const hosts = [...new Set(p.places!.map(hostOf))];
    return (
      <Sheet title="Opens in" done="Back" close={() => setView("main")}>
        {hosts.map((h) => (
          <div key={h}>
            <p className={label}>{h}</p>
            <SheetGroup>
              <div role="radiogroup" aria-label={`Places on ${h}`}>
                {p.places!.filter((x) => hostOf(x) === h).map((x) => <SheetRow key={x.id} label={x.startsAgents ? "On its own" : x.place?.group || h} sub={placeSub(x)} checked={x.id === s.id} onClick={() => {
                  setS(x);
                  setChosen(x.startsAgents ? "" : x.cwd);
                  setView("main");
                }} />)}
              </div>
            </SheetGroup>
          </div>
        ))}
        {unable.map((u) => (
          <div key={u.host}>
            <p className={label}>{u.host}</p>
            <SheetGroup>
              <SheetRow label="Can't start one here" sub={u.why} disabled />
            </SheetGroup>
          </div>
        ))}
      </Sheet>
    );
  }

  return (
    <Sheet title={p.resume ? "Resume in a new agent" : "New agent"} sub={p.resume ? `In ${besideWhere(s)}` : undefined} done="Cancel" close={p.close}>
      {p.resume && !starting && state.kind !== "failed" && say(`A new ${agentName(p.resume)} opens in ${p.resume.cwd} and picks up this conversation.`)}
      {state.kind === "starting" && !waiting && say(`Opening ${chosenAgent?.name || (agents.length ? agentName(s) : "pi")} in ${state.cwd}…`)}
      {waiting && <PendingLaunchCard launch={waiting.launch} via={waiting.via} compact />}
      {state.kind === "resuming" && say("Resuming the conversation…")}
      {state.kind === "failed" && say(state.message, true)}
      <form className="flex flex-col" onSubmit={(e) => {
        e.preventDefault();
        start();
      }}>
        {!p.resume && (
          <label className="flex flex-col gap-1 pb-3 px-3.5">
            <span className="text-[13px] text-ink2">Name</span>
            <input {...noFill}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="What is it for?"
              aria-describedby="name-said"
              autoFocus={matchMedia("(hover: hover)").matches}
              enterKeyHint="go"
              disabled={starting}
              className={field}
            />
            <span id="name-said" className="text-[13px] text-ink2">{"The session's name in the list, and its window's. Empty, the first message names it."}</span>
          </label>
        )}
        {!p.resume && agents.length > 1 && (
          <>
            <p className={label}>Agent</p>
            <SheetGroup>
              <div role="radiogroup" aria-label="Agent">
                {agents.map((a) => (
                  <SheetRow
                    key={a.id}
                    label={a.name || a.id}
                    sub={a.launch ? undefined : `Cannot start here: ${a.why}`}
                    checked={a.id === agent}
                    disabled={starting || !a.launch}
                    onClick={() => setAgent(a.id)}
                  />
                ))}
              </div>
            </SheetGroup>
          </>
        )}
        {/* One agent or none listed: pircd lists the agents that have run
            there and are still installed, and an old one lists none and
            starts pi. */}
        {!p.resume && agents.length <= 1 && (
          <>
            <p className={label}>Agent</p>
            <SheetGroup>
              <p className="py-2 text-base px-4">{agents[0]?.name || "pi"}<small className="mt-px block text-[13px] text-ink2">{`The only agent ${hostOf(s)} offers: it offers each agent that has run there with PiRC and is still installed.`}</small></p>
            </SheetGroup>
          </>
        )}
        {!p.resume && (
          <SheetGroup>
            <SheetRow
              label="Folder"
              value={<><span className="max-w-[55%] truncate font-mono text-[14px] text-ink2">{cwd || (listed ? "None yet" : "…")}</span>{change}</>}
              disabled={starting}
              onClick={() => setView("folder")}
            />
            {/* Where it opens, always; Change only when there is a choice. */}
            {choosing
              ? <SheetRow label={`Opens in ${besideWhere(s)}`} sub={placeSub(s)} value={change} disabled={starting} onClick={() => setView("where")} />
              : <p className="border-t border-rule py-2 text-base px-4">{`Opens in ${besideWhere(s)}`}{placeSub(s) && <small className="mt-px block text-[13px] text-ink2">{placeSub(s)}</small>}</p>}
          </SheetGroup>
        )}
        {!choosing && unable.map((u) => <p key={u.host} className={note}>{`${u.host} cannot start one: ${u.why}.`}</p>)}
        <div className="pt-4 px-3.5">
          <button className="w-full text-[15.5px] font-semibold disabled:opacity-40 h-13 rounded-[14px] bg-brand text-on-brand" disabled={!cwd || starting || (agents.length > 0 && !chosenAgent?.launch)}>{p.resume ? "Resume" : chosenAgent ? `Start ${chosenAgent.name || chosenAgent.id}` : agents.length === 0 ? "Start pi" : "Start agent"}</button>
        </div>
      </form>
    </Sheet>
  );
}
