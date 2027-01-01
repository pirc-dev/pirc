// The agents starting on a computer, under its name in the list: this
// page's from the moment their launch is accepted, and those the computer
// reports (starts.ts). Each opens its own screen (Starting.tsx): starting,
// asking you, or closed before it connected.
import { useEffect, useState, useSyncExternalStore } from "react";

import { agentInfo } from "@pirc/protocol/agents";

import type { SessionView } from "../../core/view.ts";
import { AgentMark, agentTile } from "./agents.tsx";
import { askedOf } from "./startmenu.ts";
import { nextShown, startId, startsOn, startsStore, type StartRow } from "./starts.ts";

const WAITING = 1;
const ENDED = 2;

function status(r: StartRow, name: string): { text: string; asking: boolean } {
  const l = r.launch;
  if (l && l.state === ENDED) return { text: `${name} closed before it connected`, asking: false };
  if (l && l.state !== WAITING) return { text: `${name} did not connect`, asking: false };
  if (l?.screen && !l.why && askedOf(l.screen)) return { text: `Asking you before ${name} starts`, asking: true };
  return { text: `Starting ${name}…`, asking: false };
}

export function StartRows(p: { host: string; sessions: SessionView[]; open: (id: string) => void; selected?: string; card: string }) {
  const mine = useSyncExternalStore(startsStore.subscribe, startsStore.snapshot);
  // Drawn again when a launch left out for now is due to show.
  const [, redraw] = useState(0);
  const due = nextShown(p.sessions);
  useEffect(() => {
    if (due === undefined) return;
    const t = setTimeout(() => redraw((n) => n + 1), Math.max(0, due - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [due]);
  const rows = startsOn(p.host, p.sessions, mine);
  if (!rows.length) return null;
  return (
    <ul className={p.card} aria-label={`Starting on ${p.host}`}>
      {rows.map((r) => {
        const name = mine.find((x) => x.launchId === r.launchId)?.agentName || agentInfo(r.agent)?.name || r.agent || "The agent";
        const title = r.name || r.folder.split("/").filter(Boolean).pop() || name;
        const s = status(r, name);
        const id = startId(r.launchId);
        return (
          <li key={r.launchId} className="relative">
            <button
              className={`grid min-h-[58px] w-full grid-cols-[40px_minmax(0,1fr)] items-center gap-x-3 py-2 pr-4 pl-3.5 text-left active:bg-wash ${p.selected === id ? "bg-wash" : ""}`}
              onClick={() => p.open(id)}
              aria-current={p.selected === id || undefined}
            >
              <span style={agentTile(r.agent).style} className={`${agentTile(r.agent).className} grid size-10 place-items-center rounded-[10px]`}><AgentMark agent={r.agent || "pi"} className="size-5" /></span>
              <span className="min-w-0">
                <span className="block truncate text-[16px] font-semibold text-ink">{title}</span>
                <span className={`block truncate text-[13.5px] ${s.asking ? "font-semibold text-block" : "text-ink2"}`}>
                  {!s.asking && (!r.launch || r.launch.state === WAITING) && <span className="mr-1.5 inline-block size-3 animate-spin rounded-full border-2 border-rule border-t-accent align-[-1px]" aria-hidden="true" />}
                  {s.text}
                </span>
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
