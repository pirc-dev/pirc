// The session's sheets: its actions, resuming a saved session, switching
// branches, and going back or forking from a message.
import { CopyButton } from "./Copy.tsx";
import { useEffect, useState } from "react";
import { THINKING_NAMES } from "@pirc/protocol";
import type { Branch, ModelChoice, PastSession } from "../../core/results.ts";
import type { ActionView, SessionModel } from "../../core/model.ts";
import type { SessionView, UserItem } from "../../core/view.ts";
import { agentName, agentOf } from "./agents.tsx";
import { live } from "./live.ts";
import { Icon } from "./icons.tsx";
import { useLayer } from "./layer.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { ago, title, where } from "./names.ts";
import { MoveSheet, RestartSheet } from "./Relocate.tsx";
import { useNow } from "./time.ts";
import { Answers, selected, Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";
import { type Run } from "./chat.ts";
import { besideWhere, LaunchSheet } from "./Launch.tsx";
import { noFill } from "./fill.ts";

// Short enough for all seven to fit one row on a phone.
const SHORT: Record<string, string> = { minimal: "min", medium: "med" };

// Whether the session takes a request, so that its row shows. The
// announcement lists requests by their field names; one that lists none
// (an extension before the list) is asked anyway, and says if it cannot.
export const takes = (s: SessionView, request: string) => !s.requests || s.requests.includes(request);
const movesInTree = (s: SessionView) => takes(s, "navigate_tree");

// What can be done from one of the user's messages: going back to before
// it, in this session, or forking a new session there. Either gives the
// message back to edit and send.
export type FromMessage = "back" | "summary" | "fork";
export function MessageSheet(p: { session: SessionView; item: UserItem; close: () => void; go: (how: FromMessage) => void }) {
  const s = p.session;
  const agent = agentName(s);
  const hint = hintOf(s);
  const busy = s.working || s.compacting;
  return (
    <Sheet title="From this message" close={p.close}>
      <p className="mx-5 mb-3 line-clamp-3 border-l-2 border-rule pl-3 font-read text-[15.5px] leading-snug whitespace-pre-wrap text-ink2 [overflow-wrap:anywhere]">{p.item.text}</p>
      {busy && <p className="pb-3 text-[14px] text-ink2 px-3.5">{agentName(s)} is working; stop it first.</p>}
      <SheetGroup>
        {movesInTree(s) && (
          <>
            <SheetRow label="Go back to here" sub={`Asks ${agentName(s)} to go back to before this message (/tree)`} disabled={busy} onClick={() => p.go("back")} />
            <SheetRow label="Go back with a summary" sub={`Asks ${agentName(s)} to go back with a summary (/tree)`} disabled={busy} onClick={() => p.go("summary")} />
          </>
        )}
        <SheetRow label="Fork from here" sub={`Asks ${agent} to fork before this message${hint("/fork")}`} disabled={busy} onClick={() => p.go("fork")} />
      </SheetGroup>
    </Sheet>
  );
}

// The session's actions, in a sheet, with what the session has cost so far
// and how full its context is. Clear conversation and Rename ask in it.
export function Actions(p: {
  session: SessionView;
  run: Run;
  close: () => void;
  say: (s: string) => void;
  // What an action said back (pi's /session), shown once the sheet has closed.
  said?: (title: string, text: string) => void;
  // pi's /copy: the chat copies the latest reply it shows.
  copy?: () => void;
  // Opens a session's chat: a new agent's, once it has connected.
  open?: (id: string) => void;
  // Straight to one of its sheets, from the list's menu of the session's
  // row: Cancel there closes it, rather than going back to this menu.
  start?: "rename" | "stop" | "launch" | "resume" | "branches" | "model";
  // Finding words in the chat, once the sheet has closed.
  find?: () => void;
}) {
  const [models, setModels] = useState<ModelChoice[]>();
  const [cost, setCost] = useState<string>();
  // From the composer's /model: the model picker alone.
  const [picking, setPicking] = useState(p.start === "model");
  const picker = useLayer(picking, () => (p.start === "model" ? p.close() : setPicking(false)));
  const [mode, setMode] = useState<"menu" | "new" | "rename" | "resume" | "branches" | "stop" | "launch" | "restart" | "move">(p.start === "model" ? "menu" : p.start ?? "menu");
  const back = () => (p.start ? p.close() : setMode("menu"));
  const [name, setName] = useState(p.session.name || title(p.session));
  const s = p.session;
  const agent = agentName(s);
  const hint = hintOf(s);
  useEffect(() => {
    // From the list, none of the menu is shown.
    if (p.start === "model") {
      void p.run("models", {}).then((r) => {
        if (r?.ok && r.result.kind === "models") setModels(r.result.models);
      });
      return;
    }
    if (p.start) return;
    void p.run("models", {}).then((r) => {
      if (r?.ok && r.result.kind === "models") setModels(r.result.models);
    });
    // Quietly: the sheet works without it.
    void live.command(s.id, "stats", {}).then((r) => {
      if (r.ok && r.result.kind === "stats") {
        const st = r.result;
        const pct = st.contextWindow > 0 && st.contextTokens !== undefined ? `${Math.round((st.contextTokens / st.contextWindow) * 100)}%` : "";
        setCost([st.cost !== undefined && `$${st.cost.toFixed(2)}`, pct].filter(Boolean).join(" · "));
      }
    }, () => {});
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const current = s.model ? `${s.model.provider}/${s.model.id}` : "";
  const busy = s.working || s.compacting;
  // A session on the session model: its menu is the agent's settings and
  // actions (ModelMenu).
  const m = s.sessionModel?.actions.length ? s.sessionModel : undefined;
  const act: Run = async (name, body) => {
    p.close();
    return p.run(name, body);
  };
  if (mode === "new") {
    return (
      <Sheet key="new" title="Clear the conversation?" close={p.close}>
        <div className="flex flex-col gap-3.5 px-5">
          <p className="font-read leading-relaxed text-ink2 text-[15.5px]">
            {/* What PiRC does, and pi's command for it; what pi does then is pi's to say. */}
            PiRC asks this {agent} for a new session{agent === "pi" ? ", the action of pi's /new command" : ""}. The chat here then starts empty.
          </p>
          <Answers cancel={back} label="Clear" danger disabled={busy} go={() => void act("new", {})} />
        </div>
      </Sheet>
    );
  }
  if (mode === "stop") {
    return (
      <Sheet key="stop" title={`Quit ${agent}?`} close={p.close}>
        <div className="flex flex-col gap-3.5 px-5">
          <p className="font-read leading-relaxed text-ink2 text-[15.5px]">
            PiRC asks this {agent} to quit{agent === "pi" ? ", the action of pi's /quit command" : ""}. The session then leaves PiRC's list.
          </p>
          {busy && <p className="text-[14px] text-ink2">{agent} is working; stop the turn first.</p>}
          <Answers cancel={back} label={`Quit ${agent}`} danger disabled={busy} go={async () => {
            p.close();
            const r = await live.command(s.id, "stop", {}).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
            // An answer lost as pi exits is still a stop.
            if (r.ok || r.code === "SESSION_GONE") p.say(`${agent} has quit`);
            else p.say(`${r.code ? `${r.code}: ` : ""}${r.message}`);
          }} />
        </div>
      </Sheet>
    );
  }
  if (mode === "launch") return <LaunchSheet beside={s} close={p.close} open={(id) => p.open?.(id)} />;
  if (mode === "restart") return <RestartSheet session={s} close={p.close} back={back} open={(id) => p.open?.(id)} />;
  if (mode === "move") return <MoveSheet session={s} close={p.close} back={back} open={(id) => p.open?.(id)} say={p.say} />;
  if (mode === "resume") {
    return (
      <Resume session={s} close={p.close} go={async (x) => {
        p.close();
        const r = await p.run("resume", { path: x.path });
        if (r?.ok) p.say(`Resumed ${pastTitle(x)}`);
      }} />
    );
  }
  if (mode === "branches") {
    return (
      <Branches session={s} close={p.close} go={async (x, summarize) => {
        p.close();
        const r = await p.run("tree", { entryId: x.leafId, summarize });
        if (r?.ok) p.say(`Switched to the branch ${branchTitle(x)}`);
      }} />
    );
  }
  if (mode === "rename") {
    return (
      <Sheet key="rename" title="Rename" sub={`${agent}'s name for the session, which the list shows`} top close={p.close}>
        <form className="flex flex-col gap-3.5 px-5" onSubmit={(e) => {
          e.preventDefault();
          if (name.trim()) void act("rename", { name });
        }}>
          <input {...noFill}
            ref={selected}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Session name"
            placeholder={title(s)}
            enterKeyHint="done"
            className="font-read outline-none placeholder:text-ink3 min-h-12 rounded-xl border border-rule bg-card px-3.5 py-0 text-base focus:border-accent"
          />
          <Answers cancel={back} label="Rename" disabled={!name.trim()} go={() => void act("rename", { name })} submit />
        </form>
      </Sheet>
    );
  }
  return (
    <Sheet key="menu" title={title(s)} sub={[where(s), s.cwd].filter(Boolean).join(" · ")} done="Done" close={p.close}>
      {p.find && (
        <SheetGroup>
          <SheetRow label="Find in chat" onClick={() => {
            p.close();
            p.find!();
          }} />
        </SheetGroup>
      )}
      {m ? <ModelMenu session={s} model={m} busy={busy} cost={cost} close={p.close} say={p.say} said={p.said} copy={p.copy} run={p.run} go={setMode} /> : (
      <>
      <SheetGroup>
        <SheetRow
          label="Model"
          value={<span className="flex items-center gap-1.5 text-[15px] text-ink2"><span className="max-w-[12rem] truncate">{s.model ? s.model.name || s.model.id : "—"}</span>{s.model?.provider && <span className="text-ink3">· {s.model.provider}</span>}<Icon name="chevron" /></span>}
          onClick={() => {
            picker.show();
            setPicking(true);
          }}
        />
        <div className="flex flex-col gap-2 border-t border-rule py-3 px-3.5">
          <span className="text-base">Thinking</span>
          <div className="grid grid-cols-7 gap-0.5 mx-0 rounded-[10px] bg-wash p-[3px]" role="group" aria-label="Thinking level">
            {THINKING_NAMES.map((l) => (
              <button
                key={l}
                aria-pressed={s.thinking === l}
                aria-label={l}
                className="edge hit relative min-h-9 text-ink2 aria-pressed:font-semibold rounded-[7px] text-[12.5px] aria-pressed:bg-accent aria-pressed:text-on-accent"
                onClick={() => (s.thinking === l ? p.close() : void act("thinking", { level: l }))}
              >
                {SHORT[l] ?? l}
              </button>
            ))}
          </div>
        </div>
      </SheetGroup>
      <SheetGroup>
        <SheetRow label="Cost and context" value={cost && <span className="text-[14.5px] text-ink2 tabular-nums">{cost}</span>} onClick={async () => {
          p.close();
          const r = await p.run("stats", {});
          if (r?.ok && r.result.kind === "stats") {
            const st = r.result;
            const ctx = st.contextWindow === 0 ? "unknown" : st.contextTokens === undefined
              ? `unknown until the next reply, of ${st.contextWindow.toLocaleString()} tokens`
              : `**${((st.contextTokens / st.contextWindow) * 100).toFixed(1)}%**, ${st.contextTokens.toLocaleString()} of ${st.contextWindow.toLocaleString()} tokens`;
            if (st.cost === undefined) p.say(`Context ${ctx}`);
            else {
              const cost = st.cost < 0.1 ? st.cost.toFixed(4) : st.cost.toFixed(2);
              p.say(`**$${cost}** so far · ${st.input.toLocaleString()} in, ${st.output.toLocaleString()} out, ${st.cacheRead.toLocaleString()} cached\n\nContext ${ctx}`);
            }
          }
        }} />
        <SheetRow label="Compact" sub={`Asks ${agent} to compact the conversation${hint("/compact")}`} disabled={busy} onClick={() => void act("compact", {})} />
        <SheetRow label="Rename" onClick={() => setMode("rename")} />
        {s.requests?.includes("set_muted") && (
          <SheetRow
            label={s.notificationsMuted ? "Unmute notifications" : "Mute notifications"}
            sub={s.notificationsMuted ? "None are shown for this session, on any device" : "On every device, until unmuted"}
            onClick={() => void act("mute", { muted: !s.notificationsMuted })}
          />
        )}
        {s.requests?.includes("set_pinned") && (
          <SheetRow label={s.pinned ? "Unpin" : "Pin"} sub={s.pinned ? undefined : "First in the list, on every device"} onClick={() => void act("pin", { pinned: s.pinned ? 0 : Date.now() })} />
        )}
        {s.requests?.includes("set_hidden") && (
          <SheetRow label={s.hidden ? "Show in the list" : "Hide"} sub={s.hidden ? undefined : "Folded at the end of its computer's, on every device"} onClick={() => void act("hide", { hidden: !s.hidden })} />
        )}
        {takes(s, "reload") && <SheetRow label="Reload" sub={`Asks ${agent} to reload${hint("/reload")}`} disabled={busy} onClick={async () => {
          p.close();
          const r = await p.run("reload", {});
          if (r?.ok) p.say(`${agent} is reloading`);
        }} />}
      </SheetGroup>
      <SheetGroup>
        {takes(s, "clone") && <SheetRow label="Clone" sub={`Asks ${agent} to clone the session${hint("/clone")}`} disabled={busy} onClick={async () => {
          p.close();
          const r = await p.run("clone", {});
          if (r?.ok) p.say(`${agent} cloned the session`);
        }} />}
        {movesInTree(s) && <SheetRow label="Branches" sub={`The branches ${agent} lists for /tree`} disabled={busy} onClick={() => setMode("branches")} />}
        {takes(s, "list_past_sessions") && <SheetRow label="Resume" sub={`The sessions ${agent} lists for /resume`} disabled={busy} onClick={() => setMode("resume")} />}
        {takes(s, "new_session") && <SheetRow label="Clear conversation" sub={`Asks ${agent} for a new session${hint("/new")}`} danger disabled={busy} onClick={() => setMode("new")} />}
      </SheetGroup>
      </>
      )}
      {m?.relocates && (
        <SheetGroup>
          <SheetRow label={`Restart ${agent}`} sub="Stops it and starts it again on this session, in its terminal" onClick={() => setMode("restart")} />
          <SheetRow label="Move to…" sub="Another Rex, tmux or zellij session, or herdr or cmux workspace" onClick={() => setMode("move")} />
        </SheetGroup>
      )}
      <SheetGroup>
        {s.launcher && p.open && <SheetRow label="New agent" sub={`Another ${agent} beside this one, in ${besideWhere(s)}`} onClick={() => setMode("launch")} />}
        {!s.launcher && s.launcherUnavailable && p.open && <SheetRow label="New agent" sub={`Unavailable: ${s.launcherUnavailable}`} disabled />}
        {!m && takes(s, "stop") && <SheetRow label={`Quit ${agent}`} sub={busy ? "Stop the turn first" : agent === "pi" ? "Ends this pi, as /quit does" : `Ends this ${agent}`} danger disabled={busy} onClick={() => setMode("stop")} />}
      </SheetGroup>
      {picking && (
        <ModelPicker
          models={models}
          current={s.model}
          close={picker.close}
          pick={(m) => {
            if (`${m.provider}/${m.id}` !== current) void act("model", { provider: m.provider, id: m.id });
            else p.close();
          }}
        />
      )}
    </Sheet>
  );
}

export const pastTitle = (x: PastSession) => x.name || x.firstPrompt || "An empty session";

// The sessions pi has saved, to go back to one: those of the session's
// folder, or of every folder. pi moves to the folder of the one picked.
function Resume(p: { session: SessionView; close: () => void; go: (x: PastSession) => void }) {
  const [all, setAll] = useState(false);
  type Listed = { all: boolean } & ({ sessions: PastSession[]; truncated: boolean } | { error: string });
  const [listed, setListed] = useState<Listed>();
  const now = useNow();
  const s = p.session;
  const agent = agentName(s);
  useEffect(() => {
    let current = true;
    live.command(s.id, "past", { allFolders: all }).then((r) => {
      if (!current) return;
      if (r.ok && r.result.kind === "pastSessions") setListed({ all, sessions: r.result.sessions, truncated: r.result.truncated });
      else setListed({ all, error: r.ok ? "an unexpected answer" : r.message });
    }, (e) => current && setListed({ all, error: (e as Error).message }));
    return () => {
      current = false;
    };
  }, [s.id, all]);
  const busy = s.working || s.compacting;
  const shown = listed?.all === all ? listed : undefined;
  const scope = (value: boolean, label: string) => (
    <button
      aria-pressed={all === value}
      className="hit relative min-h-9 flex-1 text-ink2 aria-pressed:font-semibold rounded-[7px] text-[13px] aria-pressed:bg-accent aria-pressed:text-on-accent"
      onClick={() => setAll(value)}
    >
      {label}
    </button>
  );
  const say = (text: string) => <p className="py-3 text-[14.5px] text-ink2 px-3.5">{text}</p>;
  return (
    <Sheet key="resume" title="Resume" sub={all ? `The sessions ${agent} lists for /resume, in every folder` : s.cwd} done="Done" close={p.close}>
      <div className="mb-3 flex gap-0.5 mx-3 rounded-[10px] bg-wash p-[3px]" role="group" aria-label="Which sessions">
        {scope(false, "This folder")}
        {scope(true, "All folders")}
      </div>
      {busy && say(`${agent} is working; stop it first.`)}
      {!shown ? say("Loading…") : "error" in shown ? say(`${agent} could not list its sessions: ${shown.error}`) : shown.sessions.length === 0 ? say(all ? `${agent} has no other saved sessions.` : `${agent} has no other saved sessions in this folder.`) : (
        <SheetGroup>
          {shown.sessions.map((x) => (
            <SheetRow
              key={x.path}
              label={pastTitle(x)}
              sub={[ago(x.modified, now), x.messages === 1 ? "1 message" : `${x.messages} messages`, all && x.cwd !== s.cwd ? x.cwd : ""].filter(Boolean).join(" · ")}
              disabled={busy}
              onClick={() => p.go(x)}
            />
          ))}
        </SheetGroup>
      )}
      {shown && "truncated" in shown && shown.truncated && say("Older sessions are left out.")}
    </Sheet>
  );
}

const branchTitle = (x: Branch) => (x.prompt ? `“${x.prompt}”` : x.messages > 0 ? "with no prompt" : "before the first message");

// The conversation's branches, to switch to one: the current one first,
// then the others, the newest first, each by its first prompt after it
// leaves this one. Switching asks whether pi should summarise the branch
// left, as going back from a message does.
function Branches(p: { session: SessionView; close: () => void; go: (x: Branch, summarize: boolean) => void }) {
  type Listed = { branches: Branch[]; truncated: boolean } | { error: string };
  const [listed, setListed] = useState<Listed>();
  const [picked, setPicked] = useState<Branch>();
  const now = useNow();
  const s = p.session;
  const agent = agentName(s);
  const hint = hintOf(s);
  useEffect(() => {
    let current = true;
    live.command(s.id, "branches", {}).then((r) => {
      if (!current) return;
      if (r.ok && r.result.kind === "tree") setListed({ branches: r.result.branches, truncated: r.result.truncated });
      else setListed({ error: r.ok ? "an unexpected answer" : r.message });
    }, (e) => current && setListed({ error: (e as Error).message }));
    return () => {
      current = false;
    };
  }, [s.id]);
  const busy = s.working || s.compacting;
  const say = (text: string) => <p className="py-3 text-[14.5px] text-ink2 px-3.5">{text}</p>;
  const facts = (x: Branch) => [ago(x.modified, now), x.messages === 1 ? "1 message" : `${x.messages} messages`].join(" · ");
  if (picked) {
    return (
      <Sheet key="switch" title="Switch to this branch?" close={p.close}>
        <div className="mx-5 mb-3 border-l-2 border-rule pl-3 text-ink2">
          <p className="line-clamp-2 font-read text-[15.5px] leading-snug">{branchTitle(picked)}</p>
          {picked.last && picked.last !== picked.prompt && <p className="mt-1 line-clamp-2 text-[13.5px]">{picked.last}</p>}
        </div>
        {busy && say(`${agent} is working; stop it first.`)}
        <SheetGroup>
          <SheetRow label="Switch" sub={`Asks ${agent} to switch to this branch${hint("/tree")}`} disabled={busy} onClick={() => p.go(picked, false)} />
          <SheetRow label="Switch with a summary" sub={`Asks ${agent} to switch with a summary${hint("/tree")}`} disabled={busy} onClick={() => p.go(picked, true)} />
        </SheetGroup>
      </Sheet>
    );
  }
  const others = listed && "branches" in listed ? listed.branches.filter((x) => !x.current) : [];
  const current = listed && "branches" in listed ? listed.branches.find((x) => x.current) : undefined;
  return (
    <Sheet key="branches" title="Branches" sub="Where the conversation went another way" done="Done" close={p.close}>
      {busy && say(`${agent} is working; stop it first.`)}
      {!listed ? say("Loading…") : "error" in listed ? say(`${agent} could not list the branches: ${listed.error}`) : (
        <>
          {current && (
            <SheetGroup>
              <SheetRow label={current.messages > 0 ? branchTitle(current) : "Before the first message"} sub={`This one · ${facts(current)}`} disabled />
            </SheetGroup>
          )}
          {others.length === 0 ? say("No other branches: nothing has been gone back from yet.") : (
            <SheetGroup>
              {others.map((x) => <SheetRow key={x.leafId} label={branchTitle(x)} sub={[facts(x), x.last !== x.prompt ? x.last : ""].filter(Boolean).join(" · ")} disabled={busy} onClick={() => setPicked(x)} />)}
            </SheetGroup>
          )}
          {listed.truncated && say("Older branches are left out.")}
        </>
      )}
    </Sheet>
  );
}

// pi's command for an action, said after it (" (/tree)"), for pi alone:
// another agent's commands differ.
const hintOf = (s: SessionView) => (command: string) => (agentOf(s) === "pi" ? ` (${command})` : "");

// The actions the menu takes over from today's rows, by the model's ids
// (core/model.ts, ActionView), with the sheet each opens or the request
// it sends; "stop" is the turn's Stop, in the box. Those that take an item
// (fork, rewind, navigate) or a folder are offered from a message or not
// at all here.
const SHEETS: Record<string, "rename" | "resume" | "branches" | "new" | "stop"> = { rename: "rename", resume: "resume", branches: "branches", clear: "new", quit: "stop" };
const ELSEWHERE = new Set(["stop", "fork", "rewind", "navigate", "undo", "redo", "background", "cancel", "move"]);

// A session on the session model (its settings are the box's): what it has used of its
// limits, and its actions as the agent lists them, each unavailable one
// saying why and one only the computer takes shown, not offered; clear
// and quit in the words the app uses for them.
function ModelMenu(p: { session: SessionView; model: SessionModel; busy: boolean; cost?: string; close: () => void; say: (s: string) => void; said?: (title: string, text: string) => void; copy?: () => void; run: Run; go: (m: "rename" | "resume" | "branches" | "new" | "stop") => void }) {
  const s = p.session;
  const m = p.model;
  const act = async (a: ActionView) => {
    p.close();
    if (a.id === "mute" || a.id === "unmute") return void p.run("mute", { muted: a.id === "mute" });
    if (a.id === "pin" || a.id === "unpin") return void p.run("pin", { pinned: a.id === "pin" ? Date.now() : 0 });
    if (a.id === "hide" || a.id === "unhide") return void p.run("hide", { hidden: a.id === "hide" });
    if (a.id === "compact") return void p.run("compact", {});
    if (a.id === "copy") return p.copy?.();
    const r = await live.model(s.id, { action: { id: a.id } }).catch(() => undefined);
    if (r && !r.ok) p.say(`${a.label}: ${r.message}`);
    const text = r?.ok ? (r.reply as { accepted?: { text?: string } } | undefined)?.accepted?.text : undefined;
    if (text) p.said?.(a.label, text);
  };
  // "pin" on a pinned one moves it, which the list does.
  const shown = m.actions.filter((a) => !ELSEWHERE.has(a.id) && !(a.takes.length && !SHEETS[a.id] && a.id !== "compact") && !(a.id === "pin" && s.pinned));
  return (
    <>
      <SheetGroup>
        <SheetRow label="Cost and context" value={p.cost && <span className="text-[14.5px] text-ink2 tabular-nums">{p.cost}</span>} />
        {m.limits.map((l) => (
          <SheetRow key={l.window} label={limitName(l.window)} sub={l.resetsAt ? `Resets ${new Date(l.resetsAt).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}` : undefined} value={<span className={`text-[14.5px] tabular-nums ${l.status === 3 ? "text-block" : l.status === 2 ? "text-attn" : "text-ink2"}`}>{l.usedPercent}% used</span>} />
        ))}
      </SheetGroup>
      <SheetGroup>
        {shown.map((a) => (
          <SheetRow
            key={a.id}
            label={a.id === "clear" ? "Clear conversation" : a.id === "quit" ? `Quit ${agentName(s)}` : a.label}
            sub={a.atComputer ? "Only at the computer" : !a.available ? capital(a.unavailableReason) || "Not now" : a.id === "clear" ? `Asks ${agentName(s)} for a new session` : a.id === "quit" ? `Ends this ${agentName(s)}` : undefined}
            danger={a.id === "quit" || a.id === "clear"}
            disabled={a.atComputer || !a.available}
            onClick={() => (SHEETS[a.id] ? p.go(SHEETS[a.id]) : void act(a))}
          />
        ))}
      </SheetGroup>
    </>
  );
}

// A limit's window in words: the agent's own name for one not known.
const limitName = (w: string) => (w === "five_hour" ? "Five-hour limit" : w === "seven_day" ? "Weekly limit" : w === "spend" ? "Spending limit" : w.replace(/_/g, " "));

const capital = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

// What a command said back to this page alone (pi's /session, /export):
// its text as the agent wrote it, to read or copy.
export function SaidSheet(p: { title: string; text: string; close: () => void }) {
  return (
    <Sheet title={p.title} close={p.close}>
      <div className="mx-5 mb-2 flex justify-end">
        <CopyButton text={() => p.text} label={`Copy ${p.title}`} />
      </div>
      <pre className="mx-5 mb-4 overflow-x-auto rounded-xl bg-wash px-3.5 py-3 font-mono text-[13px] leading-relaxed whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{p.text}</pre>
    </Sheet>
  );
}
