// The live sessions, by host, then by the tmux session or herdr workspace
// they run in, each closed until opened, the most recent first; or one
// host's, or one group's, on a page of its own; or, with a search, every
// session there that matches. Each shows pi's name for it, its window's
// above it, when it last had a message, and whether it has news: finished
// since it was last open here.
import { memo, useEffect, useMemo, useReducer, useRef, useState } from "react";
import { rank } from "../../core/fuzzy.ts";
import type { PendingHostView, SessionUsageView, SessionView } from "../../core/view.ts";
import { JoinRequests } from "./Hosts.tsx";
import { useLayer } from "./layer.ts";
import { screenKeyboard } from "./viewport.ts";
import { launchable, LaunchSheet } from "./Launch.tsx";
import { connected, type Launcher, launchPlaces, unavailable, unlaunchable } from "./beside.ts";
import { Icon } from "./icons.tsx";
import { Marked } from "./Marked.tsx";
import { resubscribe } from "./Notify.tsx";
import { free, useKey, useKeys } from "./keys.ts";
import { compare, nextWaiting, Starts } from "../../core/order.ts";
import { markSeen, markUnseen, onSeen, withNews } from "./seen.ts";
import { live } from "./live.ts";
import type { Run } from "./chat.ts";
import { announce } from "./announce.ts";
import { Actions } from "./SessionSheets.tsx";
import { type RowAct, RowMenu, RowSheet, rowItems } from "./RowMenu.tsx";
import { useHold } from "./update.ts";
import { ago, details, title, where, windowOf } from "./names.ts";
import { useNow } from "./time.ts";
import { useRoving } from "./roving.ts";
import { foldSaid, rowSaid } from "./listsaid.ts";
import { Meter } from "./Usage.tsx";
import { costText, usageSaid } from "./usage.ts";
import { counted, Status, tone } from "./Status.tsx";
import type { Listing } from "./listing.ts";
import { useLook } from "./look.ts";
import { Invite } from "./Invite.tsx";
import { hostedMode } from "./mode.ts";

// Which hosts and groups are folded, kept in this browser only. Everything
// starts open.
const FOLDED_KEY = "pirc.sessions.folded";

function loadFolded(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(FOLDED_KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

function saveFolded(folded: Set<string>): void {
  try {
    localStorage.setItem(FOLDED_KEY, JSON.stringify([...folded]));
  } catch {
    // Not kept; it still works for this visit.
  }
}

interface Group {
  name: string;
  number: number;
  sessions: SessionView[];
}

// A host's sessions by the tmux session or herdr workspace they run in;
// those outside one come after, ungrouped. All in one says nothing, so
// they are listed as if ungrouped.
function groups(list: SessionView[], order: (a: SessionView, b: SessionView) => number): { groups: Group[]; loose: SessionView[] } {
  const by = new Map<string, Group>();
  const loose: SessionView[] = [];
  for (const s of list) {
    const g = s.place?.group;
    if (!g) {
      loose.push(s);
      continue;
    }
    const group = by.get(g) ?? { name: g, number: s.place?.groupNumber ?? Infinity, sessions: [] };
    group.sessions.push(s);
    by.set(g, group);
  }
  if (by.size === 1 && loose.length === 0) return { groups: [], loose: list.slice().sort(order) };
  for (const g of by.values()) g.sessions.sort(order);
  return {
    groups: [...by.values()].sort((a, b) => a.number - b.number || a.name.localeCompare(b.name)),
    loose: loose.sort(order),
  };
}

// The one tmux session or herdr workspace all of these run in, if so:
// then a host's list shows no group headers, and its own offers a new
// agent there.
function oneGroup(list: SessionView[]): string | undefined {
  const names = new Set(list.map((s) => s.place?.group));
  const [only] = names;
  return names.size === 1 && only ? only : undefined;
}

// What a search reads: the title, the first message, where it runs, its
// folder and model, and the latest message. A result marks what matched in
// the two it shows, the title and where it runs.
const searched = (s: SessionView) => `${title(s)} ${s.first ?? ""} ${where(s)} ${details(s)} ${s.last?.text ?? ""}`;
const whereAt = (s: SessionView) => title(s).length + 1 + (s.first ?? "").length + 1;

// Kept while the page is open, across visits to a chat.
const STARTS = new Starts();

const hostOf = (s: SessionView) => s.hostLabel || s.hostname;

// What a list shows: every session, one host's, or one group's of a host.
export interface Scope {
  host?: string;
  group?: string;
}

// Where a scope's list lives: /, /h/<host>, /h/<host>/<group>.
export function scopePath(scope: Scope): string {
  if (!scope.host) return "/";
  return `/h/${encodeURIComponent(scope.host)}${scope.group ? `/${encodeURIComponent(scope.group)}` : ""}`;
}

// The counts a list can be narrowed to (counted).
type Counted = "asking" | "working" | "done";

// A list of rows: plain in Quiet and Cockpit, on a card in Triage and
// Native.
const rows = "cards:mx-3 cards:divide-y cards:divide-rule cards:overflow-hidden cards:rounded-[14px] cards:border cards:border-rule cards:bg-card native:mx-4 native:border-0";

// Drawn again only when what it is given changes: not for each word of a
// reply in the chat beside it.
export const Sessions = memo(function Sessions(p: { sessions: SessionView[]; launchers?: Launcher[]; listing?: Listing; pendingHosts?: PendingHostView[]; scope: Scope; open: (id: string) => void; go: (scope: Scope) => void; selected?: string; settings?: () => void; inSettings?: boolean; wide?: boolean }) {
  const { host, group } = p.scope;
  const [query, setQuery] = useState("");
  useHold(query !== "");
  const [closed, setClosed] = useState(loadFolded);
  // A session read in the chat beside it is marked read here at once.
  const [, seen] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onSeen(seen), []);
  const now = useNow();
  // Where a new agent may open, while its sheet is up.
  const [beside, setBeside] = useState<{ places: SessionView[]; unable: string[]; why: Record<string, string> }>();
  useEffect(() => void resubscribe(), []);
  // Back from Settings, focus returns to its button, if nothing else has it.
  const settingsButton = useRef<HTMLButtonElement>(null);
  const wasInSettings = useRef(p.inSettings);
  useEffect(() => {
    if (wasInSettings.current && !p.inSettings && (document.activeElement === document.body || !document.activeElement)) settingsButton.current?.focus({ preventScroll: true });
    wasInSettings.current = p.inSettings;
  }, [p.inSettings]);
  const launching = useLayer(beside !== undefined, () => setBeside(undefined));
  // A row's menu: at the pointer (at), or held on a touch screen, a sheet;
  // then, as a sheet, the action picked from it that asks first.
  const [rowMenu, setRowMenu] = useState<{ id: string; at?: { x: number; y: number }; mode?: "rename" | "stop" | "launch" }>();
  const rowLayer = useLayer(rowMenu !== undefined && rowMenu.at === undefined, () => setRowMenu(undefined));
  const [notice, setNotice] = useState<{ text: string; bad?: boolean }>();
  useEffect(() => {
    if (!notice) return;
    announce(notice.text, notice.bad);
    const t = setTimeout(() => setNotice(undefined), 6000);
    return () => clearTimeout(t);
  }, [notice]);
  const menuOf = (s: SessionView, at?: { x: number; y: number }) => {
    if (!at) rowLayer.show();
    setRowMenu({ id: s.id, at });
  };
  const rowSession = rowMenu && p.sessions.find((s) => s.id === rowMenu.id);
  const run = (id: string): Run => async (name, body) => {
    try {
      const r = await live.command(id, name, body);
      if (!r.ok) setNotice({ text: `${r.code}: ${r.message}`, bad: true });
      return r;
    } catch (e) {
      setNotice({ text: (e as Error).message, bad: true });
      return undefined;
    }
  };
  const pick = (act: RowAct) => {
    const s = rowSession;
    if (!s || !rowMenu) return;
    const sheet = rowMenu.at === undefined;
    if (act === "rename" || act === "stop" || act === "launch") {
      if (!sheet) rowLayer.show();
      setRowMenu({ id: s.id, mode: act });
      return;
    }
    if (sheet) rowLayer.close();
    else setRowMenu(undefined);
    if (act === "read" && s.last) markSeen(s.id, s.last.at);
    if (act === "unread" && s.last) markUnseen(s.id, s.last.at);
    if (act === "abort") void run(s.id)("abort", {});
    if (act === "mute" || act === "unmute") void run(s.id)("mute", { muted: act === "mute" });
  };
  // From a group's plus, beside its newest pi that can; from the counts,
  // beside one of the list's, chosen in the sheet.
  // With [launchers], also through those machines' launchers, after their
  // groups (beside.ts).
  const launchFrom = (sessions: SessionView[], launchers: SessionView[] = []) => {
    launching.show();
    const away = launchersAway.filter((l) => sessions.some((s) => hostOf(s) === hostOf(l)));
    setBeside({ places: launchPlaces(sessions, launchers), unable: unlaunchable(sessions, [...launchers, ...away]), why: unavailable(sessions, away) });
  };
  // A button for a new agent beside the newest of these that can open one;
  // className places it in its header.
  const newAgent = (sessions: SessionView[], where: string, className = "", launchers: SessionView[] = []) => {
    const s = launchable(sessions) ?? launchers[0];
    return s && (
      <button className={`flex min-h-11 min-w-11 flex-none items-center justify-center text-ink2 hover:text-ink cards:text-accent cockpit:text-link ${className}`} onClick={() => launchFrom(sessions, launchers)} aria-label={`New agent in ${where}`} title={`New agent in ${where}`}>
        <Icon name="plus" className="size-[18px]" />
      </button>
    );
  };
  const news = withNews(p.sessions);
  const starts = STARTS.update(p.sessions);
  const order = compare(starts, title);
  const shown = p.sessions.filter((s) => (!host || hostOf(s) === host) && (!group || s.place?.group === group));
  // The launchers of the machines in view (none on a group's page), each a
  // way to start agents there; a machine with one and no sessions is
  // listed as having none.
  const launchers = group ? [] : (p.launchers ?? []).filter((l) => !host || hostOf(l.session) === host);
  const liveLaunchers = connected(launchers);
  // Launchers connected that cannot start agents, and say why.
  const launchersAway = launchers.filter((l) => !l.offlineSince && l.session.launcherUnavailable).map((l) => l.session);
  const launcherOf = (h: string) => launchers.find((l) => hostOf(l.session) === h);
  const startOn = (h: string) => connected(launchers.filter((l) => hostOf(l.session) === h));
  // Each session once (counted), so that they add up.
  const working = shown.filter((s) => counted(s, news.has(s.id)) === "working").length;
  const asking = shown.filter((s) => counted(s, news.has(s.id)) === "asking").length;
  const fresh = shown.filter((s) => counted(s, news.has(s.id)) === "done").length;
  // A count tapped shows only its sessions, under their hosts and groups,
  // all unfolded; tapped again, or "in all", shows every one. Kept while
  // the list is, and dropped when its count is down to none, so that the
  // list is never empty for it.
  const [only, setOnly] = useState<Counted>();
  // Adding a host, from the filter's menu.
  const [adding, setAdding] = useState(false);
  const addLayer = useLayer(adding, () => setAdding(false));
  // New: the title and counts give way to a line of what asks, a search and
  // a filter: beside the chat at the top, on a phone floating at the foot
  // (Dock), where Search shows the field.
  const plain = useLook() === "new";
  const [searching, setSearching] = useState(false);
  // While searching with the screen's keyboard up, the buttons at the foot
  // give the matches their room: Android's keyboard leaves them showing.
  const [searchKeyboard, setSearchKeyboard] = useState(false);
  useEffect(() => {
    const v = window.visualViewport;
    if (!searching || !v) return setSearchKeyboard(false);
    const fit = () => setSearchKeyboard(screenKeyboard());
    fit();
    v.addEventListener("resize", fit);
    return () => v.removeEventListener("resize", fit);
  }, [searching]);
  // Searching is a step in the history, so that the phone's back closes it.
  const searchLayer = useLayer(searching, () => {
    setSearching(false);
    setQuery("");
  });
  const openSearch = () => {
    if (!searching) {
      searchLayer.show();
      setSearching(true);
    }
    requestAnimationFrame(() => search.current?.querySelector("input")?.focus());
  };
  const closeSearch = () => {
    setQuery("");
    if (searching) searchLayer.close();
  };
  const filter = only && { asking, done: fresh, working }[only] > 0 ? only : undefined;
  const listedHere = filter ? shown.filter((s) => counted(s, news.has(s.id)) === filter) : shown;
  // What is folded while a count shows, starting with nothing.
  const [shut, setShut] = useState<Set<string>>(new Set());
  const choose = (c: Counted | undefined) => {
    setOnly(c === filter ? undefined : c);
    setShut(new Set());
  };
  // A fold chosen here is kept: closed (its key) or opened ("+" and its
  // key). Otherwise everything starts open but, in New, a group whose
  // sessions have all been quiet for a week.
  const isOpen = (key: string, quiet = false) => (filter ? !shut.has(key) : closed.has(key) ? false : closed.has(`+${key}`) ? true : !quiet);
  const toggle = (key: string, quiet = false) => {
    if (filter) {
      const next = new Set(shut);
      if (!next.delete(key)) next.add(key);
      return setShut(next);
    }
    const open = isOpen(key, quiet);
    const next = new Set(closed);
    next.delete(key);
    next.delete(`+${key}`);
    if (open) next.add(key);
    else if (quiet) next.add(`+${key}`);
    setClosed(next);
    saveFolded(next);
  };
  const hosts = new Map<string, SessionView[]>();
  for (const s of listedHere) hosts.set(hostOf(s), [...(hosts.get(hostOf(s)) ?? []), s]);
  // The machines with a launcher and no sessions, but for a count shown.
  const empty = filter ? [] : launchers.filter((l) => !hosts.has(hostOf(l.session)));
  const why = (h: string, l: Launcher) => setNotice({ text: l.offlineSince ? `Can't start agents on ${h}: it has been offline since ${since(l.offlineSince, now)}.` : `Can't start agents on ${h}: ${l.session.launcherUnavailable}`, bad: true });
  const found = useMemo(() => (query.trim() ? rank(query, listedHere, searched) : []),
    // listedHere is derived from these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query, p.sessions, host, group, filter]);
  const row = (s: SessionView, window?: string) => <Row key={s.id} session={s} window={window} open={p.open} menu={menuOf} news={news.has(s.id)} now={now} selected={s.id === p.selected} dense={p.wide} />;
  // Each with its window's name above its own, the most recent first.
  const listed = (sessions: SessionView[], className = "") => (
    <ul className={`${rows} ${className}`}>
      {sessions.slice().sort(order).map((s) => row(s, windowOf(s)))}
    </ul>
  );
  // A host's groups, each folding, and the sessions in none.
  const body = (h: string, list: SessionView[]) => {
    const { groups: gs, loose } = groups(list, order);
    return (
      <>
        {gs.map((g) => {
          const groupKey = `g:${h}/${g.name}`;
          return (
            <div key={g.name}>
              <div data-line className="flex min-h-11 items-center pr-5">
                <button className="flex min-h-11 max-w-[60%] items-center gap-2.5 pl-5 text-left native:pl-8 cockpit:pl-[30px]" onClick={() => p.go({ host: h, group: g.name })} aria-label={`Open ${g.name}`}>
                  <span className="truncate text-xs font-semibold tracking-[0.12em] text-ink2 uppercase underline-offset-4 hover:underline cards:font-mono cards:text-[13px] cards:font-medium cards:tracking-normal cards:normal-case native:font-ui native:text-[15px] native:font-semibold native:text-ink cockpit:font-mono cockpit:font-medium cockpit:tracking-normal cockpit:normal-case">{g.name}</span>
                </button>
                {/* Beside the name, so that the chevron is at the end whether or
                    not there is a plus. */}
                {newAgent(g.sessions, g.name)}
                <button className="flex min-h-11 flex-1 items-center gap-2.5 pl-2.5 text-left" onClick={() => toggle(groupKey)} aria-expanded={isOpen(groupKey)} aria-label={foldSaid(g.name, { ...tally(g.sessions, news), sessions: g.sessions.length })}>
                  <Counts sessions={g.sessions} news={news} />
                  <span className="flex-1 border-t border-rule cards:border-transparent cockpit:border-transparent" />
                  <Chevron open={isOpen(groupKey)} />
                </button>
              </div>
              {isOpen(groupKey) && listed(g.sessions)}
            </div>
          );
        })}
        {loose.length > 0 && listed(loose, gs.length ? "cards:mt-2" : "pt-1.5")}
      </>
    );
  };
  // Once the header has scrolled under where the bar is, as the search
  // reaches it, the bar shows the title in one line, held at the top over
  // the list.
  const box = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLElement>(null);
  const lines = useRef<HTMLDivElement>(null);
  useRoving(lines);
  const [folded, setFolded] = useState(false);
  useEffect(() => {
    const root = box.current;
    const h = heading.current;
    if (!root || !h) return;
    const seen = new IntersectionObserver(([e]) => {
      // Hidden (a chat over the list on a phone) says nothing.
      if (e.boundingClientRect.height === 0 || !e.rootBounds) return;
      setFolded(!e.isIntersecting && e.boundingClientRect.top < e.rootBounds.top);
    }, { root, rootMargin: `-${BAR}px 0px 0px 0px` });
    seen.observe(h);
    return () => seen.disconnect();
  }, []);
  // A host's name is held under the search while its sessions scroll by,
  // until the next host's pushes it away: where the search ends, as each
  // look draws it, kept as --held.
  const search = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const root = box.current;
    const el = search.current;
    if (!root || !el) return;
    const measure = () => root.style.setProperty("--held", `${BAR + el.offsetHeight}px`);
    measure();
    const sized = new ResizeObserver(measure);
    sized.observe(el);
    return () => sized.disconnect();
  }, [shown.length > 0]);
  // j and k move through the rows shown, Enter opening one as a click
  // would; n opens the next session waiting. Not while the list is hidden
  // behind a chat.
  const keys = useKeys();
  useKey(keys, (e) => {
    if (!free(e) || !["j", "k", "n"].includes(e.key)) return;
    const root = box.current;
    if (!root || root.offsetParent === null) return;
    e.preventDefault();
    if (e.key === "n") {
      const s = nextWaiting(shown, news, order, p.selected);
      if (s) p.open(s.id);
      return;
    }
    const rows = [...root.querySelectorAll<HTMLElement>("[data-row]")];
    if (rows.length === 0) return;
    const at = rows.indexOf(document.activeElement as HTMLElement);
    const from = at >= 0 ? at : rows.findIndex((r) => r.getAttribute("aria-current"));
    const to = from < 0 ? (e.key === "j" ? 0 : rows.length - 1) : Math.min(rows.length - 1, Math.max(0, from + (e.key === "j" ? 1 : -1)));
    rows[to].focus();
  });
  // / goes to the search, shown first where it hides.
  useKey(keys, (e) => {
    if (e.key !== "/" || !free(e)) return;
    const root = box.current;
    if (!root || root.offsetParent === null || shown.length === 0) return;
    e.preventDefault();
    openSearch();
  });
  // ? opens Settings, which lists the keys; even with a chat over the list.
  useKey(keys, (e) => {
    if (e.key !== "?" || !free(e) || !p.settings || p.inSettings) return;
    e.preventDefault();
    p.settings();
  });
  const up: Scope | undefined = group ? { host } : host ? {} : undefined;
  // Enter opens the best match; Escape clears the search, then hides it.
  const searchKeys = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && found[0]) p.open(found[0].item.id);
    if (e.key !== "Escape") return;
    // The search's own step answers Escape once nothing is typed.
    if (query) e.stopPropagation();
    else if (!searching) return;
    else e.preventDefault();
    if (query) setQuery("");
    else closeSearch();
  };
  // A count is a button: its wider target a margin of its own that moves
  // nothing; the one showing, ringed.
  const chip = "relative forced-colors:aria-pressed:underline before:absolute before:-inset-x-1 before:-inset-y-2.5 before:content-[''] aria-pressed:underline aria-pressed:decoration-2 aria-pressed:underline-offset-4 cards:aria-pressed:no-underline cards:aria-pressed:ring-2 cards:aria-pressed:ring-current cards:aria-pressed:ring-inset";
  const pill = "cards:inline-flex cards:h-[26px] cards:items-center cards:rounded-full cards:border cards:border-rule cards:bg-card cards:px-2.5 cards:text-[13px] native:border-0";
  // What both trees show: hosts asking to join and a launcher's update;
  // the list while it comes, or none; the sheets and menus over it.
  const joined = (
    <>
      <JoinRequests hosts={p.pendingHosts ?? []} />
      {host && !group && launcherOf(host)?.session.updateAvailable && (
        <p className="mx-5 mb-1 rounded-xl bg-wash px-3.5 py-2.5 text-[14px] text-ink2 cards:mx-3 cockpit:mx-3.5 cockpit:font-mono cockpit:text-[13px]">
          PiRC {launcherOf(host)!.session.updateAvailable} is available on {host} · run <code className="font-mono text-ink">pi update</code> there ·{" "}
          <a className="text-ink underline decoration-ink3 underline-offset-[3px]" href="https://github.com/pirc-dev/pirc/releases" target="_blank" rel="noopener noreferrer">What's new</a>
        </p>
      )}
    </>
  );
  const none = (
    <>
      {/* None yet is not none: grey rows while the list comes, and
          nothing while the relay is out of reach (the banner says why). */}
      {shown.length === 0 && p.listing === "loading" && <Pending />}
      {shown.length === 0 && host && !group && launcherOf(host) && (
        <div className="flex flex-col items-start gap-2.5 px-8 py-16">
          <h2 className="font-read text-2xl">No agents running</h2>
          <p className="font-read leading-relaxed text-ink2">{off(launcherOf(host)!) ? startsWord(launcherOf(host)!, now) : `Start one on ${host}.`}</p>
          <button
            className={`mt-2 h-11 rounded-full px-5 text-[15.5px] font-semibold text-paper bg-ink cards:rounded-[14px] cards:bg-accent cards:text-on-accent cockpit:rounded-[10px] cockpit:bg-accent cockpit:text-on-accent ${off(launcherOf(host)!) ? "opacity-40" : ""}`}
            aria-label={off(launcherOf(host)!) ? `New agent on ${host}, unavailable: ${unavailableWord(launcherOf(host)!, now)}` : `New agent on ${host}`}
            onClick={() => (off(launcherOf(host)!) ? why(host, launcherOf(host)!) : launchFrom([], startOn(host)))}
          >
            New agent
          </button>
        </div>
      )}
      {shown.length === 0 && (p.listing ?? "listed") === "listed" && !(host && launcherOf(host)) && empty.length === 0 && (
        <div className="flex flex-col gap-2.5 px-8 py-20">
          <h2 className="font-read text-2xl">{host ? `No pi sessions ${group ? `in ${group}` : `on ${host}`} now.` : "No pi sessions are running."}</h2>
          {!host && <p className="max-w-[30ch] font-read leading-relaxed text-ink2">Start pi with the PiRC extension on any of your machines and it appears here.</p>}
        </div>
      )}
    </>
  );
  const overlays = (
    <>
      {adding && <Invite role="host" close={addLayer.close} />}
      {beside && <LaunchSheet beside={beside.places[0]} places={beside.places} unable={beside.unable} why={beside.why} close={launching.close} open={p.open} />}
      {rowMenu && rowSession && (rowMenu.mode
        ? <Actions session={rowSession} run={run(rowSession.id)} close={rowLayer.close} say={(text) => setNotice({ text })} open={p.open} start={rowMenu.mode} />
        : rowMenu.at
        ? <RowMenu session={rowSession} items={rowItems(rowSession, news.has(rowSession.id), true)} at={rowMenu.at} pick={pick} close={(refocus) => {
          setRowMenu(undefined);
          if (refocus) document.querySelector<HTMLElement>(`[data-row="${CSS.escape(rowSession.id)}"]`)?.focus();
        }} />
        : <RowSheet session={rowSession} items={rowItems(rowSession, news.has(rowSession.id), true)} pick={pick} close={rowLayer.close} />)}
      {notice && (
        <div role="presentation" className={`edge fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 mx-auto max-w-md rounded-xl px-4 py-2.5 text-[14px] shadow-[0_8px_30px_rgb(0_0_0/0.18)] ring-1 ring-rule ${notice.bad ? "bg-card text-block" : "bg-card text-ink"}`} onClick={() => setNotice(undefined)}>
          {notice.text}
        </div>
      )}
    </>
  );
  if (plain) {
    const dense = p.wide ?? false;
    const label = { asking: "Asking", done: "New", working: "Working" };
    // On a phone, a folder's sessions on a card of their own, a rule
    // between each, as Settings' lists are.
    const card = dense ? "px-1.5" : "mx-3.5 mb-2.5 overflow-hidden rounded-[22px] bg-card [&>li+li]:before:absolute [&>li+li]:before:top-0 [&>li+li]:before:right-4 [&>li+li]:before:left-[60px] [&>li+li]:before:h-px [&>li+li]:before:origin-top [&>li+li]:before:scale-y-50 [&>li+li]:before:bg-rule [&>li+li]:before:content-['']";
    const flat = (sessions: SessionView[]) => <ul className={card}>{sessions.slice().sort(order).map((s) => row(s))}</ul>;
    const quiet = (list: SessionView[]) => list.every((s) => !counted(s, news.has(s.id)) && now - recent(s) > QUIET_MS);
    // A new agent from a heading: on a computer, shown while the heading is
    // pointed at or has the focus; on a touch screen, always.
    const plus = (sessions: SessionView[], at: string, from: SessionView[] = []) => (launchable(sessions) ?? from[0]) && (
      <button
        className={`grid flex-none place-items-center rounded-md text-ink3 hover:text-ink ${dense ? "mr-1 size-6 opacity-0 group-focus-within/h:opacity-100 group-hover/h:opacity-100 [@media(hover:none)]:opacity-100" : "size-11"}`}
        onClick={() => launchFrom(sessions, from)}
        aria-label={`New agent in ${at}`}
        title={`New agent in ${at}`}
      >
        {dense
          ? <Icon name="plus" className="size-3.5" />
          : <span className="grid size-[21px] place-items-center rounded-full ring-[1.5px] ring-current" aria-hidden="true"><Icon name="plus" className="size-3" /></span>}
      </button>
    );
    // A host's or group's name, which folds it; folded, how many it hides.
    // On a phone, as Rex's: the host's name large, a folder's small and
    // grey, each with its plus and a chevron at the end; folded, a dot for
    // what needs you inside, and a host's count.
    const fold = (key: string, name: string, list: SessionView[], host: boolean, add?: React.ReactNode, still = false) => {
      const open = isOpen(key, still);
      const flip = () => toggle(key, still);
      if (!dense) {
        // A host's name stays at the top while its sessions scroll under
        // it, on the page's paper, until the next host's pushes it off.
        return (
          <div data-line className={`flex items-center pr-2 ${host ? "sticky top-0 z-[5] mt-3 min-h-12 bg-paper pl-6" : "min-h-11 pl-6"}`}>
            <button
              className={`flex min-w-0 flex-1 items-center gap-2 self-stretch text-left ${host ? "text-[18px] font-semibold tracking-[-0.015em] text-ink" : "text-[14.5px] text-ink3"}`}
              onClick={flip}
              aria-expanded={open}
              aria-label={foldSaid(name, { ...tally(list, news), sessions: list.length })}
            >
              <span className="truncate">{name}</span>
              {!open && <Hint sessions={list} news={news} />}
              {!open && host && <span className="text-[13px] font-normal text-ink3 tabular-nums">{list.length}</span>}
            </button>
            {add}
            <button className="grid size-11 flex-none place-items-center text-ink3" onClick={flip} tabIndex={-1} aria-hidden="true">
              <svg viewBox="0 0 24 24" className={`size-[18px] fill-none stroke-current stroke-[1.7] transition-transform ${open ? "rotate-90" : ""}`}><path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" /></svg>
            </button>
          </div>
        );
      }
      return (
        <div data-line className={`group/h flex items-center ${dense ? "mx-1.5 rounded-md hover:bg-wash" : ""} ${host ? (dense ? "mt-2.5" : "mt-3") : ""}`}>
          <button
            className={`flex min-w-0 flex-1 items-center text-left ${dense ? "min-h-7 px-2.5 text-[12px]" : "min-h-10 px-4 text-[13px]"} ${host ? "font-semibold text-ink2" : "text-ink3"}`}
            onClick={flip}
            aria-expanded={open}
            aria-label={foldSaid(name, { ...tally(list, news), sessions: list.length })}
          >
            <span className="flex min-w-0 items-baseline gap-1.5">
              <span className="truncate">{name}</span>
              {!open && <span className="flex-none font-normal text-ink3">· {list.length} hidden</span>}
            </span>
          </button>
          {add}
        </div>
      );
    };
    const pad = dense ? "px-4" : "px-4";
    const latest = (list: readonly SessionView[]) => Math.max(0, ...list.map(recent));
    const machines = [...hosts.entries(), ...empty.map((l) => [hostOf(l.session), [] as SessionView[]] as const)].sort(([a, x], [b, y]) => latest(y) - latest(x) || a.localeCompare(b)).map(([h, list]) => {
      const idle = list.length === 0 && launcherOf(h);
      if (idle) {
        return (
          <section key={h}>
            <h2 className={dense ? "mt-2.5 px-4 text-[12px] leading-7 font-semibold text-ink2" : "mt-3 pl-6 text-[18px] leading-[48px] font-semibold tracking-[-0.015em]"}>{h}</h2>
            <p className={`${pad} ${dense ? "pl-[38px] text-[12.5px]" : "pl-6 text-[14px]"} pb-1 text-ink3`}>
              {off(idle)
                ? `Can't start one: ${unavailableWord(idle, now)}`
                : <>No agents. <button className="text-accent hover:underline new:font-medium new:underline new:decoration-ink3 new:underline-offset-[3px]" onClick={() => launchFrom([], startOn(h))} aria-label={`Start an agent on ${h}`}>Start one</button></>}
            </p>
          </section>
        );
      }
      const hostKey = `h:${h}`;
      const { groups: gs, loose } = groups(list, order);
      return (
        <section key={h}>
          {fold(hostKey, h, list, true, oneGroup(list) ? plus(list, oneGroup(list)!, startOn(h)) : undefined)}
          {isOpen(hostKey) && (
            <>
              {/* Those in no folder first, straight under the host's name,
                  so that they read as the host's own rather than the last
                  folder's. */}
              {loose.length > 0 && flat(loose)}
              {gs.map((g) => {
                const key = `g:${h}/${g.name}`;
                return (
                  <div key={g.name}>
                    {fold(key, g.name, g.sessions, false, plus(g.sessions, g.name), !dense && quiet(g.sessions))}
                    {isOpen(key, !dense && quiet(g.sessions)) && flat(g.sessions)}
                  </div>
                );
              })}
            </>
          )}
        </section>
      );
    });
    const results = (
      <>
        <p className={`${dense ? "px-4 pt-2" : "px-6 pt-1"} pb-1.5 text-[12.5px] text-ink3`}>
          {found.length === 0 ? `No session matches “${query.trim()}”` : `${found.length} ${found.length === 1 ? "match" : "matches"}, best first`}
        </p>
        <ul className={card}>{found.map(({ item: s, match }) => <Row key={s.id} session={s} open={p.open} menu={menuOf} matched={new Set(match.positions)} news={news.has(s.id)} now={now} selected={s.id === p.selected} dense={dense} at={placeOf(s)} />)}</ul>
      </>
    );
    const everyone = (
      <>
        <p className="px-6 pt-1 pb-1.5 text-[12.5px] text-ink3">Most recent first</p>
        <ul className={card}>{listedHere.slice().sort((a, b) => recent(b) - recent(a)).map((s) => <Row key={s.id} session={s} open={p.open} menu={menuOf} news={news.has(s.id)} now={now} selected={s.id === p.selected} at={placeOf(s)} />)}</ul>
      </>
    );
    // What asks, the one colour on the list; tapped, only those. While a
    // filter shows, the same line says which and undoes it.
    const ask = filter
      ? (
        <span className="flex items-baseline gap-1.5">
          <span className={`font-semibold ${filter === "asking" ? "text-attn" : "text-ink"}`}>{label[filter]}</span>
          <span className="text-ink3" aria-hidden="true">·</span>
          <button className="text-ink2 hover:underline" onClick={() => choose(undefined)}>Show all</button>
        </span>
      )
      : asking > 0
      ? (
        <button className="flex items-center gap-1.5 font-semibold text-attn hover:underline" onClick={() => choose("asking")} aria-label={`${asking} asking: show only these`}>
          <span className="size-[7px] rounded-full bg-attn" aria-hidden="true" />{asking} asking
        </button>
      )
      : undefined;
    const back = up && (
      <button className={`-ml-1 flex items-center gap-0.5 text-ink2 hover:text-ink ${dense ? "min-h-7 text-[12.5px]" : "min-h-11 text-[15px]"}`} onClick={() => p.go(up)}>
        <Icon name="back" className={dense ? "size-4" : "size-5"} />{group ? host : "Sessions"}
      </button>
    );
    const field = (
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={searchKeys}
        placeholder={dense ? "Search" : `Search ${listedHere.length} agent${listedHere.length === 1 ? "" : "s"}`}
        aria-label="Search sessions"
        aria-keyshortcuts="/"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        enterKeyHint="go"
        className={`min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-ink3 [&::-webkit-search-cancel-button]:hidden ${dense ? "text-[13px]" : "text-base"}`}
      />
    );
    const counts = { asking, done: fresh, working, all: shown.length };
    const machinesOf = { word: hostedMode() ? "computer" : "host", list: [...new Set(p.sessions.map(hostOf))].sort((a, b) => a.localeCompare(b)).map((h) => ({ name: h, count: p.sessions.filter((s) => hostOf(s) === h).length })), at: host, pick: (h?: string) => p.go(h ? { host: h } : {}), add: () => {
      // A hosted account's computers are added from the phone.
      if (hostedMode()) return setNotice({ text: "Your phone adds computers: in the PiRC app's settings." });
      addLayer.show();
      setAdding(true);
    } };
    const start = launchable(shown) || liveLaunchers.length > 0 ? () => launchFrom(shown, liveLaunchers) : undefined;
    if (dense) {
      return (
        <div className="flex min-h-0 flex-1 flex-col bg-paper">
          <div className="flex-none px-3 pt-3 pb-1">
            {back}
            <div className="flex items-center gap-1.5">
              <div ref={search} className="flex min-w-0 flex-1"><label className="flex h-[30px] min-w-0 flex-1 items-center gap-1.5 rounded-[7px] bg-wash px-2 text-ink3 focus-within:ring-2 focus-within:ring-accent/40">
                <Icon name="search" className="size-3.5 flex-none" />
                {field}
                {query
                  ? <button className="grid size-5 flex-none place-items-center text-ink3 hover:text-ink" onClick={() => setQuery("")} aria-label="Clear the search"><Icon name="close" className="size-3.5" /></button>
                  : <kbd className="flex-none rounded border border-rule bg-card px-1 font-mono text-[11px] leading-4 text-ink3" aria-hidden="true">/</kbd>}
              </label></div>
              {start && (
                <button className="flex h-[30px] flex-none items-center gap-1 rounded-[7px] bg-brand px-2.5 text-[13px] font-semibold text-on-brand" onClick={start} aria-label="New agent" title="New agent">
                  <Icon name="plus" className="size-3.5" />New
                </button>
              )}
            </div>
            {shown.length > 0 && (
              <div className="flex min-h-8 items-center justify-between px-1 text-[12.5px]">
                {ask ?? <span />}
                <FilterMenu counts={counts} filter={filter} choose={choose} machines={machinesOf} below>
                  {(open, toggleMenu) => (
                    <button className={`flex min-h-7 items-center gap-1 rounded-md px-1.5 hover:bg-wash ${open || filter ? "text-ink" : "text-ink3"}`} onClick={toggleMenu} aria-haspopup="menu" aria-expanded={open} aria-label={`Show: ${filter ? label[filter] : "all"}`}>
                      {filter ? label[filter] : "All"}
                      <svg viewBox="0 0 10 10" className="size-2.5 fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>
                    </button>
                  )}
                </FilterMenu>
              </div>
            )}
          </div>
          <div ref={box} className="min-h-0 flex-1 overflow-y-auto pb-3">
            {joined}
            {none}
            <div ref={lines}>{query.trim() ? results : machines}</div>
          </div>
          <div className="flex flex-none items-center gap-2 border-t border-rule px-2 py-1">
            {p.settings && (
              <button ref={settingsButton} className="flex min-h-8 items-center gap-1.5 rounded-md px-2 text-[12.5px] text-ink2 hover:bg-wash hover:text-ink aria-pressed:bg-wash aria-pressed:text-ink" onClick={p.settings} aria-pressed={p.inSettings ?? false}>
                <Icon name="settings" className="size-4" />Settings
              </button>
            )}
          </div>
          {overlays}
        </div>
      );
    }
    return (
      <div ref={box} className="flex flex-1 flex-col overflow-y-auto bg-paper">
        <header ref={heading} className="px-4 pt-2">
          {back}
          {ask && <div className="flex min-h-9 items-center text-[13px]">{ask}</div>}
        </header>
        {joined}
        {shown.length > 0 && (searching || query) && (
          <div className="sticky top-0 z-10 flex items-center gap-2 bg-paper px-4 pt-1 pb-2">
            <div ref={search} className="flex min-w-0 flex-1"><label className="flex h-[42px] min-w-0 flex-1 items-center gap-2 rounded-full bg-card px-3.5 text-ink3">
              <Icon name="search" className="size-4 flex-none" />
              {field}
            </label></div>
            <button className="min-h-11 text-[15px] text-ink" onClick={closeSearch}>Cancel</button>
          </div>
        )}
        {none}
        <div ref={lines}>{query.trim() ? results : searching ? everyone : machines}</div>
        {!searchKeyboard && (
          <Dock
            settings={p.settings}
            inSettings={p.inSettings}
            search={openSearch}
            counts={counts}
            filter={filter}
            choose={choose}
            machines={machinesOf}
            launch={start}
          />
        )}
        {overlays}
      </div>
    );
  }
  return (
    <div ref={box} className="flex-1 overflow-y-auto pb-[env(safe-area-inset-bottom)]">
      <Bar folded={folded} title={group ?? host ?? "Sessions"} asking={asking} fresh={fresh} working={working} top={() => box.current?.scrollTo({ top: 0, behavior: "smooth" })} />
      <header ref={heading} className="px-5 pt-3 cards:px-4 cockpit:px-3.5">
        <div className={`flex min-h-8 items-center text-xs font-semibold tracking-[0.12em] text-ink2 uppercase ${up ? "" : "cards:hidden cockpit:hidden"}`}>
          {up
            ? (
              <button className="-ml-1 flex min-h-11 items-center gap-0.5 text-[15px] font-normal tracking-normal normal-case cards:text-[16px] cards:text-accent cockpit:font-mono cockpit:text-sm" onClick={() => p.go(up)}>
                <Icon name="back" className="size-5" />{group ? host : "Sessions"}
              </button>
            )
            : new Date(now).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" })}
        </div>
        <div className="flex items-center gap-2">
          <h1 className={`mt-0.5 mb-1.5 min-w-0 flex-1 truncate font-read text-[34px] leading-tight tracking-[-0.015em] cards:mb-2.5 cards:text-[28px] cards:font-[650] cards:tracking-[-0.03em] native:text-[34px] native:font-bold native:tracking-[0.01em] cockpit:mt-1 cockpit:mb-1 cockpit:font-mono cockpit:text-[22px] cockpit:font-bold cockpit:tracking-[-0.02em] ${host && !group ? "italic cards:not-italic cockpit:not-italic" : ""} ${group ? "cards:font-mono cards:text-[24px] cards:font-medium cards:tracking-normal native:font-ui native:text-[28px] native:font-bold cockpit:text-[20px]" : ""}`}>{group ?? host ?? "Sessions"}</h1>
          {!host && p.settings && (
            <button ref={settingsButton} className="-mr-2.5 flex min-h-11 min-w-11 flex-none items-center justify-center rounded-full text-ink2 hover:text-ink aria-pressed:bg-wash aria-pressed:text-ink cards:text-accent cockpit:rounded-md cockpit:text-link" onClick={p.settings} aria-label={p.inSettings ? "Close settings" : "Settings"} title={p.inSettings ? "Close settings" : "Settings"} aria-pressed={p.inSettings ?? false}>
              <Icon name="settings" className="size-[22px]" />
            </button>
          )}
        </div>
        {shown.length > 0 && (
          <p className="flex flex-wrap items-center gap-3 text-sm text-ink2 cards:gap-1.5 cockpit:font-mono cockpit:text-[13px]">
            {asking > 0 && <button className={`${tone.asking} ${pill} ${chip} native:bg-accent-soft`} aria-pressed={filter === "asking"} title="Show only these" onClick={() => choose("asking")}><Sym>?</Sym><b className="font-mono font-semibold">{asking}</b>{"\u00a0"}asking</button>}
            {fresh > 0 && <button className={`${tone.done} ${pill} ${chip} native:bg-done-wash`} aria-pressed={filter === "done"} title="Show only these" onClick={() => choose("done")}><Sym>✓</Sym><b className="font-mono font-semibold">{fresh}</b>{"\u00a0"}new</button>}
            {working > 0 && <button className={`${tone.working} ${pill} ${chip} native:bg-work-wash`} aria-pressed={filter === "working"} title="Show only these" onClick={() => choose("working")}><Sym>◐</Sym><b className="font-mono font-semibold">{working}</b>{"\u00a0"}working</button>}
            <button className={`${pill} ${chip} native:bg-wash`} aria-pressed={!filter} title="Show every session" onClick={() => choose(undefined)}><b className="font-mono font-semibold cockpit:font-medium">{shown.length}</b>{"\u00a0"}in all</button>
            {(launchable(shown) || liveLaunchers.length > 0) && (
              // The counts' size, its wider target a margin of its own
              // that moves nothing.
              <button className={`${pill} relative inline-flex items-center gap-1 text-ink before:absolute before:-inset-x-1.5 before:-inset-y-2.5 before:content-[''] cards:text-accent native:bg-wash cockpit:text-link`} onClick={() => launchFrom(shown, liveLaunchers)}>
                <Icon name="plus" className="size-3.5" />New agent
              </button>
            )}
          </p>
        )}
      </header>
      {joined}
      {shown.length > 0 && (
        <div ref={search} className="sticky top-11 z-10 bg-paper px-5 pt-3 pb-1 cards:px-3 cards:pt-2 cards:pb-1.5 native:px-4 cockpit:px-3.5 cockpit:pt-2.5 cockpit:pb-1.5">
          <label className="flex h-11 items-center gap-2.5 border-b border-rule text-ink3 focus-within:border-ink focus-within:text-ink cards:h-[46px] cards:gap-2 cards:rounded-full cards:border cards:bg-card cards:px-4 cards:focus-within:border-accent cards:focus-within:text-ink3 cards:focus-within:ring-3 cards:focus-within:ring-accent-soft native:h-[38px] native:rounded-[11px] native:border-0 native:bg-wash native:px-2.5 native:focus-within:ring-0 cockpit:h-10 cockpit:gap-2 cockpit:rounded-lg cockpit:border cockpit:bg-card cockpit:px-3 cockpit:focus-within:border-accent">
            <Icon name="search" className="size-4" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={searchKeys}
              placeholder={`Search ${listedHere.length}${filter ? ` ${filter === "done" ? "new" : filter}` : ""} session${listedHere.length === 1 ? "" : "s"}${group ? ` in ${group}` : host ? ` on ${host}` : ""}`}
              aria-label="Search sessions"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              className="min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink3 native:text-[17px] cockpit:font-mono cockpit:text-sm cockpit:touch:text-base!"
            />
            {query && <button className="min-h-11 text-[15px] text-ink cards:text-accent cockpit:font-mono cockpit:text-[13px] cockpit:text-link" onClick={() => setQuery("")}>Cancel</button>}
          </label>
        </div>
      )}
      {none}
      {/* One stop of the Tab key, the arrows inside it (roving.ts). */}
      <div ref={lines}>
      {query.trim()
        ? (
          <>
            <p className="px-5 pt-3.5 pb-1 text-[11.5px] font-semibold tracking-[0.14em] text-ink2 uppercase">
              {found.length === 0 ? `No session matches “${query.trim()}”` : `${found.length} ${found.length === 1 ? "match" : "matches"}, best first`}
            </p>
            <ul className={rows}>{found.map(({ item: s, match }) => <Row key={s.id} session={s} open={p.open} menu={menuOf} matched={new Set(match.positions)} news={news.has(s.id)} now={now} selected={s.id === p.selected} />)}</ul>
          </>
        )
        : group
        ? listed(listedHere, "pt-1.5 cards:pt-0")
        : host
        ? <div className="pt-1">{body(host, listedHere)}</div>
        : [...hosts.entries(), ...empty.map((l) => [hostOf(l.session), [] as SessionView[]] as const)].sort(([a], [b]) => a.localeCompare(b)).map(([h, list]) => {
          const hostKey = `h:${h}`;
          const none = list.length === 0 && launcherOf(h);
          if (none) {
            return (
              <section key={h} className="pb-1">
                <div data-line className="flex items-baseline pr-5">
                  <button className="min-w-0 max-w-[60%] pt-4.5 pb-1 pl-5 text-left native:pl-8 cockpit:pl-3.5" onClick={() => p.go({ host: h })} aria-label={`Open ${h}`}>
                    <h2 className="truncate font-read text-[21px] font-medium italic underline-offset-4 hover:underline cards:text-[17px] cards:font-[650] cards:tracking-[-0.01em] cards:not-italic native:text-[13px] native:font-normal native:tracking-[0.03em] native:text-ink2 native:uppercase cockpit:font-mono cockpit:text-[13px] cockpit:font-bold cockpit:tracking-[0.06em] cockpit:not-italic cockpit:uppercase">{h}</h2>
                  </button>
                </div>
                <NoAgents host={h} launcher={none} now={now} start={() => launchFrom([], startOn(h))} why={() => why(h, none)} />
              </section>
            );
          }
          return (
            <section key={h} className="pb-1">
              <div data-line className="sticky top-(--held) z-[5] flex items-baseline bg-paper pr-5">
                <button className="min-w-0 max-w-[60%] pt-4.5 pb-1 pl-5 text-left native:pl-8 cockpit:pl-3.5" onClick={() => p.go({ host: h })} aria-label={`Open ${h}`}>
                  <h2 className="truncate font-read text-[21px] font-medium italic underline-offset-4 hover:underline cards:text-[17px] cards:font-[650] cards:tracking-[-0.01em] cards:not-italic native:text-[13px] native:font-normal native:tracking-[0.03em] native:text-ink2 native:uppercase cockpit:font-mono cockpit:text-[13px] cockpit:font-bold cockpit:tracking-[0.06em] cockpit:not-italic cockpit:uppercase">{h}</h2>
                </button>
                {/* The plus beside the name, so that the chevron is at the end
                    whether or not there is one. The counts on the name's
                    baseline; the plus, having no text to line up, padded as the
                    fold button is and as tall, its icon centred as the chevron. */}
                <div className="flex flex-1 items-baseline self-baseline">
                  {oneGroup(list) && newAgent(list, oneGroup(list)!, "self-stretch pt-4.5 pb-1", startOn(h))}
                  <button className="flex min-h-11 flex-1 items-center justify-end gap-2.5 pt-4.5 pb-1 pl-2.5" onClick={() => toggle(hostKey)} aria-expanded={isOpen(hostKey)} aria-label={foldSaid(h, { ...tally(list, news), sessions: list.length })}>
                    <Counts sessions={list} news={news} />
                    <Chevron open={isOpen(hostKey)} />
                  </button>
                </div>
              </div>
              {isOpen(hostKey) && body(h, list)}
            </section>
          );
        })}
      </div>
      {overlays}
    </div>
  );
});

// The bar's height: the search is held under it.
const BAR = 44;

// The list's title in one line, over the top of the list once its large
// title has scrolled away, with what needs the reader as counts; it takes
// no room of its own. Tapped, the list goes back to the top. Native's is
// translucent, as its system's bars are.
function Bar(p: { folded: boolean; title: string; asking: number; fresh: number; working: number; top: () => void }) {
  return (
    <div className={`sticky top-0 z-20 -mb-11 h-11 transition-opacity duration-150 ${p.folded ? "opacity-100" : "pointer-events-none invisible opacity-0"}`}>
      <button
        className="flex size-full items-center gap-3 border-b border-rule bg-paper px-5 text-left cards:px-4 native:relative native:justify-center native:border-b-[0.5px] native:bg-paper/80 native:backdrop-blur-xl native:backdrop-saturate-[1.8] cockpit:px-3.5"
        onClick={p.top}
        aria-label={`${p.title}${[p.asking && `, ${p.asking} asking`, p.fresh && `, ${p.fresh} new`, p.working && `, ${p.working} working`].filter(Boolean).join("")}: scroll to the top`}
        tabIndex={p.folded ? 0 : -1}
      >
        <span className="min-w-0 truncate font-read text-lg cards:font-ui cards:text-[17px] cards:font-semibold cockpit:font-mono cockpit:text-[15px] cockpit:font-bold" aria-hidden="true">{p.title}</span>
        <span className="ml-auto flex flex-none gap-2.5 font-mono text-[13px] font-semibold tabular-nums native:absolute native:right-4 cockpit:font-medium" aria-hidden="true">
          {p.asking > 0 && <span className={tone.asking}>?{p.asking}</span>}
          {p.fresh > 0 && <span className={tone.done}>✓{p.fresh}</span>}
          {p.working > 0 && <span className={tone.working}>◐{p.working}</span>}
        </span>
      </button>
    </div>
  );
}

function Chevron(p: { open: boolean }) {
  return (
    <svg viewBox="0 0 24 24" className={`size-3.5 flex-none self-center fill-none stroke-ink3 stroke-[1.6] transition-transform ${p.open ? "rotate-90" : ""}`} aria-hidden="true">
      <path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// A count's status symbol, shown in Cockpit in place of its word ("✓3"
// for "3 new"), and its word, which Cockpit keeps for screen readers only.
function Sym(p: { children: string }) {
  return <span className="hidden cockpit:inline" aria-hidden="true">{p.children}</span>;
}

function Word(p: { children: string }) {
  return <span className="cockpit:sr-only">{p.children}</span>;
}

// A host's or group's counts, so that a closed one still says what it
// holds: how many ask a question, how many finished since last opened,
// how many working, and how many sessions in all ("2 sessions").
// Native sets them on pills, Cockpit as symbols, whose words are said and
// shown on hover; the list's own counts above keep their words in every
// look, which is where the symbols are learnt.
function tally(sessions: SessionView[], news: Set<string>) {
  const n = (c: string) => sessions.filter((s) => counted(s, news.has(s.id)) === c).length;
  return { asking: n("asking"), fresh: n("done"), working: n("working") };
}

function Counts(p: { sessions: SessionView[]; news: Set<string> }) {
  const { asking, fresh, working } = tally(p.sessions, p.news);
  const pill = "native:rounded-full native:px-[7px] native:py-0.5 native:text-xs";
  const said = [asking > 0 && `${asking} asking`, fresh > 0 && `${fresh} new`, working > 0 && `${working} working`, `${p.sessions.length} ${p.sessions.length === 1 ? "session" : "sessions"}`].filter(Boolean).join(" · ");
  return (
    <span title={said} className="flex flex-none gap-2.5 text-[12.5px] font-normal tracking-normal text-ink2 normal-case not-italic tabular-nums native:gap-1.5 cockpit:font-mono cockpit:text-xs">
      {asking > 0 && <span className={`font-semibold ${tone.asking} ${pill} native:bg-accent-soft cockpit:font-medium`}><Sym>?</Sym>{asking}<Word> asking</Word></span>}
      {fresh > 0 && <span className={`font-semibold ${tone.done} ${pill} native:bg-done-wash cockpit:font-medium`}><Sym>✓</Sym>{fresh}<Word> new</Word></span>}
      {working > 0 && <span className={`font-semibold ${tone.working} ${pill} native:bg-work-wash cockpit:font-medium`}><Sym>◐</Sym>{working}<Word> working</Word></span>}
      <span className="native:self-center"><Sym>· </Sym>{p.sessions.length}<Word>{p.sessions.length === 1 ? " session" : " sessions"}</Word></span>
    </span>
  );
}

// What a session has cost, its whole total as pi's footer shows it, and a
// meter of its context (Usage.tsx), which the chat's header explains.
function Usage(p: { usage: SessionUsageView }) {
  const said = usageSaid(p.usage);
  return (
    <span className="flex items-baseline gap-1.5 text-[12.5px] text-ink3 tabular-nums cards:font-mono cards:text-xs native:font-ui cockpit:font-mono cockpit:text-[11.5px]" title={said} role="img" aria-label={said}>
      {costText(p.usage.cost)}
      <Meter usage={p.usage} />
    </span>
  );
}

// A session: its status, pi's name for it and when it last had a
// message, with its cost and context use; alone in its window, the window's name above. A search result
// also says where it runs, and marks what matched. One that finished since it was last open is set
// heavier, its time in teal.
// Grey rows where the sessions will be, while they come.
function Pending() {
  return (
    <div className="flex flex-col" role="status" aria-label="Loading the sessions">
      {[62, 48, 70].map((w) => (
        <div key={w} className="flex flex-col gap-2 border-b border-rule px-5 py-3.5 cards:mx-3 cards:my-1 cards:rounded-[14px] cards:border-0 cards:bg-card native:mx-0 native:my-0 native:rounded-none">
          <div className="h-3.5 rounded-[3px] bg-wash" style={{ width: `${w}%` }} />
          <div className="h-2.5 w-[35%] rounded-[3px] bg-wash" />
        </div>
      ))}
    </div>
  );
}

// When a machine's launcher was last seen: the time today, else the day too.
function since(at: number, now: number): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return new Date(now).toDateString() === d.toDateString() ? time : `${d.toLocaleDateString(undefined, { day: "numeric", month: "short" })}, ${time}`;
}

// What a machine with no agents can do, in words: start one, or not while
// its launcher is away.
const startsWord = (l: Launcher, now: number) => (off(l) ? `Can't start one: ${unavailableWord(l, now)}` : "Start one");
// Whether a machine's launcher cannot start agents now: away, or saying why not.
const off = (l: Launcher) => !!(l.offlineSince || l.session.launcherUnavailable);
const unavailableWord = (l: Launcher, now: number) => (l.offlineSince ? `offline since ${since(l.offlineSince, now)}` : l.session.launcherUnavailable!);

// A machine with no agents whose launcher starts them: one row the width of
// the list, its + dimmed but still answering, with why, while the launcher
// is away (docs/design.md, section 4).
function NoAgents(p: { host: string; launcher: Launcher; now: number; start: () => void; why: () => void }) {
  const away = off(p.launcher);
  return (
    <button
      data-line
      className="flex min-h-12 w-full items-center gap-3 py-2 pr-5 pl-5 text-left active:bg-wash cards:mx-3 cards:w-[calc(100%-1.5rem)] cards:rounded-[14px] cards:border cards:border-rule cards:bg-card cards:pr-3 cards:pl-3.5 native:mx-4 native:w-[calc(100%-2rem)] native:border-0 cockpit:pl-7"
      aria-label={away ? `Start an agent on ${p.host}, unavailable: ${unavailableWord(p.launcher, p.now)}` : `Start an agent on ${p.host}`}
      onClick={away ? p.why : p.start}
    >
      <span className="min-w-0 flex-1 text-[15px] cards:text-[14.5px] cockpit:font-mono cockpit:text-[13px]">
        <span className="text-ink">No agents yet</span>
        <span className={away ? "text-ink3" : "text-ink2"}> · {startsWord(p.launcher, p.now)}</span>
      </span>
      <span className={`grid size-8 flex-none place-items-center ${away ? "text-ink3 opacity-60" : "text-ink2 cards:text-accent cockpit:text-link"}`} aria-hidden="true">
        <Icon name="plus" className="size-[18px]" />
      </span>
    </button>
  );
}

// New's row: one line, its state a mark (the orange dot of a question,
// ◐ working, ✓ new since last opened, nothing idle), the session's name,
// how long ago (its folder only on pointing at it); a question adds what pi asks. A new one is
// set heavier. Cost and context are the chat's.
function FlatRow(p: { session: SessionView; news: boolean; matched?: Set<number>; time: string; dense?: boolean }) {
  const s = p.session;
  const q = s.questions?.[0];
  const mark = q ? "●" : s.working || s.compacting ? "◐" : p.news ? "✓" : "";
  return (
    <>
      <span className={`col-start-1 row-start-1 text-center text-[11px] ${q ? "text-attn" : "text-ink3"}`} aria-hidden="true">{mark}</span>
      <span className="col-start-2 row-start-1 flex min-w-0 items-baseline gap-2 whitespace-nowrap">
        <span title={s.cwd} className={`min-w-0 truncate ${p.dense ? "text-[13.5px]" : "text-[15px] tracking-[-0.01em]"} ${p.news ? "font-semibold" : ""}`}>{p.matched ? <Marked text={title(s)} offset={0} positions={p.matched} /> : title(s)}</span>
      </span>
      <span className="col-start-3 row-start-1 flex items-baseline gap-1.5 justify-self-end">
        {s.notificationsMuted && <span className="self-center text-ink3"><Icon name="muted" className="size-3" /></span>}
        <span className={`tabular-nums ${p.dense ? "text-[12px]" : "text-[13px]"} ${p.news ? "font-semibold text-ink2" : "text-ink3"}`}>{p.time}</span>
      </span>
      {q && <span className={`col-span-2 col-start-2 row-start-2 truncate text-ink2 ${p.dense ? "text-[12.5px]" : "text-[13px]"}`}>{q.title}</span>}
    </>
  );
}

// New, on a phone: pi's mark on a tile, a dot on its corner for what needs
// you (orange, it asks; green, something new); the name, and when it last
// had a message or three pulsing dots while pi works; under them, what pi
// asks or the latest message, after where it runs in a search.
function CardRow(p: { session: SessionView; news: boolean; matched?: Set<number>; time: string; at?: string }) {
  const s = p.session;
  const q = s.questions?.[0];
  const said = q ? q.title : s.last ? `${s.last.who === "user" ? "You: " : ""}${s.last.text}` : "";
  return (
    <span className="col-span-full flex min-w-0 items-center gap-3">
      <PiTile dot={q ? "asking" : p.news ? "done" : undefined} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2.5">
          <span className={`min-w-0 flex-1 truncate text-base tracking-[-0.012em] ${q || p.news ? "font-semibold" : ""}`}>{p.matched ? <Marked text={title(s)} offset={0} positions={p.matched} /> : title(s)}</span>
          {s.notificationsMuted && <span className="flex-none text-ink3"><Icon name="muted" className="size-3" /></span>}
          {s.working || s.compacting ? <Busy /> : <span className="flex-none text-[13px] text-ink3 tabular-nums">{p.time}</span>}
        </span>
        {(p.at || said) && (
          <span className={`mt-px block truncate text-[13.5px] leading-snug ${q ? "text-ink2" : "text-ink3"}`}>
            {p.at && <span className="font-medium text-ink2">{p.at}</span>}{p.at && said && " · "}{said}
          </span>
        )}
      </span>
    </span>
  );
}

// pi's mark, its pixel P and i, on a tile: dark on a light page, light on
// a dark one.
function PiTile(p: { dot?: "asking" | "done" }) {
  return (
    <span className="relative grid size-[34px] flex-none place-items-center rounded-[10px] bg-ink text-paper">
      <svg viewBox="0 0 4 4" className="size-3.5 fill-current [shape-rendering:crispEdges]" aria-hidden="true"><path d="M0 0h3v1H0zM0 1h1v3H0zM2 1h1v1H2zM1 2h1v1H1zM3 2h1v2H3z" /></svg>
      {p.dot && <span className={`absolute -top-[3px] -right-[3px] size-[11px] rounded-full ring-2 ring-card ${p.dot === "asking" ? "bg-attn" : "bg-brand"}`} aria-hidden="true" />}
    </span>
  );
}

// pi at work: three dots, pulsing one after another.
function Busy(p: { small?: boolean }) {
  return (
    <span className="flex flex-none items-center gap-1" aria-hidden="true">
      {[0, 200, 400].map((d) => <span key={d} className={`${p.small ? "size-1" : "size-[5px]"} animate-[busy_1.2s_ease-in-out_infinite] rounded-full bg-ink3 opacity-30 motion-reduce:animate-none motion-reduce:opacity-100`} style={{ animationDelay: `${d}ms` }} />)}
    </span>
  );
}

// What a folded host or folder holds that needs you: a dot, orange for a
// question, green for something new; or pi at work.
function Hint(p: { sessions: SessionView[]; news: Set<string> }) {
  const { asking, fresh, working } = tally(p.sessions, p.news);
  if (asking) return <span className="size-2 flex-none rounded-full bg-attn" aria-hidden="true" />;
  if (fresh) return <span className="size-2 flex-none rounded-full bg-brand" aria-hidden="true" />;
  return working ? <Busy small /> : null;
}

// When a session last did anything: its latest message, or its start.
const recent = (s: SessionView) => s.last?.at ?? s.startedAt ?? 0;

// Folded at first, in New, once a folder has had nothing for this long.
const QUIET_MS = 7 * 24 * 3600 * 1000;

// Where a session runs, for a list with no headings: host · folder.
const placeOf = (s: SessionView) => [hostOf(s), s.place?.group].filter(Boolean).join(" · ");

// New's filter: All, Asking, New and Working with their counts, the ones
// with any; a menu under the button beside the list, over it at the foot.
// What the filter's menu offers about hosts: each with its sessions, the
// one shown, and adding one.
interface Machines {
  word: string;
  list: { name: string; count: number }[];
  at?: string;
  pick: (host?: string) => void;
  add: () => void;
}

function FilterMenu(p: { counts: { asking: number; done: number; working: number; all: number }; filter: Counted | undefined; choose: (c: Counted | undefined) => void; machines?: Machines; below?: boolean; children: (open: boolean, toggle: () => void) => React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const self = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const out = (e: PointerEvent) => {
      if (!self.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      self.current?.querySelector<HTMLElement>("[aria-haspopup]")?.focus();
    };
    document.addEventListener("pointerdown", out);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("pointerdown", out);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);
  const items: [Counted | undefined, string, number][] = [[undefined, "All", p.counts.all], ["asking", "Asking", p.counts.asking], ["done", "New", p.counts.done], ["working", "Working", p.counts.working]];
  const m = p.machines;
  const item = `flex w-full items-center gap-2 rounded-lg px-2.5 text-left hover:bg-wash ${p.below ? "min-h-8 text-[13px]" : "min-h-11 text-[15px]"}`;
  const head = "px-2.5 pt-1 pb-0.5 pl-[42px] text-[11.5px] font-semibold text-ink3";
  return (
    <div ref={self} className="pointer-events-auto relative">
      {open && (
        <div className={`absolute z-30 max-h-[70vh] w-56 overflow-y-auto rounded-xl bg-card p-1 shadow-[0_8px_30px_rgb(20_20_40/0.18)] ring-[0.5px] ring-rule ${p.below ? "top-full right-0 mt-1" : "bottom-full left-1/2 mb-2 -translate-x-1/2"}`} role="menu" aria-label="Show">
          {m && (
            <>
              <button role="menuitem" className={`${item} justify-between`} onClick={() => {
                setOpen(false);
                m.add();
              }}>
                <span className="pl-6">Add a {m.word}</span>
                <span className="grid size-[19px] place-items-center rounded-full text-ink3 ring-[1.5px] ring-current" aria-hidden="true"><Icon name="plus" className="size-3" /></span>
              </button>
              <hr className="mx-2.5 my-1 border-rule" />
              <p className={head}>{m.word === "host" ? "Hosts" : "Computers"}</p>
              {[{ name: undefined, label: `All ${m.word}s`, count: m.list.reduce((n, h) => n + h.count, 0) }, ...m.list.map((h) => ({ name: h.name as string | undefined, label: h.name, count: h.count }))].map((h) => (
                <button key={h.label} role="menuitemradio" aria-checked={m.at === h.name} className={item} onClick={() => {
                  setOpen(false);
                  m.pick(h.name);
                }}>
                  <span className="w-6 flex-none text-[13px] text-ink2" aria-hidden="true">{m.at === h.name ? "✓" : ""}</span>
                  <span className="min-w-0 flex-1 truncate">{h.label}</span>
                  <span className="text-[12px] text-ink3 tabular-nums">{h.count}</span>
                </button>
              ))}
              <hr className="mx-2.5 my-1 border-rule" />
              <p className={head}>Sessions</p>
            </>
          )}
          {items.filter(([c, , n]) => !c || n > 0).map(([c, label, n]) => (
            <button
              key={label}
              role="menuitemradio"
              aria-checked={p.filter === c}
              className={`${item} ${p.filter === c && !m ? "bg-wash" : ""}`}
              onClick={() => {
                setOpen(false);
                p.choose(c);
              }}
            >
              {m && <span className="w-6 flex-none text-[13px] text-ink2" aria-hidden="true">{p.filter === c ? "✓" : ""}</span>}
              <span className={`flex-1 ${c === "asking" ? "text-attn" : ""}`}>{label}</span>
              <span className="text-[12px] text-ink3 tabular-nums">{n}</span>
            </button>
          ))}
        </div>
      )}
      {p.children(open, () => setOpen(!open))}
    </div>
  );
}

// New's buttons at the foot of the list on a phone, floating over it:
// Settings, Search and Filter (an orange dot while something asks), and
// New agent.
function Dock(p: { settings?: () => void; inSettings?: boolean; search: () => void; counts: { asking: number; done: number; working: number; all: number }; filter: Counted | undefined; choose: (c: Counted | undefined) => void; machines?: Machines; launch?: () => void }) {
  const glass = "pointer-events-auto flex h-12 items-center rounded-full bg-card/80 text-ink shadow-[0_2px_12px_rgb(20_20_40/0.12)] ring-[0.5px] ring-rule backdrop-blur-xl backdrop-saturate-[1.6]";
  const shown = { asking: "Asking", done: "New", working: "Working" };
  return (
    <div className="pointer-events-none sticky bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-20 mt-auto flex pt-6 items-end justify-between gap-3 px-4 pb-2">
      {p.settings
        ? <button className={`${glass} w-12 justify-center`} onClick={p.settings} aria-label={p.inSettings ? "Close settings" : "Settings"} aria-pressed={p.inSettings ?? false}><Icon name="settings" className="size-5" /></button>
        : <span />}
      <div className={`${glass} gap-1 px-1.5`}>
        <button className="grid size-10 place-items-center rounded-full" onClick={p.search} aria-label="Search sessions" aria-keyshortcuts="/"><Icon name="search" className="size-5" /></button>
        <FilterMenu counts={p.counts} filter={p.filter} choose={p.choose} machines={p.machines}>
          {(open, toggle) => (
            <button className={`relative grid size-10 place-items-center rounded-full ${p.filter ? "bg-ink text-paper" : ""}`} onClick={toggle} aria-haspopup="menu" aria-expanded={open} aria-label={p.filter ? `Showing ${shown[p.filter]}: change` : `Show only some${p.counts.asking ? `, ${p.counts.asking} asking` : ""}`}>
              <svg viewBox="0 0 20 20" className="size-5 fill-none stroke-current stroke-[1.8]" aria-hidden="true"><path d="M3 6h14M6 10h8M8.5 14h3" strokeLinecap="round" /></svg>
              {p.counts.asking > 0 && p.filter !== "asking" && <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-attn ring-2 ring-card" aria-hidden="true" />}
            </button>
          )}
        </FilterMenu>
      </div>
      {p.launch
        ? <button className="pointer-events-auto flex h-12 items-center gap-1.5 rounded-full bg-brand px-[18px] text-[15px] font-semibold text-on-brand shadow-[0_2px_12px_rgb(20_20_40/0.18)]" onClick={p.launch}><Icon name="plus" className="size-4" />New agent</button>
        : <span />}
    </div>
  );
}

// Held this long on a touch screen, a row opens its menu rather than its chat.
const HOLD_MS = 450;

function Row(p: { session: SessionView; window?: string; open: (id: string) => void; menu: (s: SessionView, at?: { x: number; y: number }) => void; matched?: Set<number>; news: boolean; now: number; selected?: boolean; dense?: boolean; at?: string }) {
  const s = p.session;
  const hold = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number }>(undefined);
  // The click that ends a hold does nothing: not open the chat, nor close
  // the sheet the hold opened, now under the finger.
  const held = useRef(false);
  const touch = useRef(false);
  const stopHold = () => {
    clearTimeout(hold.current?.timer);
    hold.current = undefined;
  };
  const last = s.last;
  const lines = p.window !== undefined || p.matched !== undefined;
  // Beside the chat, the session open in it is marked.
  const selected = p.selected ? "bg-wash cards:bg-accent-soft cards:shadow-[inset_3px_0_0_var(--accent)] cockpit:shadow-[inset_2px_0_0_var(--accent)] new:bg-wash new:shadow-none new:before:absolute new:before:inset-y-1.5 new:before:left-0 new:before:w-0.5 new:before:rounded-full new:before:bg-ink" : "";
  const time = <span className={`text-[13px] tabular-nums cards:font-mono cards:text-[12.5px] native:font-ui native:text-[13px] cockpit:font-mono cockpit:text-xs ${p.news ? `font-bold ${tone.done} cards:font-semibold` : "text-ink2 cards:text-ink3 native:text-ink2 cockpit:text-ink3"}`}>{last ? ago(last.at, p.now) : ""}</span>;
  // The cost, the context's meter and a mute go on the row's other line,
  // by the window's name or where it runs, so that only the time shares the
  // title's line and a phone's width leaves the title its room.
  const extra = (s.notificationsMuted || s.usage) && (
    <span className="flex items-center gap-2 text-[13px] leading-[1.4] cards:text-[12.5px] cockpit:text-xs">
      {s.notificationsMuted && <span className="text-ink3" role="img" aria-label="Notifications muted" title="Notifications muted"><Icon name="muted" className="size-[14px]" /></span>}
      {s.usage && <Usage usage={s.usage} />}
    </span>
  );
  const right = time;
  const said = rowSaid({
    title: title(s),
    status: { on: s.working, compacting: s.compacting, asks: Boolean(s.questions?.length), news: p.news },
    at: last?.at,
    now: p.now,
    window: p.window,
    where: p.matched && where(s),
    muted: s.notificationsMuted,
    usage: s.usage && usageSaid(s.usage),
  });
  const plain = useLook() === "new";
  const name = <span className={`truncate text-base leading-[1.35] cards:text-[15px] native:text-base cockpit:font-mono cockpit:text-sm ${p.news ? "font-bold cards:font-[650] native:font-bold" : "font-medium cards:font-[550] native:font-medium"}`}>{p.matched ? <Marked text={title(s)} offset={0} positions={p.matched} /> : title(s)}</span>;
  return (
    <li data-line className="group relative">
      <button
        className={`grid min-h-11 select-none [-webkit-touch-callout:none] w-full scroll-mt-28 scroll-mb-2 grid-cols-[22px_minmax(0,1fr)_auto] focus-visible:-outline-offset-2 focus-visible:rounded-none cards:focus-visible:rounded-[inherit] items-baseline gap-x-2.5 py-1.5 pr-5 pl-4.5 text-left active:bg-wash cards:min-h-12 cards:items-center cards:gap-y-px cards:px-3 cards:py-[9px] native:min-h-14 native:grid-cols-[32px_minmax(0,1fr)_auto] native:gap-x-3 native:pr-4 native:pl-3.5 cockpit:pr-3.5 cockpit:pl-7 new:relative new:grid-cols-[14px_minmax(0,1fr)_auto] new:items-baseline new:gap-x-2 new:gap-y-px ${p.dense ? "new:min-h-[30px] new:rounded-md new:py-[5px] new:pr-2.5 new:pl-2.5 new:hover:bg-wash" : "new:min-h-[58px] new:items-center new:py-2 new:pr-4 new:pl-3.5"} ${selected}`}
        onClick={() => p.open(s.id)}
        // Right-clicked, or the menu key or Shift+F10: its menu, at the
        // pointer or under the row. Held on a touch screen, the timer opens
        // it, as a browser that has no such event for a hold needs.
        onContextMenu={(e) => {
          e.preventDefault();
          if (touch.current) return;
          const r = e.currentTarget.getBoundingClientRect();
          const keyed = e.clientX === 0 && e.clientY === 0;
          p.menu(s, keyed ? { x: r.left + 16, y: r.bottom } : { x: e.clientX, y: e.clientY });
        }}
        onPointerDown={(e) => {
          held.current = false;
          touch.current = e.pointerType !== "mouse";
          if (!touch.current) return;
          stopHold();
          hold.current = {
            x: e.clientX,
            y: e.clientY,
            timer: setTimeout(() => {
              hold.current = undefined;
              held.current = true;
              navigator.vibrate?.(10);
              p.menu(s);
            }, HOLD_MS),
          };
        }}
        onPointerMove={(e) => {
          if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 10) stopHold();
        }}
        onPointerUp={() => {
          stopHold();
          if (!held.current) return;
          held.current = false;
          const swallow = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
          };
          document.addEventListener("click", swallow, { capture: true, once: true });
          // A browser that sends no click after a hold: the next tap is the
          // reader's own.
          setTimeout(() => document.removeEventListener("click", swallow, true), 400);
        }}
        onPointerCancel={stopHold}
        aria-label={said}
        aria-current={p.selected || undefined}
        aria-keyshortcuts="Shift+F10"
        data-row={s.id}
      >
        {plain ? (p.dense ? <FlatRow session={s} news={p.news} matched={p.matched} time={last ? ago(last.at, p.now) : ""} dense /> : <CardRow session={s} news={p.news} matched={p.matched} time={last ? ago(last.at, p.now) : ""} at={p.at} />) : p.window !== undefined
          ? <>
            {/* The status and the time go with the name, under the window's. */}
            <span className="col-span-2 col-start-2 row-start-1 flex min-w-0 items-baseline gap-3">
              <span className="min-w-0 flex-1 truncate text-[13px] leading-[1.4] text-ink2 cards:font-mono cards:text-[12.5px] cards:text-ink3 native:font-ui native:text-[13px] cockpit:font-mono cockpit:text-xs cockpit:text-ink3">{p.window}</span>
              {extra}
            </span>
            <Status on={s.working} compacting={s.compacting} asks={Boolean(s.questions?.length)} news={p.news} className="col-start-1 row-start-2 w-[22px] text-[15px] leading-[1.35] native:row-span-2 native:row-start-1" />
            <span className="col-start-2 row-start-2 flex min-w-0">{name}</span>
            <span className="col-start-3 row-start-2 justify-self-end">{right}</span>
          </>
          : <>
            <Status on={s.working} compacting={s.compacting} asks={Boolean(s.questions?.length)} news={p.news} className={`w-[22px] text-[15px] leading-[1.35] ${lines ? "row-span-2" : ""}`} />
            {name}{p.matched ? right : <span className="flex items-baseline gap-2">{extra}{right}</span>}
          </>}
        {p.matched && !plain && (
          <span className="col-span-2 col-start-2 flex min-w-0 items-baseline gap-3">
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink3 cards:font-mono cards:text-xs native:font-ui native:text-[12.5px] cockpit:font-mono cockpit:text-[11.5px]"><Marked text={where(s)} offset={whereAt(s)} positions={p.matched} /></span>
            {extra}
          </span>
        )}
      </button>
      {/* With a mouse, over the row or with the focus in it: its menu, so
          that it can be found without knowing to right-click. Out of the tab
          order, which the menu key and Shift+F10 on the row stand for. */}
      <button
        tabIndex={-1}
        data-skip
        aria-label={`Actions for ${title(s)}`}
        aria-haspopup="menu"
        title="Actions"
        className="edge absolute top-1/2 right-3 hidden size-8 -translate-y-1/2 items-center justify-center rounded-full bg-card text-ink2 shadow-[0_1px_4px_rgb(0_0_0/0.12)] ring-1 ring-rule hover:text-ink new:right-2 new:size-6 [@media(hover:hover)]:group-focus-within:flex [@media(hover:hover)]:group-hover:flex"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          p.menu(s, { x: r.right - 240, y: r.bottom + 4 });
        }}
      >
        <Icon name="more" className="size-5" />
      </button>
    </li>
  );
}
