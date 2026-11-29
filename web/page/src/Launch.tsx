// Opening a new pi beside a running one, in its tmux session or herdr
// workspace (docs/design.md, section 4): in that pi's folder, one this
// machine's sessions have used, or one typed in; its window named after
// the folder unless named here. A folder tapped is only chosen (this pi's
// at first); Start opens the new pi. Once it connects, its chat opens.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SessionView } from "../../core/view.ts";
import { afterLayers } from "./layer.ts";
import { live } from "./live.ts";
import { Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";
import { hostOf } from "./beside.ts";

export { besideEnded, launchable } from "./beside.ts";

// How long a new pi has to connect before the sheet stops waiting for it.
const CONNECT_MS = 45_000;

// Where a new pi beside s opens, as the sheet says it.
export function besideWhere(s: SessionView): string {
  return s.place?.group ? `${s.place.group} on ${hostOf(s)}` : hostOf(s);
}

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
// place. [places]: from a list, the pis it may open beside instead
// (launchPlaces), one to each tmux session or herdr workspace; the sheet
// says which, and the machines where none can ([unable]).
export function LaunchSheet(p: { beside: SessionView; places?: SessionView[]; unable?: string[]; cwd?: string; close: () => void; open: (id: string) => void }) {
  const [s, setS] = useState(p.beside);
  const [picking, setPicking] = useState(false);
  const choosing = (p.places?.length ?? 0) > 1;
  const { sessions } = useSyncExternalStore(live.subscribe, live.getState);
  const [past, setPast] = useState<string[]>([]);
  const [typed, setTyped] = useState("");
  // The folder chosen from the list; one typed in wins while there is one.
  const [chosen, setChosen] = useState(p.cwd ?? p.beside.cwd);
  const [name, setName] = useState("");
  const [state, setState] = useState<{ kind: "choosing" } | { kind: "starting"; requestId: string; cwd: string } | { kind: "failed"; message: string }>({ kind: "choosing" });
  const opened = useRef(false);

  // The folders of the host's sessions, live, then saved, newest first.
  useEffect(() => {
    let current = true;
    setPast([]);
    live.command(s.id, "past", { allFolders: true }).then((r) => {
      if (current && r.ok && r.result.kind === "pastSessions") setPast(r.result.sessions.map((x) => x.cwd));
    }, () => {});
    return () => {
      current = false;
    };
  }, [s.id]);
  const here = sessions.filter((x) => hostOf(x) === hostOf(s) && x.id !== s.id).map((x) => x.cwd);
  const folders = [...new Set([p.cwd ?? s.cwd, s.cwd, ...here, ...past].filter(Boolean))];

  // The new pi, once it has connected.
  const started = state.kind === "starting" ? sessions.find((x) => x.launchId === state.requestId) : undefined;
  useEffect(() => {
    if (!started || opened.current) return;
    opened.current = true;
    p.close();
    const id = started.id;
    afterLayers(() => p.open(id));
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
  const start = () => {
    if (cwd && state.kind !== "starting") void launch(cwd);
  };
  const say = (text: string, bad = false) => <p className={`px-5 pb-3 text-[14.5px] cards:px-3.5 ${bad ? "text-block" : "text-ink2"}`} role={bad ? "alert" : undefined}>{text}</p>;
  const starting = state.kind === "starting";
  return (
    <Sheet title="New agent" sub={p.places ? (choosing ? "A pi already running there opens it, beside itself" : `In ${besideWhere(s)}, beside ${nameOf(s)}`) : p.cwd === undefined ? `Beside this one, in ${besideWhere(s)}` : `In ${besideWhere(s)}`} done="Cancel" close={p.close}>
      {starting && say(`Opening pi in ${state.cwd}…`)}
      {state.kind === "failed" && say(state.message, true)}
      {choosing && (
        <SheetGroup>
          {picking
            ? (
              <div role="radiogroup" aria-label="Opens in">
                {p.places!.map((x) => <SheetRow key={x.id} label={besideWhere(x)} sub={`Beside ${nameOf(x)}`} disabled={starting} checked={x.id === s.id} onClick={() => {
                  setS(x);
                  setChosen(x.cwd);
                  setPicking(false);
                }} />)}
              </div>
            )
            : <SheetRow label={`Opens in ${besideWhere(s)}`} sub={`Beside ${nameOf(s)}`} disabled={starting} value={<span className="text-[15px] text-accent cockpit:text-link">Change</span>} onClick={() => setPicking(true)} />}
        </SheetGroup>
      )}
      <SheetGroup>
        <div role="radiogroup" aria-label="Folder">
          {folders.map((f, i) => <SheetRow key={f} label={f} sub={i === 0 ? (p.cwd !== undefined ? "The ended session's folder" : p.places ? `${nameOf(s)}'s folder` : "This agent's folder") : undefined} disabled={starting} checked={!typed.trim() && f === chosen} onClick={() => {
            setChosen(f);
            setTyped("");
          }} />)}
        </div>
      </SheetGroup>
      <form className="flex flex-col gap-3 px-5 pt-1 cards:px-3.5" onSubmit={(e) => {
        e.preventDefault();
        start();
      }}>
        <input
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          aria-label="Another folder"
          placeholder="Another folder: ~/src/…"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          disabled={starting}
          className={`${field} font-mono`}
        />
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-label="Window name"
          placeholder={folderName(cwd) ? `Window name: ${folderName(cwd)}` : "Window name"}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
          disabled={starting}
          className={field}
        />
        {(p.unable?.length ?? 0) > 0 && <p className="text-[13px] text-ink2">{`${list(p.unable!)} cannot open one: no pi there runs in tmux or herdr.`}</p>}
        <button className="mt-1 h-12 rounded-full text-[15.5px] font-semibold text-paper bg-ink disabled:opacity-40 cards:h-13 cards:rounded-[14px] cards:bg-accent cards:text-on-accent cockpit:rounded-[10px] cockpit:bg-accent cockpit:text-on-accent" disabled={!cwd || starting}>Start agent</button>
      </form>
    </Sheet>
  );
}
