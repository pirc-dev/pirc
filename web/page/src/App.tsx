// The page's screens: pairing, signing in, the session list and a chat;
// on a screen as wide as a tablet's, the list and the chat side by side.
// Routing is the address bar's path: /, /h/<host>, /h/<host>/<group>,
// /s/<session ID>, /settings and /pair.
import { Starting } from "./Starting.tsx";
import { launchOf } from "./starts.ts";
import { hostedMode } from "./mode.ts";
import { useCallback, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";

import { Chat } from "./Chat.tsx";
import { childLogs, live } from "./live.ts";
import { LiveSubagent } from "./Subagent.tsx";
import { SideChildren } from "./tasks.ts";
import { whatListed } from "./listing.ts";
import { Mark } from "./screen.tsx";
import { Pair, SignIn } from "./SignIn.tsx";
import { type Scope, scopePath, Sessions } from "./Sessions.tsx";
import { Settings } from "./Settings.tsx";
import { SideEdge, SideToggle } from "./SideToggle.tsx";
import { setSideHidden, useSide } from "./side.ts";
import { check, useHold } from "./update.ts";
import { useRowUploads, useUploading } from "./sends.ts";
import { onSeen, sendReadsWith, withNews } from "./seen.ts";
import { pageTitle, waiting, waitingList, waitingSaid } from "./title.ts";
import { asks, Status } from "./Status.tsx";
import { hostOf } from "./beside.ts";
import type { SessionView } from "../../core/view.ts";
import { onePerConversation } from "../../core/conversation.ts";
import { title } from "./names.ts";

// What is read here goes to the computer, which tells the person's other
// devices; set before any chat renders, so its first mark goes too.
sendReadsWith((id, at) => live.command(id, "read", { at }).then((r) => r.ok, () => false));

function usePath(): [string, (p: string, replace?: boolean) => void] {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const on = () => setPath(location.pathname);
    window.addEventListener("popstate", on);
    return () => window.removeEventListener("popstate", on);
  }, []);
  // The screen follows even when the address is there already (pairing
  // replaces its own address before it is done). The same function each
  // time, so that what is given it is kept (the session list).
  const go = useCallback((p: string, replace = false) => {
    if (p !== location.pathname) history[replace ? "replaceState" : "pushState"](null, "", p);
    setPath(p);
  }, []);
  return [path, go];
}

// The session an address names (/s/<id>), and the child of it whose chat
// is open (/s/<id>/c/<child>); none for a malformed one, which would
// otherwise throw and blank the page.
function chatOf(path: string): string | undefined {
  return pathParts(path)?.[0];
}
function childOf(path: string): string | undefined {
  return pathParts(path)?.[1];
}
function pathParts(path: string): [string, string | undefined] | undefined {
  const m = /^\/s\/([^/]+)(?:\/c\/([^/]+))?$/.exec(path);
  if (!m) return undefined;
  try {
    const id = decodeURIComponent(m[1]);
    return id ? [id, m[2] ? decodeURIComponent(m[2]) || undefined : undefined] : undefined;
  } catch {
    return undefined;
  }
}

// The list an address names: one host's (/h/<host>), one group's of it
// (/h/<host>/<group>), or every session's.
function scopeOf(path: string): Scope | undefined {
  if (path === "/") return {};
  const m = /^\/h\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if (!m) return undefined;
  try {
    return { host: decodeURIComponent(m[1]), ...(m[2] ? { group: decodeURIComponent(m[2]) } : {}) };
  } catch {
    return undefined;
  }
}

export function App() {
  const state = useSyncExternalStore(live.subscribe, live.getState);
  // Files on their way, from any chat: each shows on its session's row,
  // and the page waits for them before reloading for a new version.
  const uploads = useRowUploads();
  useHold(useUploading());
  const [path, go] = usePath();
  const chatId = chatOf(path);
  const childId = childOf(path);
  const settings = path === "/settings";
  // A chat goes back to the list it was opened from, and on a laptop that
  // list stays beside it.
  const list = useRef("/");
  if (!chatId && scopeOf(path)) list.current = path;
  // Settings goes back to the chat or list it was opened from.
  const before = useRef("/");
  if (!settings) before.current = path;
  // Kept from one render to the next unless the list changes, so that the
  // session list is not drawn again for each word of a reply.
  const scopeKey = list.current;
  const scope = useMemo(() => scopeOf(scopeKey) ?? {}, [scopeKey]);
  // One row per conversation: a resumed one in a new process is the same.
  const listed = useMemo(() => onePerConversation(state.sessions), [state.sessions]);
  const openChat = useCallback((id: string) => go(`/s/${encodeURIComponent(id)}`), [go]);
  // A host or group named in a chat's header, tapped, or a page of the
  // list opened from it: on a phone, its list in the chat's place; wide,
  // its list beside the chat, which stays.
  const [, shown] = useReducer((n: number) => n + 1, 0);
  const wideNow = useRef(false);
  const goScope = useCallback((s: Scope) => {
    if (!wideNow.current || !chatOf(location.pathname)) return go(scopePath(s));
    list.current = scopePath(s);
    shown();
  }, [go]);
  // Opening the page connects as a matter of course: the banner says so
  // only if the first snapshot is slow to come.
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setSlow(true), 1500);
    return () => clearTimeout(t);
  }, []);
  // The tab's title: what is open, and how many sessions wait (title.ts),
  // again as a chat is read.
  const [, read] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onSeen(read), []);
  const scoped = scopeOf(path);
  const shownChat = chatId ? state.sessions.find((s) => s.id === chatId) : undefined;
  const open = path === "/pair" ? "Pair"
    : !state.signedIn ? undefined
    : settings ? "Settings"
    : chatId ? (shownChat ? title(shownChat) : "Chat")
    : scoped?.group ? `${scoped.group} · ${scoped.host}`
    : scoped?.host ?? "Sessions";
  const pageName = pageTitle(open, state.signedIn ? waiting(state.sessions, withNews(state.sessions)) : 0);
  useEffect(() => {
    document.title = pageName;
  }, [pageName]);
  const toggleSettings = useCallback(() => go(settings ? before.current : "/settings"), [go, settings]);
  const wide = useWide();
  wideNow.current = wide;

  useEffect(() => {
    void live.start();
  }, []);
  useEffect(() => {
    if (state.signedIn) void live.watch(chatId);
  }, [state.signedIn, chatId]);
  // A notification tapped while the app is open opens its chat here
  // (public/sw.js).
  useEffect(() => {
    const sw = navigator.serviceWorker;
    if (!sw) return;
    const on = (e: MessageEvent) => {
      const to = (e.data as { open?: unknown } | null)?.open;
      if (typeof to === "string" && to.startsWith("/")) go(to);
    };
    sw.addEventListener("message", on);
    return () => sw.removeEventListener("message", on);
    // go keeps no state of its own.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // A stream open again may be a server deployed anew.
  useEffect(() => {
    if (state.stream === "open") void check();
  }, [state.stream]);

  // A subagent's chat, where this page has its log: over its parent's;
  // beside the chat, the open session's subagents under its row.
  const logs = childLogs();
  const side = useMemo(() => (logs && wide ? { open: (sid: string, cid: string) => go(`/s/${encodeURIComponent(sid)}/c/${encodeURIComponent(cid)}`), selected: childId } : undefined), [logs, wide, go, childId]);
  if (path === "/pair") return <Pair done={() => go("/")} />;
  if (state.signedIn === undefined) return <Splash unreachable={state.unreachable} />;
  if (!state.signedIn) return <SignIn />;
  const session = shownChat;
  const listing = whatListed(state);
  const chatPath = chatId ? `/s/${encodeURIComponent(chatId)}` : "/";
  const openChild = logs && chatId ? (id: string) => go(`${chatPath}/c/${encodeURIComponent(id)}`) : undefined;
  return (
    <SideChildren.Provider value={side}>
    <Layout
      wide={wide}
      skip={settings ? "Skip to Settings" : chatId ? "Skip to the chat" : undefined}
      waiting={waitingList(state.sessions, withNews(state.sessions))}
      none={state.sessions.length === 0}
      open={openChat}
      banner={(state.loaded || slow) && <Banner relay={state.relay.state} reason={state.relay.reason} stream={state.stream} />}
      list={<Sessions key={list.current} sessions={listed} launchers={state.launchers} listing={listing} pendingHosts={state.pendingHosts} scope={scope} open={openChat} go={goScope} selected={chatId} settings={toggleSettings} inSettings={settings} wide={wide} uploads={uploads} />}
      chat={settings ? <Settings back={() => go(before.current)} wide={wide} devices={state.devices} connected={state.relay.state === "ready"} /> : chatId && childId && session && logs ? <LiveSubagent key={`${chatId} ${childId}`} parent={session} childId={childId} wide={wide} back={() => go(chatPath)} /> : launchOf(chatId) ? <Starting key={chatId} launchId={launchOf(chatId)!} sessions={state.sessions} launchers={state.launchers.map((x) => x.session)} wide={wide} back={() => go(list.current)} open={(id) => go(`/s/${encodeURIComponent(id)}`, true)} /> : chatId ? <Chat key={chatId} openChild={openChild} id={chatId} session={session} chat={state.chat} loading={listing === "loading"} sessions={state.sessions} back={() => go(list.current)} wide={wide} open={(id) => go(`/s/${encodeURIComponent(id)}`)} follow={(id) => go(`/s/${encodeURIComponent(id)}`, true)} show={(s) => {
        if (!wide) return goScope(s);
        list.current = scopePath(s);
        setSideHidden(false);
        shown();
      }} /> : undefined}
    />
    </SideChildren.Provider>
  );
}

// Wide enough for the list and a chat side by side: a tablet either way
// up, or a computer's window; not a phone on its side, whose height is
// too little for the chat as it is.
const WIDE = "(min-width: 700px) and (min-height: 500px)";
export function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => {
    const m = matchMedia(WIDE);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

// On a phone, the list or the chat; wide, the list beside the chat (or
// beside a word on what to do, before one is chosen), unless it is hidden.
// Both are in the same place either way, so that crossing the width (a
// tablet turned, a window resized) or hiding the list keeps the chat's
// draft and the list's search; on a phone the list is only hidden while a
// chat is open.
export function Layout(p: { wide: boolean; banner: React.ReactNode; list: React.ReactNode; chat: React.ReactNode | undefined; skip?: string; waiting?: SessionView[]; none?: boolean; open?: (id: string) => void }) {
  const side = useSide();
  const shown = p.wide && !side.hidden;
  const main = useRef<HTMLElement>(null);
  return (
    <div className="fixed inset-x-0 top-app flex h-app flex-col bg-paper pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] text-ink">
      {/* The first stop of the Tab key beside the list, shown only then:
          straight to the chat's message box, or to the pane. */}
      {shown && p.chat && p.skip && (
        <a
          href="#main"
          className="sr-only z-50 rounded-lg bg-ink text-[14px] font-semibold text-paper shadow-[0_6px_20px_rgb(0_0_0/0.18)] focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:px-3.5 focus:py-2"
          onClick={(e) => {
            e.preventDefault();
            const box = main.current?.querySelector<HTMLElement>("textarea:not(:disabled)");
            (box ?? main.current)?.focus();
          }}
        >
          {p.skip}
        </a>
      )}
      {p.banner}
      <div
        className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)]"
        // The width it was given, as far as the window leaves room for it
        // (side.ts's sideWidth).
        style={shown ? { gridTemplateColumns: `max(280px, min(${side.width}px, calc(100% - 400px))) minmax(0, 1fr)` } : undefined}
      >
        <nav aria-label="Sessions" className={`relative min-h-0 flex-col ${shown ? "flex border-r border-rule" : p.wide || p.chat ? "hidden" : "flex"}`}>
          {p.list}
          {shown && <SideEdge />}
        </nav>
        {(p.wide || p.chat) && (
          <main ref={main} id="main" tabIndex={-1} className={`flex min-h-0 min-w-0 flex-col outline-none ${p.wide ? "bg-card" : ""}`}>
            {p.chat ?? <Choose waiting={p.waiting ?? []} none={p.none} open={p.open} />}
          </main>
        )}
      </div>
    </div>
  );
}

// Beside the list before a session is chosen, with it hidden the way to
// show it: the sessions waiting for the reader, asking first, each opening
// its chat (title.ts), or, with none, a word on what to do.
const SHOWN = 6;
// With no sessions at all (none), what starts one.
function Choose(p: { waiting: SessionView[]; none?: boolean; open?: (id: string) => void }) {
  const list = p.open ? p.waiting : [];
  return (
    <>
      {/* Where the chat's header has it, so that it stays put. */}
      <div className="flex min-h-12 flex-none items-center pl-1">
        <SideToggle />
      </div>
      {list.length === 0
        ? <p className="m-auto font-read text-base text-ink2 not-italic">{p.none ? (hostedMode() ? "A session's chat shows here once a computer runs one." : "No sessions yet: New, at the top of the list, starts one.") : "Choose a session to see its chat."}</p>
        : (
          <section className="m-auto flex w-full max-w-md flex-col gap-3 px-8" aria-labelledby="waiting">
            <h2 id="waiting" className="text-ink font-ui text-[17px] leading-[calc(1.75/1.25)] font-semibold">{waitingSaid(list.length)}</h2>
            <ul className="flex flex-col overflow-hidden border-rule rounded-xl border-0 bg-paper">
              {list.slice(0, SHOWN).map((s) => (
                <li key={s.id} className="border-t border-rule first:border-t-0">
                  <button className="grid min-h-12 w-full px-3 py-2 text-left hover:bg-wash items-center grid-cols-[32px_minmax(0,1fr)] gap-x-3" onClick={() => p.open!(s.id)}>
                    <Status on={s.working} compacting={s.compacting} asks={asks(s)} news />
                    <span className="min-w-0">
                      <span className="block truncate text-[15px] font-medium">{title(s)}</span>
                      <span className="block truncate text-[12.5px] text-ink2">{asks(s) ? "Asks you something" : "Finished"} · {hostOf(s)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {list.length > SHOWN && <p className="text-[13px] text-ink2">And {list.length - SHOWN} more in the list.</p>}
          </section>
        )}
    </>
  );
}

// While finding out whether signed in; saying so when the server is out
// of reach, as it is asked again.
export function Splash(p: { unreachable?: boolean }) {
  return (
    <div className="flex h-app items-center justify-center bg-paper">
      <div className="relative">
        <Mark />
        <div className="absolute top-full left-1/2 mt-6 w-72 -translate-x-1/2 text-center">
          <p className="text-[15px] text-ink2" role="status">{p.unreachable && "Can't reach PiRC's server. Trying again…"}</p>
          {p.unreachable && <button className="mt-3 min-h-11 rounded-full bg-wash px-5 text-[15px] font-semibold text-ink hover:bg-wash2" onClick={() => location.reload()}>Try now</button>}
        </div>
      </div>
    </div>
  );
}

export function Banner(p: { relay: string; reason?: string; stream: string }) {
  let text: string | undefined;
  let refused = false;
  if (p.stream !== "open") text = "Connecting to the server…";
  else if (p.relay === "refused") {
    text = `The relay refused this server${p.reason ? `: ${p.reason}` : ""}`;
    refused = true;
  } else if (p.relay !== "ready") text = `Reconnecting to the relay${p.reason ? `: ${p.reason}` : "…"}`;
  if (!text) return null;
  return (
    <div className={`flex flex-none items-center gap-2.5 border-rule py-2.5 border-0 text-[13.5px] leading-[calc(1.25/0.875)] mx-0 mt-0 mb-0 rounded-none px-4 font-medium ${refused ? "bg-block-wash text-block" : "bg-work-wash text-work"}`} role="status">
      {refused ? <span className="font-mono font-semibold">×</span> : <span className="size-3 flex-none animate-spin rounded-full border-[1.5px] border-current border-r-transparent" />}
      {text}
    </div>
  );
}
