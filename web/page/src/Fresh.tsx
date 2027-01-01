// A session with no messages yet: where it runs, and what its agent can
// pick up instead of starting afresh. The latest conversation it saved in
// this folder (the one a New or /clear left, when there was one) resumes
// in one tap; the rest are in the resume sheet. Gone with the first
// message.
import { useEffect, useState } from "react";

import type { PastSession } from "../../core/results.ts";
import type { SessionView } from "../../core/view.ts";
import { AgentMark, agentName, agentOf, agentTile, markOf } from "./agents.tsx";
import { Icon } from "./icons.tsx";
import { live } from "./live.ts";
import { ago, windowOf } from "./names.ts";
import { pastTitle, takes } from "./SessionSheets.tsx";
import { useNow } from "./time.ts";

export function Fresh(p: { session: SessionView; resume: (x: PastSession) => void; more: () => void }) {
  const s = p.session;
  const agent = agentName(s) ?? "The agent";
  const lists = takes(s, "list_past_sessions");
  const [past, setPast] = useState<PastSession[]>();
  const now = useNow();
  useEffect(() => {
    if (!lists) return;
    let open = true;
    // Quietly: without the list, the lines that need it are left out.
    void live.command(s.id, "past", { allFolders: false }).then((r) => {
      if (open && r.ok && r.result.kind === "pastSessions") setPast([...r.result.sessions].sort((a, b) => b.modified - a.modified));
    }, () => {});
    return () => {
      open = false;
    };
  }, [s.id, lists]);
  const latest = past?.[0];
  const where = [s.cwd, windowOf(s)].filter(Boolean);
  const row = "flex w-full items-center gap-3 bg-card px-3.5 py-3 text-left first:rounded-t-[14px] last:rounded-b-[14px] hover:bg-wash disabled:opacity-50";
  return (
    <section aria-label="A new session" className="flex min-h-[55vh] flex-col items-center justify-center text-center">
      <span style={agentTile(agentOf(s)).style} className={`${agentTile(agentOf(s)).className} mb-3 grid size-11 place-items-center rounded-[11px]`}>
        <AgentMark agent={markOf(s)} className="size-6" />
      </span>
      <h2 className="text-[19px] font-semibold tracking-[-0.015em]">{agent} on {s.hostLabel || s.hostname}</h2>
      {where.length > 0 && (
        <p className="mt-1 text-[13.5px] text-ink2">
          {s.cwd && <code className="font-mono text-[12.5px] text-ink">{s.cwd}</code>}
          {where.length > 1 && " · "}
          {windowOf(s)}
        </p>
      )}
      {past && past.length > 0 && (
        <div className="mt-5 flex w-full max-w-[26rem] flex-col gap-0.5">
          {latest && (
            <button className={row} disabled={s.working} onClick={() => p.resume(latest)}>
              <Icon name="back" className="size-4 flex-none text-ink2" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px]">{pastTitle(latest)}</span>
                <span className="block text-[12.5px] text-ink2">Latest in this folder · {ago(latest.modified, now)}</span>
              </span>
            </button>
          )}
          {past.length > 1 && (
            <button className={row} onClick={p.more}>
              <span className="size-4 flex-none" />
              <span className="min-w-0 flex-1">
                <span className="block text-[15px]">Resume an earlier conversation</span>
                <span className="block text-[12.5px] text-ink2">{agent} has {past.length} in this folder</span>
              </span>
              <Icon name="chevron" className="size-4 flex-none text-ink3" />
            </button>
          )}
        </div>
      )}
      <p className="mt-3.5 text-[12.5px] text-ink3">Type <kbd className="rounded border border-rule bg-card px-1 font-mono text-[11px]">/</kbd> for {agent}&rsquo;s commands</p>
    </section>
  );
}
