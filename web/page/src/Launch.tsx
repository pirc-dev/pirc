// Opening a new pi beside a running one, in its tmux session or herdr
// workspace (docs/design.md, section 4): in that pi's folder, one this
// machine's sessions have used, or one typed in; its window named after
// the folder unless named here. A folder tapped is only chosen (this pi's
// at first); Start opens the new pi. Once it connects, its chat opens.
// For an ended session (resume), the new pi opens in its folder and, once
// it connects, resumes its conversation (pi's /resume) before its chat
// opens: one step for what was New agent, then Resume in its actions.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SessionView } from "../../core/view.ts";
import { afterLayers } from "./layer.ts";
import { live } from "./live.ts";
import { Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";
import { hostOf } from "./beside.ts";

export { besideEnded, launchable } from "./beside.ts";

// How long a new pi has to connect before the sheet stops waiting for it.
const CONNECT_MS = 45_000;

// Where a new pi beside s opens, as the sheet says it; through a machine's
// launcher, the machine and how ("laptop · new tmux window").
export function besideWhere(s: SessionView): string {
  if (s.startsAgents) return `${hostOf(s)} · ${s.launcherLabel || s.launcher || "a new agent"}`;
  return s.place?.group ? `${hostOf(s)} › ${s.place.group}` : hostOf(s);
}

// The line under a place: the pi it opens beside, or how the launcher
// opens it ("a window in tmux session pirc").
const placeSub = (s: SessionView) => (s.startsAgents ? s.launcherDescription || undefined : `Beside ${nameOf(s)}`);

// "no such folder: /x" as the sheet says it.
const sentence = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// The pi a new one opens beside, as the sheet names it: its window, else
// its folder's last part.
const nameOf = (s: SessionView) => s.place?.window || folderName(s.cwd) || s.cwd;

// "a", "a and b", "a, b and c".
const list = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);

// The window name a folder gives: its last part ("" for ~ or /, which
// leaves it to the multiplexer).
export function folderName(cwd: string): string {
  const last = cwd.replace(/\/+$/, "").split("/").pop() ?? "";
  return last === "~" ? "" : last;
}

const field = "min-w-0 flex-1 border-b-[1.5px] border-ink bg-transparent py-2 text-[15px] text-ink outline-none placeholder:text-ink3 cards:min-h-11 cards:rounded-xl cards:border cards:border-rule cards:bg-card cards:px-3.5 cards:py-0 cards:focus:border-accent cockpit:min-h-11 cockpit:rounded-lg cockpit:border cockpit:border-rule cockpit:bg-card cockpit:px-3 cockpit:py-0 cockpit:focus:border-accent touch:text-base!";

// [cwd]: an ended session's folder, chosen at first, for a new pi in its
// place. [resume]: the ended session, whose conversation the new pi takes
// up; its folder then is the one. [places]: from a list, the pis it may open beside instead
// (launchPlaces), one to each tmux session or herdr workspace; the sheet
// says which, and the machines where none can ([unable]).
export function LaunchSheet(p: { beside: SessionView; places?: SessionView[]; unable?: string[]; why?: Record<string, string>; cwd?: string; resume?: SessionView; close: () => void; open: (id: string) => void }) {
  const [s, setS] = useState(p.beside);
  const [picking, setPicking] = useState(false);
  const choosing = (p.places?.length ?? 0) > 1;
  const { sessions } = useSyncExternalStore(live.subscribe, live.getState);
  const [past, setPast] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  // "Other folder…" chosen: the field to type one in.
  const [other, setOther] = useState(false);
  // The machine's saved sessions have been asked for and answered (or not).
  const [listed, setListed] = useState(false);
  // The folder chosen from the list; one typed in wins while there is one.
  // Through a launcher, which has no folder of its own, the machine's most
  // recent once they come.
  const [chosen, setChosen] = useState(p.cwd ?? (p.beside.startsAgents ? "" : p.beside.cwd));
  const [name, setName] = useState("");
  const [state, setState] = useState<{ kind: "choosing" } | { kind: "starting"; requestId: string; cwd: string } | { kind: "resuming" } | { kind: "failed"; message: string }>({ kind: "choosing" });
  const opened = useRef(false);

  // The folders of the host's sessions, live, then saved, newest first.
  useEffect(() => {
    let current = true;
    setPast([]);
    setListed(false);
    live.command(s.id, "past", { allFolders: true }).then((r) => {
      if (current) setListed(true);
      if (!current || !r.ok || r.result.kind !== "pastSessions") return;
      const cwds = r.result.sessions.map((x) => x.cwd);
      setPast(cwds);
      setChosen((c) => c || cwds[0] || "");
    }, () => current && setListed(true));
    return () => {
      current = false;
    };
  }, [s.id]);
  const here = sessions.filter((x) => hostOf(x) === hostOf(s) && x.id !== s.id).map((x) => x.cwd);
  const own = s.startsAgents ? [] : [s.cwd];
  const folders = [...new Set([p.cwd ?? own[0], ...own, ...here, ...past].filter(Boolean))];
  // With no folder to choose (a machine with no saved sessions), the field
  // to type one in is open at once.
  const typing = other || (listed && folders.length === 0);

  // A typed folder, asked of the machine about 300 ms after the last key,
  // as Launch would take it; the last answer kept while the next comes. A
  // pi that cannot be asked leaves it to Launch.
  const checks = s.requests?.includes("check_folder") ?? false;
  const [check, setCheck] = useState<{ path: string; ok?: boolean; message?: string }>();
  useEffect(() => {
    const path = typed.trim() ? typed : "";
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
  useEffect(() => {
    if (!started || opened.current) return;
    opened.current = true;
    const id = started.id;
    const open = () => {
      p.close();
      afterLayers(() => p.open(id));
    };
    const was = p.resume;
    if (!was) return open();
    // The ended conversation among the new pi's saved sessions, by pi's
    // ID for it, then resumed there.
    setState({ kind: "resuming" });
    const failed = (why: string) => setState({ kind: "failed", message: `The new agent is open, but this conversation was not resumed in it: ${why}. Resume, in its actions, picks it up.` });
    void (async () => {
      try {
        const r = await live.command(id, "past", { allFolders: true });
        if (!r.ok) return failed(r.message);
        const saved = r.result.kind === "pastSessions" ? r.result.sessions.find((x) => x.sessionId === was.sessionId) : undefined;
        if (!saved) return failed("pi has no saved session by its ID");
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
    if (state.kind !== "starting") return;
    const t = setTimeout(() => setState({ kind: "failed", message: `pi opened in ${state.cwd} but has not connected yet; it shows in the list once it does.` }), CONNECT_MS);
    return () => clearTimeout(t);
  }, [state]);

  const launch = async (cwd: string) => {
    const requestId = crypto.randomUUID();
    setState({ kind: "starting", requestId, cwd });
    try {
      const r = await live.command(s.id, "launch", { cwd, name: name.trim() || folderName(cwd), requestId });
      if (!r.ok) setState({ kind: "failed", message: r.message });
    } catch (e) {
      setState({ kind: "failed", message: (e as Error).message });
    }
  };

  const cwd = typed.trim() || chosen;
  // A typed folder waits for the machine's answer, and a no.
  const held = Boolean(typed.trim()) && checks && check?.ok !== true;
  const start = () => {
    if (cwd && !held && state.kind !== "starting") void launch(cwd);
  };
  const say = (text: string, bad = false) => <p className={`px-5 pb-3 text-[14.5px] cards:px-3.5 ${bad ? "text-block" : "text-ink2"}`} role={bad ? "alert" : undefined}>{text}</p>;
  const starting = state.kind === "starting" || state.kind === "resuming";
  return (
    <Sheet title={p.resume ? "Resume in a new agent" : "New agent"} sub={p.resume ? `In ${besideWhere(s)}` : p.places ? (choosing ? undefined : s.startsAgents ? `In ${besideWhere(s)}` : `In ${besideWhere(s)}, beside ${nameOf(s)}`) : p.cwd === undefined ? `Beside this one, in ${besideWhere(s)}` : `In ${besideWhere(s)}`} done="Cancel" close={p.close}>
      {p.resume && !starting && state.kind !== "failed" && say(`A new pi opens in ${p.resume.cwd} and picks up this conversation.`)}
      {state.kind === "starting" && say(`Opening pi in ${state.cwd}…`)}
      {state.kind === "resuming" && say("Resuming the conversation…")}
      {state.kind === "failed" && say(state.message, true)}
      {choosing && (
        <SheetGroup>
          {picking
            ? (
              <div role="radiogroup" aria-label="Opens in">
                {p.places!.map((x) => <SheetRow key={x.id} label={besideWhere(x)} sub={placeSub(x)} disabled={starting} checked={x.id === s.id} onClick={() => {
                  setS(x);
                  setChosen(x.startsAgents ? "" : x.cwd);
                  setPicking(false);
                }} />)}
              </div>
            )
            : <SheetRow label={`Opens in ${besideWhere(s)}`} sub={placeSub(s)} disabled={starting} value={<span className="text-[15px] text-accent cockpit:text-link">Change</span>} onClick={() => setPicking(true)} />}
        </SheetGroup>
      )}
      {!p.resume && <SheetGroup>
        <div role="radiogroup" aria-label="Folder">
          {folders.map((f, i) => <SheetRow key={f} label={f} sub={i === 0 && !s.startsAgents ? (p.cwd !== undefined ? "The ended session's folder" : p.places ? `${nameOf(s)}'s folder` : "This agent's folder") : undefined} disabled={starting} checked={!typing && f === chosen} onClick={() => {
            setChosen(f);
            setTyped("");
            setOther(false);
          }} />)}
          <SheetRow label="Other folder…" disabled={starting} checked={typing} onClick={() => setOther(true)} />
        </div>
      </SheetGroup>}
      <form className="flex flex-col gap-3 px-5 pt-1 cards:px-3.5" onSubmit={(e) => {
        e.preventDefault();
        start();
      }}>
        {typing && (
          <>
            <input
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              aria-label="Other folder"
              aria-describedby="folder-check"
              aria-invalid={check?.ok === false || undefined}
              placeholder="~/src/…"
              autoFocus
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              disabled={starting}
              className={`${field} font-mono`}
            />
            <p id="folder-check" className={`-mt-1.5 min-h-[1.2em] text-[13px] ${check?.ok === false ? "text-block" : "text-ink2"}`} aria-live="polite">
              {check && check.ok === undefined ? check.message ?? "Checking…" : check?.ok === false ? check.message : ""}
            </p>
          </>
        )}
        {/* Its name in the list; the folder's, unless another is typed. */}
        <label className="flex flex-col gap-0.5">
          <span className="text-[13px] text-ink2">Name</span>
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={folderName(cwd)}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            disabled={starting}
            className={field}
          />
        </label>
        {(p.unable ?? []).filter((h) => p.why?.[h]).map((h) => <p key={h} className="text-[13px] text-ink2">{`${h} cannot start one: ${p.why![h]}`}</p>)}
        {(p.unable ?? []).some((h) => !p.why?.[h]) && <p className="text-[13px] text-ink2">{`${list(p.unable!.filter((h) => !p.why?.[h]))} cannot start one: no pi there runs in tmux or herdr. Running /pirc launcher on there lets it start agents with none running.`}</p>}
        <button className="mt-1 h-12 rounded-full text-[15.5px] font-semibold text-paper bg-ink disabled:opacity-40 cards:h-13 cards:rounded-[14px] cards:bg-accent cards:text-on-accent cockpit:rounded-[10px] cockpit:bg-accent cockpit:text-on-accent" disabled={!cwd || held || starting}>{p.resume ? "Resume" : "Start agent"}</button>
      </form>
    </Sheet>
  );
}
