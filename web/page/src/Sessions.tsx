// The live sessions: those pinned first, in the places the person gave
// them; then by host, then by the tmux session or herdr workspace they run
// in, each closed until opened: hosts by name, sessions in a fixed order
// (core/order.ts), so that nothing moves with activity, and those hidden
// folded at the end of their host's; or one
// host's, or one group's, on a page of its own; or, searching, every
// session there, the most recent first, then those that match. Each shows pi's name for it, its window's
// above it, when it last had a message, and whether it has news: finished
// since it was last open here. With Activity on (activity.ts), only what
// needs the person, by need or under hosts and groups.
import type { Pending } from "../../core/pending.ts";
import { percent, rowSending } from "./upload.ts";
import { memo, useContext, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { chatChildren, childName, childState, foldWords, running, SideChildren, unfolded } from "./tasks.ts";
import type { ChildView } from "../../core/model.ts";
import { rank } from "../../core/fuzzy.ts";
import type { ChatView, PendingHostView, SessionView } from "../../core/view.ts";
import { mainArg } from "../../core/tools.ts";
import { JoinRequests } from "./Hosts.tsx";
import { afterLayers, layerOpen, useLayer } from "./layer.ts";
import { screenKeyboard } from "./viewport.ts";
import { launchable, LaunchSheet } from "./Launch.tsx";
import { connected, type Launcher, launchPlaces, unavailable, unlaunchable } from "./beside.ts";
import { AgentMark, agentName, agentTile, markOf } from "./agents.tsx";
import { Icon } from "./icons.tsx";
import { Marked } from "./Marked.tsx";
import { resubscribe } from "./Notify.tsx";
import { free, setKeys, typing, useKey, useKeyboard, useKeys } from "./keys.ts";
import { cmd, mac, Palette } from "./Palette.tsx";
import { type Choice, needTag, waitingThenRecent } from "./palette.ts";
import { setScheme, useScheme } from "./look.ts";
import { compare, nextWaiting, pinnedOf, pinPlace } from "../../core/order.ts";
import { markSeen, markUnseen, onSeen, withNews } from "./seen.ts";
import { api, live } from "./live.ts";
import type { Run } from "./chat.ts";
import { announce } from "./announce.ts";
import { Actions } from "./SessionSheets.tsx";
import { type RowAct, type RowItem, RowMenu, RowSheet, rowItems, useMenuPress } from "./RowMenu.tsx";
import { useHold } from "./update.ts";
import { ago, details, title, where } from "./names.ts";
import { useNow } from "./time.ts";
import { useRoving } from "./roving.ts";
import { foldSaid, rowSaid } from "./listsaid.ts";
import { usageSaid } from "./usage.ts";
import { asks, counted } from "./Status.tsx";
import type { Listing } from "./listing.ts";
import { Invite } from "./Invite.tsx";
import { hostedMode } from "./mode.ts";
import { noFill } from "./fill.ts";
import { type ActivityChoice, doingSaid, failure, loadActivity, type Need, need, NEEDS, saveActivity } from "./activity.ts";
import { StartRows } from "./StartRows.tsx";
import { nextShown, startsOn, startsStore } from "./starts.ts";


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
// the two it shows, the title and where it runs. Those whose title matches
// come first.
const searched = (s: SessionView) => `${title(s)} ${s.first ?? ""} ${where(s)} ${details(s)} ${s.last?.text ?? ""}`;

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

// Drawn again only when what it is given changes: not for each word of a
// reply in the chat beside it.
export const Sessions = memo(function Sessions(p: { sessions: SessionView[]; launchers?: Launcher[]; listing?: Listing; pendingHosts?: PendingHostView[]; scope: Scope; open: (id: string) => void; go: (scope: Scope) => void; selected?: string; settings?: () => void; inSettings?: boolean; wide?: boolean; uploads?: Record<string, RowUpload> }) {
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
  const [rowMenu, setRowMenu] = useState<{ id: string; at?: { x: number; y: number }; mode?: "rename" | "stop" | "launch" | "model" }>();
  const rowLayer = useLayer(rowMenu !== undefined && rowMenu.at === undefined, () => setRowMenu(undefined));
  const [palette, setPalette] = useState<"k" | "p">();
  const paletteLayer = useLayer(palette !== undefined, () => setPalette(undefined));
  const scheme = useScheme();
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
  // On a phone, back from a chat: its row brought into view and lit a
  // moment, so that the eye finds its place.
  const [lit, setLit] = useState<string>();
  const was = useRef(p.selected);
  useEffect(() => {
    const left = was.current;
    was.current = p.selected;
    if (p.wide || !left || p.selected) return;
    setLit(left);
    requestAnimationFrame(() => document.querySelector(`[data-row="${CSS.escape(left)}"]`)?.scrollIntoView({ block: "nearest" }));
    const t = setTimeout(() => setLit(undefined), 1100);
    return () => clearTimeout(t);
  }, [p.selected, p.wide]);
  // A host's or group's line's menu, the same way: its page, a new agent
  // there, folding it.
  const [lineMenu, setLineMenu] = useState<{ name: string; items: RowItem<LineAct>[]; act: (a: LineAct) => void; at?: { x: number; y: number }; back?: HTMLElement }>();
  const lineLayer = useLayer(lineMenu !== undefined && lineMenu.at === undefined, () => setLineMenu(undefined));
  const pickLine = (a: LineAct) => {
    if (!lineMenu) return;
    if (lineMenu.at) {
      setLineMenu(undefined);
      lineMenu.act(a);
    } else {
      // The sheet's step back lands first, then the page or sheet picked.
      lineLayer.close();
      afterLayers(() => lineMenu.act(a));
    }
  };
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
  // A question answered from its row: its chat stays closed.
  const answer = async (s: SessionView, body: { option?: number; confirmed?: boolean }) => {
    const q = s.questions?.[0];
    if (q) await run(s.id)("answer", { questionId: q.id, ...body });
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
    rowAct(s, act);
  };
  // What a row's menu does at once, there or from ⌘K's box.
  const rowAct = (s: SessionView, act: RowAct) => {
    if (act === "read" && s.last) markSeen(s, s.last.at);
    if (act === "unread" && s.last) markUnseen(s, s.last.at);
    if (act === "abort") void run(s.id)("abort", {});
    if (act === "mute" || act === "unmute") void run(s.id)("mute", { muted: act === "mute" });
    if (act === "pin") void run(s.id)("pin", { pinned: Date.now() });
    if (act === "unpin") void run(s.id)("pin", { pinned: 0 });
    if (act === "up" || act === "down") move(s, pinned.findIndex((x) => x.id === s.id) + (act === "up" ? -1 : 1));
    if (act === "hide" || act === "unhide") void run(s.id)("hide", { hidden: act === "hide" });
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
  const news = withNews(p.sessions);
  const order = compare(title);
  const shown = p.sessions.filter((s) => (!host || hostOf(s) === host) && (!group || s.place?.group === group));
  // The launchers of the machines in view (none on a group's page), each a
  // way to start agents there; a machine with one and no sessions is
  // listed as having none.
  const launchers = group ? [] : (p.launchers ?? []).filter((l) => !host || hostOf(l.session) === host);
  const liveLaunchers = connected(launchers);
  // Launchers connected that cannot start agents, and say why.
  const launchersAway = launchers.filter((l) => !l.offlineSince && l.session.launcherUnavailable).map((l) => l.session);
  const launcherOf = (h: string) => launchers.find((l) => hostOf(l.session) === h);
  const mineStarting = useSyncExternalStore(startsStore.subscribe, startsStore.snapshot);
  const startOn = (h: string) => connected(launchers.filter((l) => hostOf(l.session) === h));
  // Each session once (counted), so that they add up.
  const asking = shown.filter((s) => counted(s, news.has(s.id)) === "asking").length;
  // Activity (activity.ts): on, the list is what needs the person, by need
  // or under computers and groups, all unfolded; its choices kept here.
  const [act, setAct] = useState(loadActivity);
  // Adding a host, from the filter's menu.
  const [adding, setAdding] = useState(false);
  const addLayer = useLayer(adding, () => setAdding(false));
  // The title and counts give way to a line of what asks, a search and
  // a filter: beside the chat at the top, on a phone floating at the foot
  // (Dock), where Search shows the field.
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
  const needOf = (s: SessionView) => need(s, news.has(s.id));
  // Under computers and groups, only those that need the person, unless
  // quiet ones show too.
  const filter = act.on && act.by === "place" && !act.quiet;
  const listedHere = filter ? shown.filter((s) => needOf(s)) : shown;
  // What is folded while Activity shows, starting with nothing.
  const [shut, setShut] = useState<Set<string>>(new Set());
  const setActivity = (c: ActivityChoice) => {
    setAct(c);
    saveActivity(c);
    setShut(new Set());
  };
  const flipActivity = () => setActivity({ ...act, on: !act.on });
  // The rest: quiet, and those hidden, which a question does not bring back.
  const quietOnes = shown.filter((s) => s.hidden || !needOf(s)).sort((a, b) => recent(b) - recent(a));
  const unread = shown.filter((s) => news.has(s.id) && s.last);
  const markAll = () => unread.forEach((s) => markSeen(s, s.last!.at));
  // A fold chosen here is kept: closed (its key) or opened ("+" and its
  // key). Otherwise everything starts open but a group whose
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
  // On the list of every session, those pinned come first, in their own
  // order, and only there; those hidden stay with their host, folded.
  const pinned = !host && !group && !act.on ? pinnedOf(listedHere.filter((s) => !s.hidden)) : [];
  const pinnedIds = new Set(pinned.map((s) => s.id));
  // A pinned one moved to `to` among the pinned.
  const move = (s: SessionView, to: number) => {
    const others = pinned.filter((x) => x.id !== s.id);
    if (to < 0 || to > others.length) return;
    void run(s.id)("pin", { pinned: pinPlace(others.map((x) => x.pinned!), to) });
  };
  // A launch another page started shows once it has waited a while (starts.ts): drawn again then.
  const [, startsDue] = useState(0);
  const due = nextShown(liveLaunchers);
  useEffect(() => {
    if (due === undefined) return;
    const t = setTimeout(() => startsDue((n) => n + 1), Math.max(0, due - Date.now()) + 50);
    return () => clearTimeout(t);
  }, [due]);
  const hosts = new Map<string, SessionView[]>();
  for (const s of listedHere) if (!pinnedIds.has(s.id)) hosts.set(hostOf(s), [...(hosts.get(hostOf(s)) ?? []), s]);
  // A machine with no sessions is listed while an agent waits there at
  // startup, for its card.
  if (!host && !group) for (const l of liveLaunchers) if (!hosts.has(hostOf(l)) && startsOn(hostOf(l), [l], mineStarting).length) hosts.set(hostOf(l), []);
  const why = (h: string, l: Launcher) => setNotice({ text: l.offlineSince ? `Can't start agents on ${h}: it has been offline since ${since(l.offlineSince, now)}.` : `Can't start agents on ${h}: ${l.session.launcherUnavailable}`, bad: true });
  const found = useMemo(() => (query.trim() ? rank(query, listedHere, searched, title) : []),
    // listedHere is derived from these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [query, p.sessions, host, group, filter]);
  const pin = (s: SessionView) => void run(s.id)("pin", { pinned: s.pinned ? 0 : Date.now() });
  // With Activity on, a failed turn's row says its error, and a working
  // one what it is doing now.
  const lineOf = (s: SessionView): Line | undefined => {
    const up = p.uploads?.[s.id];
    if (up?.upload === "failed") return { text: `Couldn't send ${up.uploads.length === 1 ? up.uploads[0].name : `${up.uploads.length} files`}`, bad: true };
    if (up?.upload === "sending" || up?.upload === "paused") return { text: up.upload === "paused" ? `Paused · ${rowSending(up.uploads, up.sent, up.total).slice("Sending ".length)}` : rowSending(up.uploads, up.sent, up.total), bar: percent(up.sent, up.total), still: up.upload === "paused" };
    if (!act.on) return undefined;
    const n = needOf(s);
    if (n === "failed") return { text: failure(s) || "The turn failed", bad: true };
    if (n === "working" && s.doing) return { text: doingSaid(s.doing), code: true };
    return undefined;
  };
  const row = (s: SessionView, window?: string) => <Row key={s.id} session={s} window={window} open={p.open} menu={menuOf} pin={pin} answer={answer} lit={s.id === lit} news={news.has(s.id)} now={now} selected={s.id === p.selected} dense={p.wide} line={lineOf(s)} />;
  const box = useRef<HTMLDivElement>(null);
  const lines = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLDivElement>(null);
  useRoving(lines);
  // Beside the chat, searching with nothing typed ends at a click away
  // from the box and the list (the chat, the counts), as Escape ends it.
  const away = useRef(closeSearch);
  away.current = closeSearch;
  useEffect(() => {
    if (!p.wide || !searching || query.trim()) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!search.current?.contains(t) && !box.current?.contains(t)) away.current();
    };
    document.addEventListener("pointerdown", down, true);
    return () => document.removeEventListener("pointerdown", down, true);
  }, [p.wide, searching, query]);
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
  // ⌘K opens the box to go to a session or run an action, ⌘P the same
  // with everything (Palette.tsx); again, it closes. Wherever the focus is,
  // the message box too, and whether or not the letters are on.
  const keyboard = useKeyboard();
  useKey(keyboard, (e) => {
    const k = e.key.toLowerCase();
    if ((k !== "k" && k !== "p") || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing) return;
    if (layerOpen() && !palette) return;
    e.preventDefault();
    const want = k === "k" ? "k" : "p";
    if (palette === want) return paletteLayer.close();
    if (!palette) paletteLayer.show();
    setPalette(want);
  });
  // ⌥↑ and ⌥↓ (Alt elsewhere) open the session before or after the open
  // one in the list, as it is shown.
  useKey(keys, (e) => {
    if ((e.key !== "ArrowUp" && e.key !== "ArrowDown") || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || layerOpen() || typing(e.target)) return;
    const rows = [...document.querySelectorAll<HTMLElement>("[data-row]")].map((r) => r.getAttribute("data-row"));
    if (rows.length === 0) return;
    e.preventDefault();
    const at = rows.indexOf(p.selected ?? null);
    const to = rows[at < 0 ? (e.key === "ArrowDown" ? 0 : rows.length - 1) : at + (e.key === "ArrowDown" ? 1 : -1)];
    if (to) p.open(to);
  });
  // ⌘. (Ctrl+. elsewhere) turns Activity on or off, as in Rex.
  useKey(keys, (e) => {
    if (e.key !== "." || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const root = box.current;
    if (!root || root.offsetParent === null) return;
    e.preventDefault();
    flipActivity();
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
    else if (e.key === "Enter" && !query.trim() && searching && latest[0]) pickLatest(latest[0].id);
    if (e.key !== "Escape") return;
    // The search's own step answers Escape once nothing is typed.
    if (query) e.stopPropagation();
    else if (!searching) return;
    else e.preventDefault();
    if (query) setQuery("");
    else closeSearch();
  };
  // What both trees show: hosts asking to join and a launcher's update;
  // the list while it comes, or none; the sheets and menus over it.
  const joined = (
    <>
      <JoinRequests hosts={p.pendingHosts ?? []} />
      {host && !group && launcherOf(host)?.session.updateAvailable && (
        <p className="mb-1 rounded-xl bg-wash px-3.5 py-2.5 text-[14px] text-ink2 mx-3">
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
      {/* Agents waiting at startup on this machine, which runs no session. */}
      {shown.length === 0 && host && !group && <StartRows host={host} sessions={[...p.sessions, ...startOn(host)]} open={p.open} selected={p.selected} card="mx-3.5 mb-2.5 overflow-hidden rounded-[22px] bg-card" />}
      {shown.length === 0 && host && !group && launcherOf(host) && (
        <div className="flex flex-col items-start gap-2.5 px-8 py-16">
          <h2 className="font-read text-2xl">No agents running</h2>
          <p className="font-read leading-relaxed text-ink2">{off(launcherOf(host)!) ? startsWord(launcherOf(host)!, now) : `Start one on ${host}.`}</p>
          <button
            className={`mt-2 h-11 px-5 text-[15.5px] font-semibold rounded-[14px] bg-accent text-on-accent ${off(launcherOf(host)!) ? "opacity-40" : ""}`}
            aria-label={off(launcherOf(host)!) ? `New agent on ${host}, unavailable: ${unavailableWord(launcherOf(host)!, now)}` : `New agent on ${host}`}
            onClick={() => (off(launcherOf(host)!) ? why(host, launcherOf(host)!) : launchFrom([], startOn(host)))}
          >
            New agent
          </button>
        </div>
      )}
      {shown.length === 0 && (p.listing ?? "listed") === "listed" && !(host && launcherOf(host)) && (
        <div className="flex flex-col gap-2.5 px-8 py-20">
          <h2 className="font-read text-2xl">{host ? `No sessions ${group ? `in ${group}` : `on ${host}`} now.` : hostedMode() ? "Add your first computer" : "No sessions are running."}</h2>
          {!host && (hostedMode() ? <FirstComputer /> : <p className="max-w-[30ch] font-read leading-relaxed text-ink2">Start pi or Claude Code with PiRC on any of your machines and its sessions appear here.</p>)}
        </div>
      )}
    </>
  );
  const movesOf = (s: SessionView) => {
    const at = pinned.findIndex((x) => x.id === s.id);
    return at < 0 ? undefined : { up: at > 0, down: at < pinned.length - 1 };
  };
  const overlays = (
    <>
      {adding && <Invite role="host" close={addLayer.close} />}
      {beside && <LaunchSheet beside={beside.places[0]} places={beside.places} unable={beside.unable} why={beside.why} close={launching.close} open={p.open} />}
      {palette && <Palette all={palette === "p"} choices={(all) => paletteChoices(all)} pick={(c) => {
        paletteLayer.close();
        afterLayers(c.run);
      }} close={paletteLayer.close} />}
      {rowMenu && rowSession && (rowMenu.mode
        ? <Actions session={rowSession} run={run(rowSession.id)} close={rowLayer.close} say={(text) => setNotice({ text })} open={p.open} start={rowMenu.mode} />
        : rowMenu.at
        ? <RowMenu label={title(rowSession)} items={rowItems(rowSession, news.has(rowSession.id), true, movesOf(rowSession))} at={rowMenu.at} pick={pick} close={(refocus) => {
          setRowMenu(undefined);
          if (refocus) document.querySelector<HTMLElement>(`[data-row="${CSS.escape(rowSession.id)}"]`)?.focus();
        }} />
        : <RowSheet label={title(rowSession)} items={rowItems(rowSession, news.has(rowSession.id), true, movesOf(rowSession))} pick={pick} close={rowLayer.close} peek={<Peek session={rowSession} />} />)}
      {lineMenu && (lineMenu.at
        ? <RowMenu label={lineMenu.name} items={lineMenu.items} at={lineMenu.at} pick={pickLine} close={(refocus) => {
          setLineMenu(undefined);
          if (refocus) lineMenu.back?.focus();
        }} />
        : <RowSheet label={lineMenu.name} items={lineMenu.items} pick={pickLine} close={lineLayer.close} />)}
      {notice && (
        <div role="presentation" className={`edge fixed inset-x-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] z-30 mx-auto max-w-md rounded-xl px-4 py-2.5 text-[14px] shadow-[0_8px_30px_rgb(0_0_0/0.18)] ring-1 ring-rule ${notice.bad ? "bg-card text-block" : "bg-card text-ink"}`} onClick={() => setNotice(undefined)}>
          {notice.text}
        </div>
      )}
    </>
  );
  const dense = p.wide ?? false;
  // On a phone, a folder's sessions on a card of their own, a rule
  // between each, as Settings' lists are.
  // Beside the chat, the same a size smaller.
  const card = `overflow-hidden bg-card [&>li+li]:before:absolute [&>li+li]:before:top-0 [&>li+li]:before:h-px [&>li+li]:before:origin-top [&>li+li]:before:scale-y-50 [&>li+li]:before:bg-rule [&>li+li]:before:content-[''] ${dense ? "mx-2.5 mb-2 rounded-[14px] [&>li+li]:before:right-3 [&>li+li]:before:left-[52px]" : "mx-3.5 mb-2.5 rounded-[22px] [&>li+li]:before:right-4 [&>li+li]:before:left-[60px]"}`;
  const flat = (sessions: SessionView[]) => <ul className={card}>{sessions.slice().sort(order).map((s) => row(s))}</ul>;
  const quiet = (list: SessionView[]) => list.every((s) => !counted(s, news.has(s.id)) && now - recent(s) > QUIET_MS);
  // A new agent from a heading: on a computer, shown while the heading is
  // pointed at or has the focus; on a touch screen, always.
  const plus = (sessions: SessionView[], at: string, from: SessionView[] = []) => (launchable(sessions) ?? from[0]) && (
    <button
      className={`grid flex-none place-items-center text-ink3 hover:text-ink ${dense ? "size-7 opacity-0 group-focus-within/h:opacity-100 group-hover/h:opacity-100 [@media(hover:none)]:opacity-100" : "size-11"}`}
      onClick={() => launchFrom(sessions, from)}
      aria-label={`New agent in ${at}`}
      title={`New agent in ${at}`}
    >
      <span className={`grid place-items-center rounded-full ring-[1.5px] ring-current ${dense ? "size-[17px]" : "size-[21px]"}`} aria-hidden="true"><Icon name="plus" className={dense ? "size-2.5" : "size-3"} /></span>
    </button>
  );
  // A host's or group's line: tapped anywhere, it folds; folded, how many
  // it hides. Its menu (FoldLine) opens its page (to), unless that is the
  // page shown, and starts an agent there as its plus does.
  const fold = (key: string, name: string, list: SessionView[], to: Scope, launch?: { sessions: SessionView[]; at: string; from?: SessionView[] }, still = false) => {
    const open = isOpen(key, still);
    const flip = () => toggle(key, still);
    const here = to.host === p.scope.host && to.group === p.scope.group;
    const launches = launch && (launchable(launch.sessions) ?? launch.from?.[0]);
    const items: RowItem<LineAct>[] = [
      ...(here ? [] : [{ act: "only" as const, label: `Show only ${name}` }]),
      ...(launch && launches ? [{ act: "launch" as const, label: `New agent in ${launch.at}` }] : []),
      { act: "fold", label: open ? "Fold" : "Unfold" },
    ];
    const act = (a: LineAct) => (a === "only" ? p.go(to) : a === "launch" ? launch && launchFrom(launch.sessions, launch.from) : flip());
    return (
      <FoldLine
        name={name}
        host={to.group === undefined}
        open={open}
        dense={dense}
        said={foldSaid(name, { ...tally(list, news), sessions: list.length })}
        hint={<Hint sessions={list} news={news} />}
        count={list.length}
        add={launch && plus(launch.sessions, launch.at, launch.from)}
        flip={flip}
        menu={(at) => {
          if (!at) lineLayer.show();
          setLineMenu({ name, items, act, at, back: document.activeElement instanceof HTMLElement ? document.activeElement : undefined });
        }}
      />
    );
  };
  // Those hidden on a host, folded at its end until opened: how many, and a
  // dot for what needs you among them. A question does not bring one back.
  const hiddenFold = (key: string, list: SessionView[]) => {
    const open = isOpen(key, true);
    const said = `${list.length} hidden`;
    return (
      <div>
        <div data-line className={`flex items-center ${dense ? "min-h-8 pr-1.5 pl-5" : "min-h-11 pr-2 pl-6"}`}>
          <button
            className={`flex min-w-0 flex-1 items-center gap-2 self-stretch text-left ${dense ? "text-[13px]" : "text-[14.5px]"} text-ink3`}
            onClick={() => toggle(key, true)}
            aria-expanded={open}
            aria-label={foldSaid(said, { ...tally(list, news), sessions: list.length })}
          >
            <span className="truncate">{said}</span>
            {!open && <Hint sessions={list} news={news} />}
          </button>
          <button className={`grid flex-none place-items-center text-ink3 hover:text-ink ${dense ? "size-7" : "size-11"}`} onClick={() => toggle(key, true)} tabIndex={-1} aria-hidden="true">
            <svg viewBox="0 0 24 24" className={`${dense ? "size-[15px]" : "size-[18px]"} fill-none stroke-current stroke-[1.7] transition-transform ${open ? "rotate-90" : ""}`}><path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" /></svg>
          </button>
        </div>
        {open && flat(list)}
      </div>
    );
  };
  // The pinned, under their own heading, each saying where it runs; dragged
  // with a mouse, or moved from its menu, to another place among them.
  const [drag, setDrag] = useState<{ id: string; to?: number }>();
  const pinnedSection = pinned.length > 0 && (
    <section>
      <h2 className={`sticky top-0 z-[5] flex items-center bg-paper font-semibold tracking-[-0.015em] text-ink ${dense ? "mt-2 min-h-9 pl-5 text-[15px]" : "mt-3 min-h-12 pl-6 text-[18px]"}`}>Pinned</h2>
      <ul className={card}>
        {pinned.map((s, i) => (
          <Row
            key={s.id}
            session={s}
            open={p.open}
            menu={menuOf}
            pin={pin}
            answer={answer}
            lit={s.id === lit}
            news={news.has(s.id)}
            now={now}
            selected={s.id === p.selected}
            dense={dense}
            at={placeOf(s)}
            drop={!drag || drag.id === s.id ? undefined : drag.to === i ? "before" : drag.to === i + 1 && i === pinned.length - 1 ? "after" : undefined}
            drag={s.requests?.includes("set_pinned") ? {
              start: () => setDrag({ id: s.id }),
              over: (below) => drag && setDrag({ ...drag, to: below ? i + 1 : i }),
              end: () => {
                if (drag?.to !== undefined) {
                  const from = pinned.findIndex((x) => x.id === drag.id);
                  const to = drag.to > from ? drag.to - 1 : drag.to;
                  const moved = pinned[from];
                  if (moved && to !== from) move(moved, to);
                }
                setDrag(undefined);
              },
            } : undefined}
          />
        ))}
      </ul>
    </section>
  );
  // The machines with sessions; one without is reached from New.
  const machines = [...hosts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([h, list]) => {
    const hostKey = `h:${h}`;
    // While a count shows, those hidden show with the rest.
    const away = filter ? [] : list.filter((s) => s.hidden);
    const kept = filter ? list : list.filter((s) => !s.hidden);
    const { groups: gs, loose } = groups(kept, order);
    return (
      <section key={h}>
        {fold(hostKey, h, list, { host: h }, oneGroup(list) ? { sessions: list, at: oneGroup(list)!, from: startOn(h) } : undefined)}
        {/* Agents waiting at startup, before any session: their terminals. */}
        <StartRows host={h} sessions={[...p.sessions, ...startOn(h)]} open={p.open} selected={p.selected} card={card} />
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
                  {fold(key, g.name, g.sessions, { host: h, group: g.name }, { sessions: g.sessions, at: g.name }, !dense && quiet(g.sessions))}
                  {isOpen(key, !dense && quiet(g.sessions)) && flat(g.sessions)}
                </div>
              );
            })}
            {away.length > 0 && hiddenFold(`x:${h}`, away)}
          </>
        )}
      </section>
    );
  });
  // Activity by need: a heading for each, most recent first under it, each
  // row saying where it runs and what it has to say; then the quiet ones,
  // a line until shown.
  const heads: Record<Need, [string, string]> = { asking: ["Asking you", "text-attn"], failed: ["Failed", "text-block"], working: ["Working", "text-ink"], done: ["New", "text-ink"] };
  const head = `sticky top-0 z-[5] flex items-baseline gap-1.5 bg-paper font-semibold tracking-[-0.015em] ${dense ? "mt-2 min-h-9 pl-5 text-[15px] leading-9" : "mt-3 min-h-12 pl-6 text-[18px] leading-[48px]"}`;
  const activityRow = (s: SessionView) => <Row key={s.id} session={s} open={p.open} menu={menuOf} pin={pin} answer={answer} lit={s.id === lit} news={news.has(s.id)} now={now} selected={s.id === p.selected} dense={dense} at={placeOf(s)} stack line={lineOf(s)} />;
  const needing = NEEDS.map((n) => [n, shown.filter((s) => !s.hidden && needOf(s) === n).sort((a, b) => recent(b) - recent(a))] as const);
  const quietLine = act.on && quietOnes.length > 0 && (
    <div className={`flex items-center justify-between ${dense ? "min-h-9 px-5 text-[12.5px]" : "min-h-12 px-6 text-[14.5px]"} text-ink3`}>
      <span>{quietOnes.length} quiet {quietOnes.length === 1 ? "session" : "sessions"}</span>
      <button className="hit relative font-medium text-brand hover:underline" onClick={() => setActivity({ ...act, quiet: !act.quiet })}>{act.quiet ? "Hide" : "Show"}</button>
    </div>
  );
  const nothing = act.on && needing.every(([, list]) => list.length === 0) && shown.length > 0 && (
    <p className={`${dense ? "px-5 pt-4 text-[13px]" : "px-6 pt-6 text-[15px]"} text-ink2`}>Nothing needs you{host ? ` on ${host}` : ""} now.</p>
  );
  const activityList = (
    <>
      {nothing}
      {needing.map(([n, list]) => list.length > 0 && (
        <section key={n}>
          <h2 className={head}><span className={heads[n][1]}>{heads[n][0]}</span><span className={`${dense ? "text-[12px]" : "text-[13px]"} font-normal text-ink3`}>{list.length}</span></h2>
          <ul className={card}>{list.map((s) => activityRow(s))}</ul>
        </section>
      ))}
      {quietLine}
      {act.quiet && quietOnes.length > 0 && <ul className={card}>{quietOnes.map((s) => activityRow(s))}</ul>}
    </>
  );
  const listed = act.on && act.by === "need" ? activityList : <>{pinnedSection}{filter && nothing}{machines}{filter && quietLine}</>;
  const results = (
    <>
      <p className={`${dense ? "px-4 pt-2" : "px-6 pt-1"} pb-1.5 text-[12.5px] text-ink3`}>
        {found.length === 0 ? `No session matches “${query.trim()}”` : `${found.length} ${found.length === 1 ? "match" : "matches"}, best first`}
      </p>
      <ul className={card}>{found.map(({ item: s, match }) => <Row key={s.id} session={s} open={p.open} menu={menuOf} answer={answer} matched={new Set(match.positions)} news={news.has(s.id)} now={now} selected={s.id === p.selected} dense={dense} at={placeOf(s)} />)}</ul>
    </>
  );
  // Searching, before a word: every session, the most recent first. Beside
  // the chat, one picked closes it, and the list is back as it was.
  const latest = listedHere.slice().sort((a, b) => recent(b) - recent(a));
  const pickLatest = (id: string) => {
    if (!dense) return p.open(id);
    closeSearch();
    afterLayers(() => p.open(id));
  };
  const everyone = (
    <>
      <p className={`${dense ? "px-4 pt-2" : "px-6 pt-1"} pb-1.5 text-[12.5px] text-ink3`}>Most recent first</p>
      <ul className={card}>{latest.map((s) => <Row key={s.id} session={s} open={pickLatest} menu={menuOf} news={news.has(s.id)} now={now} selected={s.id === p.selected} dense={dense} at={placeOf(s)} />)}</ul>
    </>
  );
  const back = up && (
    <button className={`-ml-1 flex items-center gap-0.5 text-ink2 hover:text-ink ${dense ? "min-h-7 text-[12.5px]" : "min-h-11 text-[15px]"}`} onClick={() => p.go(up)}>
      <Icon name="back" className={dense ? "size-4" : "size-5"} />{group ? host : "Sessions"}
    </button>
  );
  const field = (
    <input {...noFill}
      type="search"
      value={query}
      onChange={(e) => setQuery(e.target.value)}
      onKeyDown={searchKeys}
      // Beside the chat, the box is always there: going into it is
      // searching, as the phone's magnifying glass is.
      onFocus={() => dense && !searching && openSearch()}
      onClick={() => dense && !searching && openSearch()}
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
  const options = { choice: act, set: setActivity, quiet: quietOnes.length, unread: unread.length, markAll, machines: undefined as Machines | undefined };
  const machinesOf = { word: hostedMode() ? "computer" : "host", list: [...new Set(p.sessions.map(hostOf))].sort((a, b) => a.localeCompare(b)).map((h) => ({ name: h, count: p.sessions.filter((s) => hostOf(s) === h).length })), at: host, pick: (h?: string) => p.go(h ? { host: h } : {}), add: () => {
    // A hosted account's computers are added from the phone.
    if (hostedMode()) return setNotice({ text: "Your phone adds computers: in the PiRC app's settings." });
    addLayer.show();
    setAdding(true);
  } };
  options.machines = machinesOf;
  const start = launchable(shown) || liveLaunchers.length > 0 ? () => launchFrom(shown, liveLaunchers) : undefined;
  // ⌘K's box (Palette.tsx): with nothing typed, the sessions waiting then
  // recent, the open one's actions and ways to move; typed, every session,
  // computer, group and setting too. ⌘P starts with all of it.
  const paletteChoices = (all: boolean): Choice[] => {
    const out: Choice[] = [];
    const sessionChoice = (s: SessionView, group: string): Choice => ({ key: `s:${s.id}`, group, label: title(s), sub: placeOf(s), tag: needTag(s, news.has(s.id)), words: [s.cwd, s.model?.name, s.model?.id, agentName(s)].filter(Boolean).join(" "), run: () => p.open(s.id) });
    const list = all ? p.sessions.filter((s) => s.id !== p.selected).sort((a, b) => recent(b) - recent(a)) : waitingThenRecent(p.sessions, news, p.selected, 6);
    out.push(...list.map((s) => sessionChoice(s, all ? "Sessions" : "Waiting, then recent")));
    const s = p.selected ? p.sessions.find((x) => x.id === p.selected) : undefined;
    if (s) {
      const g = `This session · ${title(s)}`;
      const busy = s.working || s.compacting;
      if (s.model) out.push({ key: "a:model", group: g, label: "Change model", sub: s.model.name || s.model.id, run: () => {
        rowLayer.show();
        setRowMenu({ id: s.id, mode: "model" });
      } });
      out.push({ key: "a:compact", group: g, label: "Compact", disabled: busy, words: "context", run: () => void run(s.id)("compact", {}) });
      out.push({ key: "a:find", group: g, label: "Find in chat", keys: [`${cmd}F`], words: "search", run: () => window.dispatchEvent(new Event("pirc-find")) });
      for (const it of rowItems(s, news.has(s.id), true)) {
        if (it.disabled) continue;
        out.push({ key: `a:${it.act}`, group: g, label: it.label.replace(/…$/, ""), keys: it.act === "abort" ? ["esc"] : undefined, run: () => {
          if (it.act === "rename" || it.act === "stop" || it.act === "launch") {
            rowLayer.show();
            setRowMenu({ id: s.id, mode: it.act });
          } else rowAct(s, it.act);
        } });
      }
    }
    const listRows = () => [...document.querySelectorAll<HTMLElement>("[data-row]")];
    const step = (by: number) => {
      const rows = listRows();
      const at = rows.findIndex((r) => r.getAttribute("data-row") === p.selected);
      const to = rows[at < 0 ? (by > 0 ? 0 : rows.length - 1) : at + by];
      const id = to?.getAttribute("data-row");
      if (id) p.open(id);
    };
    const waiting = nextWaiting(p.sessions, news, order, p.selected);
    out.push(
      { key: "g:waiting", group: "Go", label: "Next waiting session", keys: ["n"], disabled: !waiting, run: () => waiting && p.open(waiting.id) },
      { key: "g:prev", group: "Go", label: "Previous in the list", keys: [mac ? "⌥↑" : "Alt+↑"], run: () => step(-1) },
      { key: "g:next", group: "Go", label: "Next in the list", keys: [mac ? "⌥↓" : "Alt+↓"], run: () => step(1) },
      { key: "g:back", group: "Go", label: "Back", keys: [mac ? "⌘[" : "Alt+←"], run: () => history.back() },
      { key: "g:forward", group: "Go", label: "Forward", keys: [mac ? "⌘]" : "Alt+→"], run: () => history.forward() },
      { key: "g:activity", group: "Go", label: act.on ? "Turn Activity off" : "Turn Activity on", keys: [`${cmd}.`], words: "filter what needs me", run: flipActivity },
    );
    if (start) out.push({ key: "g:new", group: "Go", label: "New agent", words: "start launch", run: start });
    if (p.settings && !p.inSettings) out.push({ key: "g:settings", group: "Go", label: "Settings", keys: ["?"], words: "keys preferences", run: p.settings });
    if (!all) return out;
    for (const m of machinesOf.list) {
      out.push({ key: `h:${m.name}`, group: machinesOf.word === "host" ? "Hosts" : "Computers", label: m.name, sub: `${m.count} ${m.count === 1 ? "session" : "sessions"}`, run: () => p.go({ host: m.name }) });
      for (const grp of [...new Set(p.sessions.filter((x) => hostOf(x) === m.name).map((x) => x.place?.group).filter((x): x is string => !!x))].sort()) {
        out.push({ key: `h:${m.name}/${grp}`, group: machinesOf.word === "host" ? "Hosts" : "Computers", label: grp, sub: m.name, run: () => p.go({ host: m.name, group: grp }) });
      }
    }
    out.push(
      ...(["system", "light", "dark"] as const).map((x): Choice => ({ key: `t:${x}`, group: "Settings", label: `Appearance: ${x === "system" ? "Automatic" : x === "light" ? "Light" : "Dark"}`, sub: scheme === x ? "now" : undefined, words: "theme colour color", run: () => setScheme(x) })),
      { key: "t:keys", group: "Settings", label: "Turn keyboard shortcuts off", words: "keys letters", run: () => setKeys(false) },
      { key: "t:read", group: "Settings", label: "Mark all as read", disabled: unread.length === 0, run: markAll },
      { key: "t:add", group: "Settings", label: `Add a ${machinesOf.word}`, words: "pair invite join", run: machinesOf.add },
    );
    return out;
  };
  if (dense) {
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-paper">
        <div className="flex-none px-3 pt-3 pb-1">
          {back}
          <div className="flex items-center gap-1.5">
            <div ref={search} className="flex min-w-0 flex-1"><label className="flex h-[30px] min-w-0 flex-1 items-center gap-1.5 rounded-[7px] bg-wash px-2 text-ink3 focus-within:ring-2 focus-within:ring-accent/40">
              <Icon name="search" className="size-3.5 flex-none" />
              {field}
              {query || searching
                ? <button className="grid size-5 flex-none place-items-center text-ink3 hover:text-ink" onClick={() => (query ? setQuery("") : closeSearch())} aria-label={query ? "Clear the search" : "Close the search"} title={query ? "Clear (Esc)" : "Close (Esc)"}><Icon name="close" className="size-3.5" /></button>
                : <kbd className="flex-none rounded border border-rule bg-card px-1 font-mono text-[11px] leading-4 text-ink3" aria-hidden="true">/</kbd>}
            </label></div>
            {start && (
              <button className="flex h-[30px] flex-none items-center gap-1 rounded-[7px] bg-brand px-2.5 text-[13px] font-semibold text-on-brand" onClick={start} aria-label="New agent" title="New agent">
                <Icon name="plus" className="size-3.5" />New
              </button>
            )}
          </div>
          {shown.length > 0 && (
            <div className="flex min-h-8 items-center px-1 text-[12.5px]">
              <ActivityMenu {...options} below>
                {(open, setOpen) => (
                  <ActivityToggle on={act.on} asking={asking} flip={flipActivity} menu={() => setOpen(true)} dense>
                    <button className={`flex min-h-7 items-center rounded-md px-1 hover:bg-wash ${open ? "text-ink" : "text-ink3"}`} onClick={() => setOpen(!open)} aria-haspopup="menu" aria-expanded={open} aria-label="Activity options" title="Activity options">
                      <svg viewBox="0 0 10 10" className="size-2.5 fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>
                    </button>
                  </ActivityToggle>
                )}
              </ActivityMenu>
            </div>
          )}
        </div>
        <div ref={box} className="min-h-0 flex-1 overflow-y-auto pb-3">
          {joined}
          {none}
          <div ref={lines}>{query.trim() ? results : searching ? everyone : listed}</div>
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
      <header className="px-4 pt-2">
        {back}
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
      <div ref={lines}>{query.trim() ? results : searching ? everyone : listed}</div>
      {!searchKeyboard && (
        <Dock
          settings={p.settings}
          inSettings={p.inSettings}
          search={openSearch}
          asking={asking}
          flip={flipActivity}
          options={options}
          launch={start}
        />
      )}
      {overlays}
    </div>
  );
});

// A host's or group's counts: how many ask a question, how many finished
// since last opened, how many working.
function tally(sessions: SessionView[], news: Set<string>) {
  const n = (c: string) => sessions.filter((s) => counted(s, news.has(s.id)) === c).length;
  return { asking: n("asking"), fresh: n("done"), working: n("working") };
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
        <div key={w} className="flex flex-col gap-2 border-rule px-5 py-3.5 border-0 bg-card mx-0 my-0 rounded-none">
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

// A row: its agent's mark on a tile, a dot on its corner for what needs you
// (orange, it asks; green, something new); the name, and when it last had
// a message or three pulsing dots while pi works; under them, what pi asks
// or the latest message, after where it runs in a search. Beside the chat
// (dense), the same a size smaller.
// What gives way to a row's buttons shown with a mouse over it.
const HOVER_HIDES = "[@media(hover:hover)]:group-focus-within:invisible [@media(hover:hover)]:group-hover:invisible";

// A row's own second line in place of the latest message: a failed turn's
// error, in red; what a working one is doing now, as code.
type Line = { text: string; bad?: boolean; code?: boolean; bar?: number; still?: boolean };

// A message of the session's on its way, as the row shows it.
export type RowUpload = Required<Pick<Pending, "uploads" | "sent" | "total">> & { upload: NonNullable<Pending["upload"]> };

// With stack, where it runs is a line of its own above what it says.
function CardRow(p: { session: SessionView; news: boolean; matched?: Set<number>; time: string; at?: string; dense?: boolean; wrap?: boolean; stack?: boolean; line?: Line }) {
  const s = p.session;
  const q = s.questions?.[0];
  // Asking, without the question held (not watched): its title from the state.
  const bare = !q && asks(s);
  const waits = q ? undefined : waitsFor(s);
  const said = p.line ? p.line.text : q ? q.title : bare ? s.sessionModel?.waitingText || "Asks you something" : waits ? waits.text : s.last ? `${s.last.who === "user" ? "You: " : ""}${s.last.text}` : "";
  return (
    <span className="col-span-full flex min-w-0 items-center gap-3">
      <AgentTile agent={markOf(s)} dot={q || bare || waits?.you ? "asking" : p.news ? "done" : undefined} small={p.dense} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2.5">
          <span className={`min-w-0 flex-1 truncate ${p.dense ? "text-[14px]" : "text-base"} tracking-[-0.012em] ${q || bare || p.news ? "font-semibold" : ""}`}>{p.matched ? <Marked text={title(s)} offset={0} positions={p.matched} /> : title(s)}</span>
          {/* With a mouse over the row, or the focus in it, its pin and
              menu buttons (Row) take this place. */}
          <span className={`flex flex-none items-center gap-2.5 ${HOVER_HIDES}`}>
            {s.pinned && !p.at && <span className="flex-none text-ink3"><Icon name="pin" className="size-3" /></span>}
            {s.notificationsMuted && <span className="flex-none text-ink3"><Icon name="muted" className="size-3" /></span>}
            {s.working || s.compacting ? <Busy small={p.dense} /> : <span className={`flex-none ${p.dense ? "text-[12px]" : "text-[13px]"} text-ink3 tabular-nums`}>{p.time}</span>}
          </span>
        </span>
        {p.stack && p.at && <span className={`block truncate ${p.dense ? "text-[12px]" : "text-[13px]"} leading-snug text-ink3`}>{p.at}</span>}
        {((p.at && !p.stack) || said) && (
          <span className={`mt-px block ${p.wrap || p.stack ? "line-clamp-3" : "truncate"} [@media(hover:hover)]:group-focus-within:pr-14 [@media(hover:hover)]:group-hover:pr-14 ${p.dense ? "text-[12.5px]" : "text-[13.5px]"} leading-snug ${p.line?.bad ? "text-block" : p.line?.code ? "font-mono text-[0.92em] text-ink2" : q || bare || waits ? "text-ink2" : "text-ink3"}`}>
            {p.at && !p.stack && <span className="font-medium text-ink2">{p.at}</span>}{p.at && !p.stack && said && " · "}{said}
          </span>
        )}
      </span>
    </span>
  );
}

// What a session on the session model waits on other than a question here
// (those are its questions): a dialog only its terminal answers, which
// needs the person; a usage limit; a background task. In the agent's words
// when it gave them.
function waitsFor(s: SessionView): { text: string; you: boolean } | undefined {
  const m = s.sessionModel;
  if (m?.status !== 3 || m.waitingFor === 1) return undefined;
  const said = m.waitingFor === 2 ? "A dialog waits in its terminal" : m.waitingFor === 3 ? "Waits for a usage limit" : m.waitingFor === 4 ? "Waits for a background task" : "Waits";
  const text = !m.waitingText ? said : m.waitingFor === 2 ? `In its terminal: ${m.waitingText}` : `Waiting: ${m.waitingText}`;
  return { text, you: m.waitingFor === 2 };
}

// The session's agent's mark on a tile: its own colour, or dark on a
// light page and light on a dark one.
function AgentTile(p: { agent: string; dot?: "asking" | "done"; small?: boolean }) {
  const tile = agentTile(p.agent);
  return (
    <span className={`relative grid flex-none place-items-center ${tile.className} ${p.small ? "size-[30px] rounded-[9px]" : "size-[34px] rounded-[10px]"}`} style={tile.style}>
      <AgentMark agent={p.agent || "?"} className={p.agent === "pi" ? "size-3.5" : "size-[17px]"} />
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

// Folded at first once a folder has had nothing for this long.
const QUIET_MS = 7 * 24 * 3600 * 1000;

// Where a session runs, for a list with no headings: host · folder.
const placeOf = (s: SessionView) => [hostOf(s), s.place?.group].filter(Boolean).join(" · ");

// What Activity's options offer about computers: each with its sessions,
// the one shown, and adding one.
interface Machines {
  word: string;
  list: { name: string; count: number }[];
  at?: string;
  pick: (host?: string) => void;
  add: () => void;
}

interface Options {
  choice: ActivityChoice;
  set: (c: ActivityChoice) => void;
  quiet: number;
  unread: number;
  markAll: () => void;
  machines?: Machines;
}

// Activity's options: how it groups, whether quiet sessions show, which
// computer, marking all read, adding a computer. Under the button beside
// the list, over it at the foot.
function ActivityMenu(p: Options & { below?: boolean; children: (open: boolean, setOpen: (open: boolean) => void) => React.ReactNode }) {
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
  const m = p.machines;
  const c = p.choice;
  const item = `flex w-full items-center gap-2 rounded-lg px-2.5 text-left hover:bg-wash disabled:text-ink3 disabled:hover:bg-transparent ${p.below ? "min-h-8 text-[13px]" : "min-h-11 text-[15px]"}`;
  const head = "px-2.5 pt-1 pb-0.5 pl-[42px] text-[11.5px] font-semibold text-ink3";
  const tick = (on: boolean) => <span className="w-6 flex-none text-[13px] text-ink2" aria-hidden="true">{on ? "✓" : ""}</span>;
  const pick = (f: () => void) => () => {
    setOpen(false);
    f();
  };
  return (
    <div ref={self} className="pointer-events-auto relative flex items-center">
      {open && (
        <div className={`absolute z-30 max-h-[70vh] w-60 overflow-y-auto rounded-xl bg-card p-1 shadow-[0_8px_30px_rgb(20_20_40/0.18)] ring-[0.5px] ring-rule ${p.below ? "top-full left-0 mt-1" : "bottom-full left-1/2 mb-2 -translate-x-1/2"}`} role="menu" aria-label="Activity">
          <p className={head}>Group</p>
          <button role="menuitemradio" aria-checked={c.by === "need"} className={item} onClick={pick(() => p.set({ ...c, on: true, by: "need" }))}>{tick(c.by === "need")}<span className="flex-1">By what needs you</span></button>
          <button role="menuitemradio" aria-checked={c.by === "place"} className={item} onClick={pick(() => p.set({ ...c, on: true, by: "place" }))}>{tick(c.by === "place")}<span className="flex-1">By {m?.word ?? "computer"} and group</span></button>
          <hr className="mx-2.5 my-1 border-rule" />
          <button role="menuitemcheckbox" aria-checked={c.quiet} className={item} onClick={pick(() => p.set({ ...c, quiet: !c.quiet }))}>{tick(c.quiet)}<span className="flex-1">Quiet sessions too</span><span className="text-[12px] text-ink3 tabular-nums">{p.quiet}</span></button>
          {m && (
            <>
              <hr className="mx-2.5 my-1 border-rule" />
              <p className={head}>{m.word === "host" ? "Hosts" : "Computers"}</p>
              {[{ name: undefined, label: "All", count: m.list.reduce((n, h) => n + h.count, 0) }, ...m.list.map((h) => ({ name: h.name as string | undefined, label: h.name, count: h.count }))].map((h) => (
                <button key={h.label} role="menuitemradio" aria-checked={m.at === h.name} className={item} onClick={pick(() => m.pick(h.name))}>
                  {tick(m.at === h.name)}
                  <span className="min-w-0 flex-1 truncate">{h.label}</span>
                  <span className="text-[12px] text-ink3 tabular-nums">{h.count}</span>
                </button>
              ))}
            </>
          )}
          <hr className="mx-2.5 my-1 border-rule" />
          <button role="menuitem" className={item} disabled={p.unread === 0} onClick={pick(p.markAll)}><span className="pl-6">Mark all as read</span></button>
          {m && (
            <button role="menuitem" className={`${item} justify-between`} onClick={pick(m.add)}>
              <span className="pl-6">Add a {m.word}</span>
              <span className="grid size-[19px] place-items-center rounded-full text-ink3 ring-[1.5px] ring-current" aria-hidden="true"><Icon name="plus" className="size-3" /></span>
            </button>
          )}
        </div>
      )}
      {p.children(open, setOpen)}
    </div>
  );
}

// The Activity button: tapped, on or off; held or right-clicked, its
// options. An orange dot while something asks and Activity is off.
function ActivityToggle(p: { on: boolean; asking: number; flip: () => void; menu: () => void; dense?: boolean; children?: React.ReactNode }) {
  const press = useMenuPress(() => p.menu());
  const said = `Activity${p.on ? ", on" : p.asking ? `, ${p.asking} asking` : ""}`;
  const dot = p.asking > 0 && !p.on && <span className={`absolute size-2 rounded-full bg-attn ring-2 ${p.dense ? "top-0.5 left-[15px] ring-paper" : "top-1.5 right-1.5 ring-card"}`} aria-hidden="true" />;
  if (p.dense) {
    return (
      <>
        <button className={`relative flex min-h-7 items-center gap-1.5 rounded-md px-1.5 hover:bg-wash ${p.on ? "bg-wash font-medium text-ink" : "text-ink2"}`} onClick={p.flip} {...press} aria-pressed={p.on} aria-label={said} aria-keyshortcuts="Meta+." title="Activity (⌘.)">
          <Icon name="activity" className="size-3.5" />Activity{dot}
        </button>
        {p.children}
      </>
    );
  }
  return (
    <button className={`relative grid size-10 place-items-center rounded-full ${p.on ? "bg-ink text-paper" : ""}`} onClick={p.flip} {...press} aria-pressed={p.on} aria-label={said} aria-haspopup="menu">
      <Icon name="activity" className="size-5" />
      {dot}
    </button>
  );
}

// The buttons at the foot of the list on a phone, floating over it:
// Settings, Search and Activity (an orange dot while something asks), and
// New agent.
function Dock(p: { settings?: () => void; inSettings?: boolean; search: () => void; asking: number; flip: () => void; options: Options; launch?: () => void }) {
  const glass = "pointer-events-auto flex h-12 items-center rounded-full bg-card/80 text-ink shadow-[0_2px_12px_rgb(20_20_40/0.12)] ring-[0.5px] ring-rule backdrop-blur-xl backdrop-saturate-[1.6]";
  return (
    <div className="pointer-events-none sticky bottom-[max(1.25rem,env(safe-area-inset-bottom))] z-20 mt-auto flex pt-6 items-end justify-between gap-3 px-4 pb-2">
      {p.settings
        ? <button className={`${glass} w-12 justify-center`} onClick={p.settings} aria-label={p.inSettings ? "Close settings" : "Settings"} aria-pressed={p.inSettings ?? false}><Icon name="settings" className="size-5" /></button>
        : <span />}
      <div className={`${glass} gap-1 px-1.5`}>
        <button className="grid size-10 place-items-center rounded-full" onClick={p.search} aria-label="Search sessions" aria-keyshortcuts="/"><Icon name="search" className="size-5" /></button>
        <ActivityMenu {...p.options}>
          {(_, setOpen) => <ActivityToggle on={p.options.choice.on} asking={p.asking} flip={p.flip} menu={() => setOpen(true)} />}
        </ActivityMenu>
      </div>
      {p.launch
        ? <button className="pointer-events-auto flex h-12 items-center gap-1.5 rounded-full bg-brand px-[18px] text-[15px] font-semibold text-on-brand shadow-[0_2px_12px_rgb(20_20_40/0.18)]" onClick={p.launch}><Icon name="plus" className="size-4" />New agent</button>
        : <span />}
    </div>
  );
}

// What a host's or group's line's menu does.
type LineAct = "only" | "launch" | "fold";

// A host's or group's line. As Rex's: the host's name large, a folder's
// small and grey, each with its plus and a chevron at the end, which says
// whether it is open; folded, a dot for what needs you inside (hint), and
// a host's count. A host's name stays at the top while its sessions scroll
// under it, on the page's paper, until the next host's pushes it off.
// Beside the chat, the same a size smaller. Right-clicked or held, its
// menu.
function FoldLine(p: { name: string; host: boolean; open: boolean; dense: boolean; said: string; hint: React.ReactNode; count: number; add?: React.ReactNode; flip: () => void; menu: (at?: { x: number; y: number }) => void }) {
  const press = useMenuPress(p.menu);
  const { dense, host, open } = p;
  return (
    <div data-line {...press} className={`group/h flex select-none [-webkit-touch-callout:none] items-center ${dense ? "pr-1.5" : "pr-2"} ${host ? `sticky top-0 z-[5] bg-paper ${dense ? "mt-2 min-h-9 pl-5" : "mt-3 min-h-12 pl-6"}` : dense ? "min-h-8 pl-5" : "min-h-11 pl-6"}`}>
      <button
        className={`flex min-w-0 flex-1 items-center gap-2 self-stretch text-left ${host ? `${dense ? "text-[15px]" : "text-[18px]"} font-semibold tracking-[-0.015em] text-ink` : `${dense ? "text-[13px]" : "text-[14.5px]"} text-ink3`}`}
        onClick={p.flip}
        aria-expanded={open}
        aria-label={p.said}
        aria-keyshortcuts="Shift+F10"
      >
        <span className="truncate">{p.name}</span>
        {!open && p.hint}
        {!open && host && <span className={`${dense ? "text-[12px]" : "text-[13px]"} font-normal text-ink3 tabular-nums`}>{p.count}</span>}
      </button>
      {p.add}
      <button className={`grid flex-none place-items-center text-ink3 hover:text-ink ${dense ? "size-7" : "size-11"}`} onClick={p.flip} tabIndex={-1} aria-hidden="true">
        <svg viewBox="0 0 24 24" className={`${dense ? "size-[15px]" : "size-[18px]"} fill-none stroke-current stroke-[1.7] transition-transform ${open ? "rotate-90" : ""}`}><path d="M9 6l6 6-6 6" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
    </div>
  );
}

// Among the pinned, dragged with a mouse: where it is dropped, said by the
// row under the pointer, and the move made when it is let go.
interface Drag {
  start: () => void;
  over: (below: boolean) => void;
  end: () => void;
}

// Under the open session's row beside the chat, its subagents with chats
// of their own: each opens its chat, the one open marked.
function SideSubagents(p: { session: SessionView }) {
  const side = useContext(SideChildren);
  const now = useNow();
  const id = p.session.id;
  const [open, setOpen] = useState(unfolded.has(id));
  const kids = chatChildren(p.session.sessionModel?.children ?? []);
  if (!side || !kids.length) return null;
  const ended = kids.filter((c) => !running(c));
  // Folded, the ended ones but the open one are behind one line.
  const shown = open ? kids : kids.filter((c) => running(c) || c.id === side.selected);
  const fold = () => {
    if (open) unfolded.delete(id);
    else unfolded.add(id);
    setOpen(!open);
  };
  const row = (c: ChildView) => {
    const state = childState(c, now);
    const on = side.selected === c.id;
    return (
      <li key={c.id}>
        <button className={`relative flex min-h-9 w-full items-center gap-2 py-1.5 pr-3 pl-9 text-left hover:bg-wash ${on ? "bg-wash before:absolute before:inset-y-1 before:left-0 before:w-0.5 before:rounded-full before:bg-ink" : ""}`} aria-current={on || undefined} onClick={() => side.open(id, c.id)}>
          <span className={`size-1.5 flex-none rounded-full ${state.tone === "run" ? "bg-brand" : state.tone === "bad" ? "bg-block" : "bg-ink3/50"}`} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[13.5px] text-ink">{childName(c)}</span>
          <span className={`flex-none text-[12px] ${state.tone === "bad" ? "text-block" : "text-ink3"}`}>{state.text}</span>
        </button>
      </li>
    );
  };
  return (
    <li>
      <ul className="flex flex-col pb-1" aria-label={`Subagents of ${title(p.session)}`}>
        {shown.filter(running).map(row)}
        {ended.length > 0 && (
          <li>
            <button className="flex min-h-8 w-full items-center gap-1.5 py-1 pr-3 pl-9 text-left text-[12.5px] text-ink3 hover:bg-wash hover:text-ink2" aria-expanded={open} onClick={fold}>
              <span className="min-w-0 truncate">{foldWords(ended)}</span>
              <svg viewBox="0 0 10 10" className={`size-2.5 flex-none fill-none stroke-current stroke-[1.4] transition-transform ${open ? "rotate-90" : ""}`} aria-hidden="true"><path d="M4 2l3 3-3 3" /></svg>
            </button>
          </li>
        )}
        {shown.filter((c) => !running(c)).map(row)}
      </ul>
    </li>
  );
}

function Row(p: { session: SessionView; window?: string; open: (id: string) => void; menu: (s: SessionView, at?: { x: number; y: number }) => void; pin?: (s: SessionView) => void; answer?: (s: SessionView, body: { option?: number; confirmed?: boolean }) => Promise<void>; lit?: boolean; matched?: Set<number>; news: boolean; now: number; selected?: boolean; dense?: boolean; at?: string; stack?: boolean; line?: Line; drag?: Drag; drop?: "before" | "after" }) {
  const s = p.session;
  const press = useMenuPress((at) => p.menu(s, at));
  const last = s.last;
  const choices = choicesOf(s, !!p.answer);
  const [sending, setSending] = useState(false);
  const reply = async (body: { option?: number; confirmed?: boolean }) => {
    if (sending) return;
    setSending(true);
    try {
      await p.answer!(s, body);
    } finally {
      setSending(false);
    }
  };
  // Beside the chat, the session open in it is marked.
  const selected = p.selected ? "bg-wash shadow-none before:absolute before:inset-y-1.5 before:left-0 before:w-0.5 before:rounded-full before:bg-ink" : "";
  const said = rowSaid({
    title: title(s),
    status: { on: s.working, compacting: s.compacting, asks: asks(s), news: p.news },
    at: last?.at,
    now: p.now,
    window: p.window,
    where: p.matched && where(s),
    muted: s.notificationsMuted,
    pinned: !!s.pinned,
    hidden: s.hidden,
    usage: s.usage && usageSaid(s.usage),
  });
  return (
    <>
    <li
      data-line
      className={`group relative transition-colors ${p.lit ? "bg-wash duration-100" : "duration-700"} ${p.drop === "before" ? "shadow-[inset_0_2px_0_var(--color-ink)]" : p.drop === "after" ? "shadow-[inset_0_-2px_0_var(--color-ink)]" : ""}`}
      {...(p.drag ? {
        draggable: true,
        onDragStart: (e: React.DragEvent) => {
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", title(s));
          p.drag!.start();
        },
        onDragOver: (e: React.DragEvent) => {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          p.drag!.over(e.clientY > r.top + r.height / 2);
        },
        onDrop: (e: React.DragEvent) => e.preventDefault(),
        onDragEnd: () => p.drag!.end(),
      } : {})}
    >
      <button
        className={`grid select-none [-webkit-touch-callout:none] w-full scroll-mt-28 scroll-mb-2 focus-visible:-outline-offset-2 text-left active:bg-wash focus-visible:rounded-[inherit] relative grid-cols-[14px_minmax(0,1fr)_auto] gap-x-2 gap-y-px items-center ${p.dense ? "min-h-[50px] py-[7px] pr-3 pl-3 hover:bg-wash" : "min-h-[58px] py-2 pr-4 pl-3.5"} ${selected}`}
        onClick={() => p.open(s.id)}
        {...press}
        aria-label={said}
        aria-current={p.selected || undefined}
        aria-keyshortcuts="Shift+F10"
        data-row={s.id}
      >
        <CardRow session={s} news={p.news} matched={p.matched} time={last ? ago(last.at, p.now) : ""} at={p.at} dense={p.dense} wrap={choices.length > 0} stack={p.stack} line={p.line} />
      </button>
      {p.line?.bar !== undefined && <span className={`pointer-events-none absolute bottom-0 left-0 h-[3px] ${p.line.still ? "bg-ink3" : "bg-brand"} transition-[width] duration-200`} style={{ width: `${p.line.bar}%` }} aria-hidden="true" />}
      {choices.length > 0 && (
        <div className={`flex flex-wrap gap-2 ${p.dense ? "pb-2 pl-[54px] pr-3" : "pb-2.5 pl-[60px] pr-4"}`}>
          {choices.map((c) => (
            <button
              key={c.label}
              data-skip
              disabled={sending}
              aria-label={`Answer ${c.label}`}
              className="min-h-[34px] max-w-full rounded-[10px] border-[1.5px] border-rule bg-card px-3 text-left text-[13.5px] font-medium text-ink active:bg-wash disabled:text-ink3"
              onClick={() => void reply(c.body)}
            >
              {c.lead && <span className="mr-2 font-mono text-[12px] font-semibold text-ink3">{c.lead}</span>}
              {c.label}
            </button>
          ))}
        </div>
      )}
      {/* With a mouse, over the row or with the focus in it: its menu, so
          that it can be found without knowing to right-click. Out of the tab
          order, which the menu key and Shift+F10 on the row stand for. */}
      {p.pin && s.requests?.includes("set_pinned") && (
        <button
          tabIndex={-1}
          data-skip
          aria-label={s.pinned ? `Unpin ${title(s)}` : `Pin ${title(s)}`}
          title={s.pinned ? "Unpin" : "Pin"}
          className={`edge absolute top-1/2 hidden -translate-y-1/2 items-center justify-center rounded-full bg-card shadow-[0_1px_4px_rgb(0_0_0/0.12)] ring-1 ring-rule hover:text-ink [@media(hover:hover)]:group-focus-within:flex [@media(hover:hover)]:group-hover:flex right-9 size-6 ${s.pinned ? "text-ink" : "text-ink2"}`}
          onClick={() => p.pin!(s)}
        >
          <Icon name="pin" className="size-4" />
        </button>
      )}
      <button
        tabIndex={-1}
        data-skip
        aria-label={`Actions for ${title(s)}`}
        aria-haspopup="menu"
        title="Actions"
        className="edge absolute top-1/2 hidden -translate-y-1/2 items-center justify-center rounded-full bg-card text-ink2 shadow-[0_1px_4px_rgb(0_0_0/0.12)] ring-1 ring-rule hover:text-ink [@media(hover:hover)]:group-focus-within:flex [@media(hover:hover)]:group-hover:flex right-2 size-6"
        onClick={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          p.menu(s, { x: r.right - 240, y: r.bottom + 4 });
        }}
      >
        <Icon name="more" className="size-5" />
      </button>
    </li>
    {p.selected && p.dense && <SideSubagents session={s} />}
    </>
  );
}

// The answers a tap gives a session's question from its row: a confirm's,
// or a select's of four at most; none for any other.
function choicesOf(s: SessionView, can: boolean): { label: string; lead?: string; body: { option?: number; confirmed?: boolean } }[] {
  const q = s.questions?.[0];
  if (!can || !q?.answerable) return [];
  if (q.kind === "confirm") return [{ label: "No", body: { confirmed: false } }, { label: "Yes", body: { confirmed: true } }];
  const o = q.options ?? [];
  if (q.kind === "select" && o.length > 0 && o.length <= 4) return o.map((label, i) => ({ label, lead: String(i + 1), body: { option: i } }));
  return [];
}

// A row held on a touch screen: its chat's last exchange above the menu,
// as the apps' lifted row: the reader's message, the latest reply and the
// step running, cut short; what it asks, at the end. Read as held now,
// nothing watched for it; the row's own line when none is.
function Peek(p: { session: SessionView }) {
  const s = p.session;
  const [chat, setChat] = useState<ChatView | null>();
  useEffect(() => {
    let on = true;
    api.call<{ chat: ChatView | null }>(`/api/chat/${encodeURIComponent(s.id)}`).then((r) => on && setChat(r.chat), () => on && setChat(null));
    return () => {
      on = false;
    };
  }, [s.id]);
  const items = chat?.items ?? [];
  const from = items.findLastIndex((i) => i.kind === "user");
  const user = from < 0 ? undefined : (items[from] as { text: string }).text.trim();
  const after = from < 0 ? items : items.slice(from + 1);
  const reply = after.flatMap((i) => (i.kind === "assistant" ? [i.blocks.filter((b) => b.kind === "text").map((b) => b.text.trim()).filter(Boolean).join("\n\n")] : [])).filter(Boolean).at(-1);
  const end = after.at(-1);
  const step = end?.kind === "tool" && !end.result ? mainArg(end) : undefined;
  const asked = s.questions?.[0]?.title;
  const fallback = chat !== undefined && items.length === 0 && s.last ? `${s.last.who === "user" ? "You: " : ""}${s.last.text}` : undefined;
  return (
    <div className="mx-4 mb-3 flex max-h-[45vh] flex-col justify-end gap-2.5 overflow-hidden rounded-[14px] bg-sheet-card p-3.5 text-[13.5px] leading-snug">
      {user && <p className="ml-10 line-clamp-3 self-end rounded-[14px] bg-wash px-3 py-2 text-ink">{user}</p>}
      {reply && <p className="line-clamp-6 whitespace-pre-line text-ink2">{reply}</p>}
      {fallback && <p className="line-clamp-4 text-ink2">{fallback}</p>}
      {step && <p className="line-clamp-2 rounded-[10px] bg-wash px-2.5 py-1.5 font-mono text-[12px] text-ink2">{step}</p>}
      {asked && <p className="line-clamp-4 font-medium text-attn">{asked}</p>}
      {chat === undefined && <p className="text-ink3">Loading…</p>}
    </div>
  );
}

/** With no computer yet: how to add one, for pi and for Claude Code, as the app says it. */
function FirstComputer() {
  const code = (t: string) => <code className="font-mono text-[14px] break-all text-ink select-all">{t}</code>;
  return (
    <ol className="flex max-w-[44ch] list-none flex-col gap-3 font-read leading-relaxed text-ink2">
      <li>PiRC shows the pi and Claude Code sessions on your computers. On each one, macOS or Linux:</li>
      <li className="flex gap-2"><span className="w-5 flex-none">1.</span><span>Add PiRC to your agent. For pi:<br />{code("pi install npm:pirc-extension")}<br />For Claude Code, at its prompt:<br />{code("/plugin marketplace add https://github.com/pirc-dev/pirc-claude")}<br />{code("/plugin install pirc@pirc-claude")}</span></li>
      <li className="flex gap-2"><span className="w-5 flex-none">2.</span><span>In pi or Claude Code, run {code("/pirc join")}. It shows a code.</span></li>
      <li className="flex gap-2"><span className="w-5 flex-none">3.</span><span>On the account's phone, open Settings, tap Add a computer, and scan the code.</span></li>
    </ol>
  );
}
