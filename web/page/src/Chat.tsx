// One session's chat: its items, the composer, and the session's actions.
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import Markdown from "react-markdown";
import type { AssistantItem, ChatItem, ChatView, SessionView, ToolItem, UserItem } from "../../core/view.ts";
import type { ChildView } from "../../core/model.ts";
import { live } from "./live.ts";
import { FILES_MAX, IMAGES_MAX } from "../../core/api.ts";
import { followed, markKey } from "../../core/conversation.ts";
import { Icon } from "./icons.tsx";
import { free, useKey, useKeys } from "./keys.ts";
import { afterLayers, layerOpen, useLayer } from "./layer.ts";
import { quiet, settle, userIds } from "../../core/pending.ts";
import { itemsNow as sendsItems, newKey, sendMessage, updatePending, usePending, type Pending } from "./sends.ts";
import { markSeen } from "./seen.ts";
import { PhotosOf, sentUrl, useNoPerson, usePhotos } from "./photos.ts";
import { AgentMark, AgentName, agentName, agentOf, agentText, markOf, useAgentName } from "./agents.tsx";
import { title, where } from "./names.ts";
import { Children, OpenChild } from "./Running.tsx";
import { asks } from "./Status.tsx";
import { useHold } from "./update.ts";
import { type Run } from "./chat.ts";
import { type Part, partKey, runs, signature, isPlan, alone, messageOf } from "../../core/chat.ts";
import { Block, blocksOf, useMarkdown } from "./Markdown.tsx";
import { FileLinks } from "./fileLinks.ts";
import { useFileView } from "./FileView.tsx";
import { Called, Folded, Messaged, Opened, OpenTools, Tool, ToolViews, Waiting } from "./Tool.tsx";
import { ToolsView } from "./Tools.tsx";
import { Composer } from "./Composer.tsx";
import { CopyButton } from "./Copy.tsx";
import { saveDraft, takeDraft } from "./drafts.ts";
import { useThinkingOpen } from "./thinking.ts";
import type { Attachment, PickedFile } from "./attach.ts";
import { Uploads } from "./Upload.tsx";
import { dots, groupOf, takeEntering, useSwipe } from "./swipe.ts";
import { Rate, uploadLine } from "./upload.ts";
import { Thumbs } from "./Images.tsx";
import { FileChips } from "./Files.tsx";
import { Actions, type FromMessage, MessageSheet, pastTitle, SaidSheet } from "./SessionSheets.tsx";
import { Fresh } from "./Fresh.tsx";
import { choiceOf, latestReplyText, runsHere } from "../../core/commands.ts";
import { SideToggle } from "./SideToggle.tsx";
import { announce } from "./announce.ts";
import { Room } from "./Wide.tsx";
import { FindBar } from "./Find.tsx";
import { FromExtension, Plan } from "./Extensions.tsx";
import { besideEnded, LaunchSheet } from "./Launch.tsx";
import { connected } from "./beside.ts";
import { hostOf } from "./beside.ts";
import type { Scope } from "./Sessions.tsx";
import { type Heard, said } from "./said.ts";
import { Spend } from "./Usage.tsx";
import { type UserPart, userParts } from "./usertext.ts";
import { fence } from "./fence.ts";
import { ChangesPanel, changesOf } from "./Changes.tsx";
import { clockOf, useNow } from "./time.ts";
import { spendText, type UsageOf } from "./usage.ts";

export type { Pending };

// Offers to go back or fork from a user message; undefined where pi cannot
// (a message pi has not saved yet, a session that has ended).
const OfferFrom = createContext<((it: UserItem) => void) | undefined>(undefined);

const DONE: Record<FromMessage, string> = {
  back: "Went back to before the message; it is back in the box below",
  summary: "Went back to before the message, with a summary of what came after; the message is back in the box below",
  fork: "Forked into a new session; the message is back in the box below",
};

// A line under the header: what an action answered, or why it failed.
interface Notice {
  text: string;
  bad?: boolean;
}

// [loading]: the sessions are not known yet (listing.ts), so a session
// missing from them has not ended, only not come. [sessions]: those
// running, one of which may open a new pi in an ended one's place.
export function Chat(p: { id: string; session: SessionView | undefined; chat: ChatView | undefined; loading?: boolean; sessions?: SessionView[]; back: () => void; wide?: boolean; open?: (id: string) => void; follow?: (id: string) => void; show?: (scope: Scope) => void; pending?: Pending[]; openChild?: (childId: string) => void }) {
  const [menuOpen, setMenuOpen] = useState(false);
  // Straight to one of the session's sheets, from the composer's "/" menu.
  const [start, setStart] = useState<"resume" | "branches" | "model">();
  const markdown = useMarkdown();
  // Links in replies to files on the computer, opened from there.
  const fileView = useFileView(p.id);
  const menu = useLayer(menuOpen, () => setMenuOpen(false));
  // The session gone (pi quit, its host dropped): its menu goes too.
  const gone = !p.session;
  useEffect(() => {
    if (gone && menuOpen) menu.close();
    // menu.close reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, menuOpen]);
  const [notice, setNotice] = useState<Notice>();
  // A word on what an action did goes after a few seconds; a failure stays
  // until dismissed.
  useEffect(() => {
    if (!notice || notice.bad) return;
    const t = setTimeout(() => setNotice((n) => (n === notice ? undefined : n)), 6000);
    return () => clearTimeout(t);
  }, [notice]);
  const s = p.session;
  // The session as last seen, for where it ran once it has ended.
  const seen = useRef(s);
  if (s) seen.current = s;
  // What is being written, kept when the chat is left (drafts.ts), by its
  // conversation (markKey) once its session is known, so that a resumed
  // one keeps it.
  const draftKey = seen.current ? markKey(seen.current) : p.id;
  const [text, setText] = useState(() => takeDraft(draftKey, p.id));
  const keyed = useRef(draftKey);
  useEffect(() => {
    if (keyed.current !== draftKey) {
      keyed.current = draftKey;
      const kept = text ? "" : takeDraft(draftKey, p.id);
      if (kept) {
        setText(kept);
        return;
      }
    }
    saveDraft(draftKey, text);
    // p.id is fixed for the chat (its key in App).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftKey, text]);
  // Images and files to send with it; not kept with the draft.
  const [images, setImages] = useState<Attachment[]>([]);
  const [files, setFiles] = useState<PickedFile[]>([]);
  // The message going back or a fork is being offered from.
  const [from, setFrom] = useState<UserItem>();
  const fromLayer = useLayer(from !== undefined, () => setFrom(undefined));
  useEffect(() => {
    if (gone && from) fromLayer.close();
    // fromLayer.close reads only refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, from]);
  // Stable, so that the items it reaches do not render again.
  const offerFrom = useRef((it: UserItem) => {
    fromLayer.show();
    setFrom(it);
  }).current;
  // What a command said back to this page alone (/session, /export), in a sheet.
  const [answer, setAnswer] = useState<{ title: string; text: string }>();
  const answerLayer = useLayer(answer !== undefined, () => setAnswer(undefined));
  const showSaid = (title: string, text: string | undefined) => {
    if (!text) return;
    answerLayer.show();
    setAnswer({ title, text });
  };
  // Kept for the chat beyond this view of it (sends.ts): files on their
  // way go on while another chat is open.
  const pending = usePending(p.id, p.pending);
  const setPending = (f: (ps: Pending[]) => Pending[]) => updatePending(p.id, f);
  // The folds the reader opened or closed, for as long as the chat is open.
  const opened = useRef(new Map<string, boolean>()).current;
  // On a phone, the header lies over the chat, which starts below it.
  const over = useRef<HTMLDivElement>(null);
  const [overHeight, setOverHeight] = useState(0);
  useLayoutEffect(() => {
    const el = over.current;
    if (!el || p.wide) return;
    const measure = () => setOverHeight(el.offsetHeight);
    measure();
    const sized = new ResizeObserver(measure);
    sized.observe(el);
    return () => sized.disconnect();
  }, [p.wide]);
  // A reload for a new version would lose both.
  useHold(text !== "" || pending.length > 0);
  // Ended, the chat keeps its name, marked so.
  const ended = !s && !p.loading ? seen.current : undefined;
  // Its conversation resumed in a new process, or running in a newer one:
  // the chat goes there, however long it was gone, in this chat's place.
  const next = seen.current && p.follow ? followed(seen.current, p.sessions ?? []) : undefined;
  useEffect(() => {
    if (next) p.follow?.(next.id);
    // Once for each process it goes to.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [next?.id]);
  const items = p.chat?.items;
  // Sending needs the chat as it is, to tell pi's copy of a message from an
  // earlier one with the same text.
  const ready = Boolean(p.chat && !(p.chat.loading && p.chat.items.length === 0));
  const itemsNow = useRef(items ?? []);
  itemsNow.current = items ?? [];
  sendsItems(p.id, itemsNow.current);
  // Earlier items loaded (live.older) were not there when a message was
  // sent: none of them is pi's copy of it.
  const firstSeen = useRef(items?.[0]?.id);
  useEffect(() => {
    if (!items) return;
    const was = firstSeen.current;
    firstSeen.current = items[0]?.id;
    const at = was === undefined ? -1 : items.findIndex((x) => x.id === was);
    const loaded = at > 0 ? userIds(items.slice(0, at)) : undefined;
    setPending((ps) => settle(loaded?.size ? ps.map((x) => ({ ...x, before: new Set([...x.before, ...loaded]) })) : ps, items));
  }, [items]);
  // Open and shown, its latest message has been read: kept by its
  // conversation. Not while the page is in the background, where nobody
  // reads it, nor again when another device marks it unread meanwhile.
  const lastAt = s?.last?.at;
  const readKey = s ? markKey(s) : p.id;
  const looking = useLooking();
  const shown = useRef(s);
  shown.current = s;
  useEffect(() => {
    if (lastAt !== undefined && looking && shown.current) markSeen(shown.current, lastAt);
  }, [readKey, lastAt, looking]);
  // pi idle with a message still queued: stopped, pi puts its queue back
  // in its input box, unsent.
  const idle = s && !s.working && !s.compacting;
  const waiting = (x: Pending) => x.state === "queued" || x.state === "sent";
  const queued = pending.some(waiting);
  useEffect(() => {
    if (!idle || !queued) return;
    const t = setTimeout(() => setPending((ps) => ps.map((x) => (waiting(x) ? { ...x, state: "lost" } : x))), LOST_MS);
    return () => clearTimeout(t);
  }, [idle, queued]);
  const send = (body: string, images: Attachment[], files: PickedFile[], delivery?: "steer" | "followUp", key = newKey()) =>
    sendMessage(p.id, { key, text: body, images, files, delivery, before: userIds(itemsNow.current) }).then((t) => showSaid(body.trim().split(/\s/, 1)[0] ?? "", t));
  // pi's /copy, here: the latest reply this chat shows, to the clipboard.
  const copyLatest = () => {
    const t = latestReplyText(itemsNow.current);
    if (!t) return setNotice({ text: "There is no reply to copy yet" });
    navigator.clipboard.writeText(t).then(() => setNotice({ text: "Copied the last reply" }), () => setNotice({ text: "The browser did not let the reply be copied", bad: true }));
  };
  const run: Run = async (name, body) => {
    setNotice(undefined);
    try {
      const r = await live.command(p.id, name, body);
      if (!r.ok) setNotice({ text: `${r.code}: ${r.message}`, bad: true });
      return r;
    } catch (e) {
      setNotice({ text: (e as Error).message, bad: true });
      return undefined;
    }
  };
  // The turn under way started at its user message, by the host's clock.
  const last = items?.at(-1);
  // Its user message may be before the items loaded: the server says when.
  const since = last?.turnId ? items?.find((x) => x.kind === "user" && x.turnId === last.turnId)?.at ?? p.chat?.turnAt : undefined;
  // Esc stops the turn, as in its terminal; not while it asks a question, which
  // has its own answers, nor from a field (Esc leaves the box first).
  const keys = useKeys();
  useKey(keys && Boolean((s?.working || s?.compacting) && !s?.questions?.length), (e) => {
    if (e.key !== "Escape" || !free(e)) return;
    e.preventDefault();
    void run("abort", {});
  });
  // A screen reader hears what changes, as it changes (said.ts).
  const heard = useRef<Heard>(undefined);
  useEffect(() => {
    if (!ready) return;
    const r = said(heard.current, s, items, pending);
    heard.current = r.heard;
    for (const x of r.say) announce(x.text, x.urgent);
  }, [ready, s, items, pending]);
  useEffect(() => {
    if (notice) announce(notice.text, notice.bad);
  }, [notice]);
  const spend = useSpend(s, items?.findLast((x) => x.kind === "assistant")?.id);
  // Beside the chat on a computer, over it on a phone: one panel at a
  // time, a single step in the history, showing either the files pi
  // changed, from its edits and writes in the chat (Changes.tsx), or a run
  // of tool calls opened out of the chat (Tools.tsx), by its first call,
  // and the call shown in it. Going from one to the other changes what the
  // panel shows, not the history. A call reached from a changed file goes
  // back to that file.
  type Side = { changes: true; file?: string } | { changes?: false; first: string; at?: string; from?: string };
  const changed = useMemo(() => changesOf(items), [items]);
  const [side, setSide] = useState<Side>();
  const sideLayer = useLayer(side !== undefined, () => setSide(undefined));
  const showChanges = side?.changes === true;
  const tools = side && !side.changes ? side : undefined;
  const openSide = (next: Side) => {
    if (!side) sideLayer.show();
    setSide(next);
  };
  const toggleChanges = () => (showChanges ? sideLayer.close() : openSide({ changes: true }));
  const filesSaid = `${changed.length} ${changed.length === 1 ? "file" : "files"} changed`;
  // The run is found again in the chat as it grows; gone from it, the
  // panel closes.
  const toolRun = useMemo(() => {
    if (!tools) return undefined;
    const found = runs(items ?? []).find((r) => r.length > 0 && partKey(r[0]) === tools.first);
    return found?.flatMap((x) => ("tools" in x ? x.tools : x.item.kind === "tool" ? [x.item] : []));
  }, [tools, items]);
  const openTools = (first: string, at?: string) => openSide({ first, at });
  // A change's way back to the call that made it: the call in its run.
  const showTool = (id: string, file: string) => {
    const found = runs(items ?? []).find((r) => r.some((x) => ("tools" in x ? x.tools.some((t) => t.id === id) : x.item.id === id)));
    if (!found) return;
    document.querySelector(`[data-run="${CSS.escape(partKey(found[0]))}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    openSide({ first: partKey(found[0]), at: id, from: file });
  };
  // Finding words in the chat (Find.tsx): from the actions, or ⌘F (Ctrl+F)
  // with a keyboard, in place of the browser's, which misses messages not
  // loaded and the highlights here.
  const [finding, setFinding] = useState(0);
  useKey(keys, (e) => {
    if (e.key.toLowerCase() !== "f" || !(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || layerOpen()) return;
    e.preventDefault();
    setFinding((n) => n + 1);
  });
  // Or from ⌘K's box (Palette.tsx).
  useEffect(() => {
    const find = () => setFinding((n) => n + 1);
    window.addEventListener("pirc-find", find);
    return () => window.removeEventListener("pirc-find", find);
  }, []);
  // On a phone, a sideways swipe goes to the session beside this one in
  // its group in the list (swipe.ts); the dots under the title say where.
  const pane = useRef<HTMLDivElement>(null);
  const [group, setGroup] = useState<string[]>([]);
  useEffect(() => setGroup(p.wide ? [] : groupOf(p.id)), [p.id, p.wide, p.sessions]);
  const at = group.indexOf(p.id);
  const beside = (way: -1 | 1) => (at < 0 ? undefined : group[at + way]);
  const swipe = useSwipe(pane, {
    on: !p.wide && at >= 0 && Boolean(p.follow),
    before: true,
    after: beside(1) !== undefined,
    go: (way) => {
      const to = beside(way);
      if (to) return p.follow!(to);
      takeEntering();
      p.back();
    },
  });
  useLayoutEffect(() => {
    const from = takeEntering();
    if (!from || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    pane.current?.animate([{ transform: `translateX(${from * 30}%)`, opacity: 0.5 }, { transform: "none", opacity: 1 }], { duration: 220, easing: "ease-out" });
  }, []);
  const peekId = swipe.dx < 0 ? beside(1) : swipe.dx > 0 ? beside(-1) : undefined;
  const peek = peekId ? p.sessions?.find((x) => x.id === peekId) : undefined;
  const place = group.length > 1 && at >= 0 ? dots(group.length, at) : undefined;
  const actions = s && (
    <button className="grid size-11 flex-none place-items-center text-xl" aria-label="Session actions" onClick={() => {
      setStart(undefined);
      menu.show();
      setMenuOpen(true);
    }}>
      <Icon name="more" />
    </button>
  );
  return (
    <OpenChild.Provider value={p.openChild}>
    <Children.Provider value={s?.sessionModel?.children ?? NO_CHILDREN}>
    <FileLinks.Provider value={fileView.open}>
    <AgentName.Provider value={agentName(s ?? ended)}>
    <ToolViews.Provider value={s?.sessionModel?.tools}>
    <div className={`flex min-h-0 flex-1 ${swipe.dx ? "relative overflow-hidden" : ""}`}>
    {swipe.dx !== 0 && <Peek session={peek} dx={swipe.dx} settling={swipe.settling} />}
    <div
      ref={pane}
      className="relative flex min-h-0 min-w-0 flex-1 flex-col"
      style={swipe.dx ? { transform: `translateX(${swipe.dx}px)`, transition: swipe.settling ? "transform 180ms ease-out" : "none", boxShadow: "0 0 24px rgb(0 0 0 / 0.12)" } : undefined}
    >
      <div ref={over} className={p.wide ? "contents" : "absolute inset-x-0 top-0 z-10 backdrop-blur-xl backdrop-saturate-[1.8] bg-paper/85"}>
        <header className={`flex-none border-b border-rule ${p.wide ? "bg-card" : "border-b-0 pt-1 pb-2.5"}`}>
          {/* Beside the list: one line, as a desktop app's: the
              list's button, the title and where it runs, then what pi
              changed, the context and cost, and the actions. */}
          {p.wide && (
            <div className="@container flex min-h-12 items-center gap-2 pr-1 pl-1">
              <SideToggle />
              {s && <span {...agentText(agentOf(s), "text-ink2", "ml-1 flex-none")} title={agentName(s)}><AgentMark agent={markOf(s)} className={agentOf(s) === "pi" ? "size-3" : "size-3.5"} /></span>}
              <h1 className="max-w-[45%] min-w-0 flex-none truncate text-[15px] font-semibold tracking-[-0.01em]">{s ? title(s) : p.loading ? <Unknown /> : ended ? title(ended) : "Session ended"}</h1>
              {ended && <EndedMark />}
              {s && hostOf(s) && <span className="min-w-0 truncate text-[12.5px] text-ink3 @max-[40rem]:hidden" title={s.cwd}>{hostOf(s)}</span>}
              <span className="flex-1" />
              {changed.length > 0 && (
                <button className={`flex h-7 flex-none items-center rounded-md px-2.5 text-[12.5px] hover:bg-wash ${showChanges ? "bg-wash text-ink" : "text-ink2"}`} onClick={toggleChanges} aria-pressed={showChanges}>
                  {filesSaid}
                </button>
              )}
              {spend && <Spend usage={spend} className="px-1.5 text-[12.5px]" />}
              {actions}
            </div>
          )}
          {/* On a phone: a round way back and actions either side of
              the title in a pill, what pi is doing under it (and, if
              chosen in Settings, the context and cost). */}
          {!p.wide && (
            <div className="flex items-center gap-2.5 px-3">
              <button className="grid size-11 flex-none place-items-center rounded-full bg-card text-ink shadow-[0_2px_12px_rgb(20_20_40/0.12)]" onClick={p.back} aria-label="Sessions">
                <Icon name="back" className="size-5" />
              </button>
              <div className="flex min-w-0 flex-1 justify-center">
                <div className="flex max-w-full min-w-0 flex-col items-center rounded-[22px] bg-card px-4 pt-1 pb-1.5 text-center leading-tight shadow-[0_2px_12px_rgb(20_20_40/0.08)]">
                  <h1 className="flex max-w-full min-w-0 items-center gap-1.5 text-[15px] font-semibold tracking-[-0.015em]">{s && <span {...agentText(agentOf(s), "text-ink2", "flex-none")} title={agentName(s)}><AgentMark agent={markOf(s)} className={agentOf(s) === "pi" ? "size-[11px]" : "size-[13px]"} /></span>}<span className="truncate">{s ? title(s) : p.loading ? <Unknown /> : ended ? title(ended) : "Session ended"}</span>{ended && <EndedMark />}</h1>
                  <div className="flex max-w-full min-w-0 items-baseline gap-1.5 text-[11.5px] whitespace-nowrap text-ink3">
                    {s && <HeaderState session={s} since={since} />}
                    {spend && <><span aria-hidden="true">·</span><Spend usage={spend} short className="text-[11.5px] text-ink3" /></>}
                  </div>
                  {place && (
                    <div className="mt-1 flex gap-[5px]" role="img" aria-label={`${at + 1} of ${group.length} in this group`}>
                      {Array.from({ length: place.count }, (_, i) => <span key={i} className={`size-[5px] rounded-full ${i === place.lit ? "bg-ink" : "bg-ink3/40"}`} />)}
                    </div>
                  )}
                  {/* The files changed, a way to them, on a line of their
                      own: beside the rest, on a phone, they left no room. */}
                  {changed.length > 0 && (
                    <button className="relative flex-none text-[11.5px] text-ink2 underline-offset-2 before:absolute before:-inset-x-1 before:-inset-y-1.5 before:content-[''] hover:underline" onClick={toggleChanges}>{filesSaid}</button>
                  )}
                </div>
              </div>
              {s && (
                <button className="grid size-11 flex-none place-items-center rounded-full bg-card text-xl text-ink shadow-[0_2px_12px_rgb(20_20_40/0.12)]" aria-label="Session actions" onClick={() => {
                  setStart(undefined);
                  menu.show();
                  setMenuOpen(true);
                }}>
                  <Icon name="more" />
                </button>
              )}
            </div>
          )}
        </header>
        {notice && (
          <div className={`flex flex-none items-center gap-2 border-b border-rule py-1.5 pr-2 pl-5 text-[13.5px] ${notice.bad ? "text-block bg-block-wash " : "text-ink2 bg-wash "} `}>
            <div className="notice min-w-0 flex-1"><Markdown {...markdown}>{notice.text}</Markdown></div>
            <button className="grid size-11 flex-none place-items-center" onClick={() => setNotice(undefined)} aria-label="Dismiss"><Icon name="close" /></button>
          </div>
        )}
        {finding > 0 && (
          <FindBar asked={finding} root={() => document.querySelector<HTMLElement>("[data-chat-scroll]")} version={items} earlier={p.chat?.earlier ? () => void live.older() : undefined} close={() => setFinding(0)} />
        )}
      </div>
      {menuOpen && s && <Actions session={s} run={run} start={start} close={menu.close} say={(text) => setNotice({ text })} said={(title, text) => afterLayers(() => showSaid(title, text))} copy={copyLatest} open={p.open} find={() => afterLayers(() => setFinding((n) => n + 1))} />}
      {answer && <SaidSheet title={answer.title} text={answer.text} close={answerLayer.close} />}
      {from && s && (
        <MessageSheet
          session={s}
          item={from}
          close={fromLayer.close}
          go={async (how) => {
            const it = from;
            fromLayer.close();
            // Offered only once pi has saved the message (User).
            if (!it.entryId) return;
            const r = how === "fork" ? await run("fork", { entryId: it.entryId }) : await run("tree", { entryId: it.entryId, summarize: how === "summary" });
            if (!r?.ok) return;
            // As pi's /fork and /tree: the message comes back, to edit and send.
            setText((t) => (t.trim() ? `${it.text}\n\n${t}` : it.text));
            setNotice({ text: DONE[how] });
          }}
        />
      )}
      <OpenTools.Provider value={openTools}>
      <Opened.Provider value={opened}>
        <PhotosOf.Provider value={s ? { session: s.id, photos: s.sessionModel?.photos, noPerson: s.sessionModel?.noPerson } : undefined}>
        <OfferFrom.Provider value={s ? offerFrom : undefined}>
          <Waiting.Provider value={s?.questions?.length && last?.kind === "tool" && !last.result ? last.id : undefined as string | undefined}>
            <Items
              chat={p.chat}
              loading={p.loading}
              working={Boolean(s?.working || s?.compacting)}
              compacting={Boolean(s?.compacting)}
              asking={Boolean(s?.questions?.length)}
              pending={pending}
              retry={(x) => void send(x.text, x.images ?? [], x.files ?? [], x.delivery, x.key)}
              edit={(x) => {
                setPending((ps) => ps.filter((y) => y.key !== x.key));
                setText(text.trim() ? `${x.text}\n\n${text}` : x.text);
                if (x.images) setImages((was) => [...x.images!, ...was].slice(0, IMAGES_MAX));
                if (x.files) setFiles((was) => [...x.files!, ...was].slice(0, FILES_MAX));
              }}
              dismiss={(x) => setPending((ps) => ps.filter((y) => y.key !== x.key))}
              top={p.wide ? 0 : overHeight}
              head={s && p.chat && !p.chat.loading && !p.chat.earlier && !p.chat.truncated && p.chat.items.length === 0 && pending.length === 0 && !s.working ? (
                <Fresh session={s} more={() => {
                  setStart("resume");
                  menu.show();
                  setMenuOpen(true);
                }} resume={async (x) => {
                  const r = await run("resume", { path: x.path });
                  if (r?.ok) setNotice({ text: `Resumed ${pastTitle(x)}` });
                }} />
              ) : undefined}
            />
          </Waiting.Provider>
        </OfferFrom.Provider>
        </PhotosOf.Provider>
      </Opened.Provider>
      </OpenTools.Provider>
      {s && (
        <Composer
          session={s}
          run={run}
          text={text}
          setText={setText}
          images={images}
          setImages={setImages}
          files={files}
          setFiles={setFiles}
          ready={ready}
          since={since}
          ui={p.chat?.ui}
          wide={p.wide}
          choose={(c) => {
            const how = choiceOf(c);
            if (how.kind === "terminal") return setNotice({ text: `/${c.name} runs only in the terminal` });
            if (c.action === "copy") {
              copyLatest();
              return setText("");
            }
            if (how.kind === "fill") return setText(`/${c.name} `);
            if (how.kind === "send") {
              void send(`/${c.name}`, [], [], undefined);
              return setText("");
            }
            setText("");
            if (how.kind === "pick" && c.action === "fork") return setNotice({ text: "Tap one of your messages to fork from it" });
            const sheet = how.kind === "setting" ? (how.id === "model" ? "model" : undefined) : how.takes === 3 ? "resume" : "branches";
            setStart(sheet);
            menu.show();
            setMenuOpen(true);
          }}
          send={(delivery) => {
            if ((!text.trim() && images.length === 0 && files.length === 0) || !ready) return;
            if (!images.length && !files.length && runsHere(text, s.sessionModel?.actions ?? []) === "copy") {
              copyLatest();
              return setText("");
            }
            void send(text, images, files, delivery);
            setText("");
            setImages([]);
            setFiles([]);
          }}
        />
      )}
      {!s && !p.loading && <Ended was={seen.current} sessions={p.sessions ?? []} open={p.open} />}
    </div>
    {side?.changes && changed.length > 0 && <ChangesPanel files={changed} open={side.file} setOpen={(file) => setSide({ changes: true, file })} wide={Boolean(p.wide)} close={sideLayer.close} show={showTool} />}
    {tools && toolRun && toolRun.length > 0 && (
      <ToolsView
        tools={toolRun}
        model={s?.sessionModel?.tools}
        at={tools.at}
        setAt={(at) => setSide({ ...tools, at })}
        back={tools.from !== undefined ? () => setSide({ changes: true, file: tools.from }) : undefined}
        waiting={s?.questions?.length && last?.kind === "tool" && !last.result ? last.id : undefined}
        wide={Boolean(p.wide)}
        close={sideLayer.close}
      />
    )}
    </div>
    {fileView.view}
    </ToolViews.Provider>
    </AgentName.Provider>
    </FileLinks.Provider>
    </Children.Provider>
    </OpenChild.Provider>
  );
}

// Beside an ended session's name.
function EndedMark() {
  return <span className="flex-none self-center rounded-full bg-wash px-2 py-0.5 text-[12px] font-semibold text-ink2">Ended</span>;
}

// In the composer's place once the session has ended: where it ran, and
// its conversation resumed in a new pi in its folder, beside one still
// running there (Launch.tsx). Without one, or for another agent, which
// cannot list and resume a saved conversation through PiRC, how to start
// it there again.
function Ended(p: { was: SessionView | undefined; sessions: SessionView[]; open?: (id: string) => void }) {
  const was = p.was;
  const { launchers } = useSyncExternalStore(live.subscribe, live.getState);
  const beside = was && p.open && agentOf(was) === "pi" ? besideEnded(was, p.sessions, connected(launchers)) : undefined;
  const [launching, setLaunching] = useState(false);
  const layer = useLayer(launching, () => setLaunching(false));
  return (
    <div className="flex-none border-t border-rule pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] keyboard:pb-3 px-3 bg-paper">
      <div className="mx-auto flex max-w-[40rem] flex-col gap-2.5" role="group" aria-label="Session ended">
        <div className="flex flex-col gap-0.5">
          <p className="text-[15px] font-semibold text-ink">This session has ended</p>
          {was && <p className="truncate text-[12.5px] text-ink3" title={was.cwd}>{[where(was), was.cwd].filter(Boolean).join(" · ")}</p>}
        </div>
        {beside
          ? (
            <>
              <button className="inline-flex h-10 items-center gap-1.5 self-start px-4 text-[14.5px] font-semibold rounded-xl bg-brand text-on-brand" onClick={() => {
                layer.show();
                setLaunching(true);
              }}>
                Resume in a new agent
              </button>
            </>
          )
          : was && <p className="text-[13.5px] text-ink2">To go on, start {agentName(was)} again on {hostOf(was)}{was.cwd ? `, in ${was.cwd}` : ""}, and use /resume.</p>}
      </div>
      {launching && beside && was && <LaunchSheet beside={beside} cwd={was.cwd} resume={was} close={layer.close} open={p.open!} />}
    </div>
  );
}

// How full the context is and what the session has cost, asked of pi when
// the chat opens, after each reply and when the model changes. Nothing
// while it is not known. Asked here, once, for wherever the header shows it.
function useSpend(s: SessionView | undefined, reply: string | undefined): UsageOf | undefined {
  const [usage, setUsage] = useState<UsageOf>();
  // What the session model says, kept current by its agent: no need to ask.
  const said = s?.sessionModel?.usage;
  const has = said !== undefined;
  const model = s?.model && `${s.model.provider}/${s.model.id}`;
  const idle = s && !s.working && !s.compacting;
  const id = s?.id;
  useEffect(() => {
    if (!id || has) return;
    let current = true;
    // Quietly: the header works without it.
    void live.command(id, "stats", {}).then((r) => {
      if (!current || !r.ok || r.result.kind !== "stats") return;
      const st = r.result;
      setUsage({ cost: st.cost, contextWindow: st.contextWindow, ...(st.contextTokens !== undefined ? { contextTokens: st.contextTokens } : {}) });
    }, () => {});
    return () => {
      current = false;
    };
  }, [id, model, idle, reply, has]);
  const u = s ? said ?? usage : undefined;
  // With neither a context figure nor a cost there is nothing to show.
  return u && spendText(u) ? u : undefined;
}

// How long pi may sit idle with a message queued before the page says it
// was not sent.
const LOST_MS = 5000;

const NO_CHILDREN: ChildView[] = [];

// No paging under way, and none failed.
const NO_PAGING: { loading: boolean; error?: string } = { loading: false };

export function Items(p: {
  chat: ChatView | undefined;
  loading?: boolean;
  working: boolean;
  compacting: boolean;
  asking: boolean;
  pending: Pending[];
  retry: (x: Pending) => void;
  edit: (x: Pending) => void;
  dismiss: (x: Pending) => void;
  // Room for the header over the chat.
  top: number;
  // Drawn before the items, and after them.
  head?: React.ReactNode;
  tail?: React.ReactNode;
  // Pages in what came before, for a log other than the open chat's.
  older?: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Follow the end while the reader is there, and after sending.
  const atEnd = useRef(true);
  const sent = useRef(p.pending.length);
  if (p.pending.length > sent.current) atEnd.current = true;
  sent.current = p.pending.length;
  // Scrolled up: a button goes back to the end, and says when there is
  // more there than when the reader left it: another item, more of a reply,
  // a tool's result. (Not by identity: a reload makes every item anew.)
  const [away, setAway] = useState(false);
  const [more, setMore] = useState(false);
  // A reload would lose the place.
  useHold(away);
  const last = signature(p.chat?.items.at(-1));
  const lastSeen = useRef(last);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    // Nothing to scroll (a short chat, or one emptied by a new session).
    if (el.scrollHeight - el.clientHeight < 80) {
      atEnd.current = true;
      if (away) setAway(false);
      if (more) setMore(false);
    }
    if (follow()) {
      el.scrollTop = el.scrollHeight;
      lastSeen.current = last;
    } else if (atEnd.current) {
      lastSeen.current = last;
    } else if (last !== lastSeen.current && !more) setMore(true);
  });
  // Content that grows without a render (fonts arriving, a table laid
  // out) keeps a reader at the end there.
  useEffect(() => {
    const el = box.current;
    const inner = el?.firstElementChild;
    if (!el || !inner) return;
    // Opening a thought or a tool call grows it too, but the reader wants
    // to read it from its top.
    let opened = false;
    const toggled = () => (opened = true);
    el.addEventListener("toggle", toggled, true);
    const grown = new ResizeObserver(() => {
      if (follow() && !opened) el.scrollTop = el.scrollHeight;
      opened = false;
    });
    grown.observe(inner);
    return () => {
      grown.disconnect();
      el.removeEventListener("toggle", toggled, true);
    };
  }, [p.chat === undefined]);
  // Near the end is at it, but any move up the reader makes leaves it at
  // once: the next token would otherwise pull a slow drag back down. Only
  // the reader moves the chat up; the page only ever scrolls it down, and
  // content that shrinks under it leaves it at the very end.
  const lastTop = useRef(0);
  // A wheel or finger moving up holds the end off for a moment, until its
  // scroll says whether the chat moved (a code block inside may have
  // taken it instead).
  const fingerY = useRef(0);
  const fingerFrom = useRef(0);
  // The screen's keyboard put away, from the box it is up for.
  const putAway = () => {
    const a = document.activeElement;
    if (a instanceof HTMLTextAreaElement || a instanceof HTMLInputElement) a.blur();
  };
  const reaching = useRef(0);
  const reach = () => (reaching.current = performance.now());
  const follow = () => atEnd.current && performance.now() - reaching.current > 250;
  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const up = el.scrollTop < lastTop.current - 1 && gap > 1;
    lastTop.current = el.scrollTop;
    atEnd.current = !up && gap < 80;
    setAway(!atEnd.current);
    if (atEnd.current) {
      setMore(false);
      lastSeen.current = last;
    }
  };
  const toEnd = () => {
    const el = box.current;
    if (!el) return;
    atEnd.current = true;
    el.scrollTop = el.scrollHeight;
  };
  // Earlier items are loaded as the reader nears the top (live.older).
  // Put above, they would push what the reader is on down: what was on
  // screen stays where it was. Measured as this render starts, before
  // React changes the page.
  const firstId = p.chat?.items[0]?.id;
  const firstWas = useRef(firstId);
  const anchor = useRef<{ el: Element; top: number } | undefined>(undefined);
  if (firstId !== firstWas.current) {
    firstWas.current = firstId;
    anchor.current = atEnd.current ? undefined : onScreen(box.current);
  }
  useLayoutEffect(() => {
    const a = anchor.current;
    anchor.current = undefined;
    const el = box.current;
    if (a?.el.isConnected && el) el.scrollTop += a.el.getBoundingClientRect().top - a.top;
  }, [firstId]);
  const chatOlder = useSyncExternalStore(live.subscribe, () => live.state.older);
  // Another log pages in by itself: the open chat's paging is not its.
  const older = p.older ? NO_PAGING : chatOlder;
  const top = useRef<HTMLDivElement>(null);
  const earlier = Boolean(p.chat?.earlier);
  // Made again after each load, so that a top still in reach loads more.
  useEffect(() => {
    const el = top.current;
    const root = box.current;
    if (!earlier || !el || !root || older.loading || older.error) return;
    const seen = new IntersectionObserver((es) => {
      if (es.some((e) => e.isIntersecting)) void (p.older ? p.older() : live.older());
    }, { root, rootMargin: "300% 0px 0px 0px" });
    seen.observe(el);
    return () => seen.disconnect();
  }, [earlier, older, firstId]);
  if (!p.chat) {
    if (!p.loading) return <div className="flex-1" />;
    return (
      <div className="min-h-0 flex-1 py-4 bg-card px-3.5" style={p.top ? { paddingTop: p.top + 16 } : undefined}>
        <div className="mx-auto flex max-w-[40rem] flex-col"><Loading /></div>
      </div>
    );
  }
  return (
    <Room.Provider value={box}>
    <div className="relative flex min-h-0 flex-1 flex-col bg-paper">
      <div
        ref={box}
        onScroll={onScroll}
        // Before the scroll itself: a token rendered in between would
        // otherwise take the chat back to the end.
        onWheel={(e) => e.deltaY < 0 && reach()}
        onTouchStart={(e) => (fingerY.current = fingerFrom.current = e.touches[0].clientY)}
        onTouchMove={(e) => {
          const y = e.touches[0].clientY;
          if (y > fingerY.current + 2) reach();
          fingerY.current = y;
          // The chat dragged puts the keyboard away, as in Messages: an
          // iPhone's has no key for it, and its return key makes a line.
          if (Math.abs(y - fingerFrom.current) > 8) putAway();
        }}
        // A tap in the chat puts the keyboard away too, which a phone's
        // browser does not do itself; a link or Copy still does its job.
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
          putAway();
        }}
        data-chat-scroll=""
        className="min-h-0 flex-1 overflow-y-auto py-4 px-3.5" style={p.top ? { paddingTop: p.top + 16 } : undefined}>
        <div className="mx-auto flex max-w-[40rem] flex-col gap-4">
          {earlier
            ? (
              <div ref={top} data-older="" className="flex flex-col items-center gap-1">
                {older.error
                  ? <>
                    <Note>Earlier messages could not be loaded</Note>
                    <p className="text-center text-[13px] text-block">{older.error}</p>
                    <button className="min-h-11 px-3 text-[15px] font-semibold text-accent" onClick={() => void (p.older ? p.older() : live.older())}>Try again</button>
                  </>
                  : <Note>Loading earlier messages</Note>}
              </div>
            )
            : p.chat.truncated && <Note>Earlier messages are not shown</Note>}
          {p.head}
          {p.chat.loading && p.chat.items.length === 0 && <Loading />}
          {runs(p.chat.items).map((run) =>
            // A run of tool calls is one line (Called).
            run.length > 1 || "tools" in run[0] || (run[0].item.kind === "tool" && !alone(run[0].item))
              ? <Called key={partKey(run[0])} tools={run.flatMap((x) => ("tools" in x ? x.tools : [x.item as ToolItem]))} />
              : <PartView key={partKey(run[0])} part={run[0]} />
          )}
          {p.working && quiet(p.chat.items) && <Dots label={p.compacting ? "Compacting" : undefined} />}
          {p.pending.map((x) => <Unsent key={x.key} pending={x} asking={p.asking} compacting={p.compacting} retry={() => p.retry(x)} edit={() => p.edit(x)} dismiss={() => p.dismiss(x)} />)}
          {p.tail}
        </div>
      </div>
      {away && (
        <button
          onClick={toEnd}
          aria-label={more ? "New messages: go to the end" : "Go to the end"}
          className="hit absolute right-4 bottom-3 inline-flex h-9 items-center gap-1.5 rounded-full bg-ink px-3.5 text-[13.5px] font-semibold text-paper shadow-[0_6px_20px_rgb(0_0_0/0.18)]"
        >
          <Icon name="down" />{more && "New messages"}
        </button>
      )}
    </div>
    </Room.Provider>
  );
}

function PartView(p: { part: Part }) {
  if ("tools" in p.part) return <At at={p.part.tools[0]?.at}><Folded tools={p.part.tools} /></At>;
  // A message of the user's says when it was sent below it.
  return p.part.item.kind === "user" ? <Item item={p.part.item} /> : <At at={p.part.item.at}><Item item={p.part.item} /></At>;
}

// Pointed at, a step says when it happened: in the margin beside it when
// there is room, and in full as its tooltip.
function At(p: { at: number | undefined; children: React.ReactNode }) {
  if (!p.at) return <>{p.children}</>;
  return (
    <div className="group/at relative" title={new Date(p.at).toLocaleString()}>
      <time dateTime={new Date(p.at).toISOString()} aria-hidden="true" className="pointer-events-none absolute top-0.5 right-full mr-4 hidden text-[11.5px] whitespace-nowrap text-ink3 tabular-nums opacity-0 transition-opacity group-hover/at:opacity-100 min-[1100px]:[@media(hover:hover)]:block">{clockOf(p.at)}</time>
      {p.children}
    </div>
  );
}

// A grey bar where the session's title will be, while the sessions come.
function Unknown() {
  return <span className="inline-block h-[0.8em] w-40 max-w-full rounded-[3px] bg-wash align-middle" aria-label="Loading" />;
}

// Grey lines where the conversation will be, while its history loads.
function Loading() {
  const line = "h-3 rounded-[3px] bg-wash";
  return (
    <div className="flex flex-col gap-3" aria-label="Loading the conversation" role="status">
      <div className="h-9 w-[55%] self-end rounded-[18px] bg-wash" />
      {[92, 97, 88, 60].map((w) => <div key={w} className={line} style={{ width: `${w}%` }} />)}
      <div className="h-20 bg-wash mx-0 rounded-xl" />
      {[94, 70].map((w) => <div key={w} className={line} style={{ width: `${w}%` }} />)}
      <Note>Loading the conversation</Note>
    </div>
  );
}

// The first of the chat's parts the reader sees, and where: what stays in
// place when earlier ones are put above it.
function onScreen(box: HTMLElement | null): { el: Element; top: number } | undefined {
  const inner = box?.firstElementChild;
  if (!box || !inner) return undefined;
  const edge = box.getBoundingClientRect().top;
  for (const el of inner.children) {
    if (el.hasAttribute("data-older")) continue;
    const r = el.getBoundingClientRect();
    if (r.bottom > edge) return { el, top: r.top };
  }
  return undefined;
}

// A line between messages, in small capitals.
function Note(p: { children: React.ReactNode }) {
  return <p className="text-center text-[13px] font-normal tracking-normal text-ink2 normal-case">{p.children}</p>;
}

// A finished item does not change: keep it from rendering again while
// another streams.
const Item = memo(function Item(p: { item: ChatItem }) {
  const it = p.item;
  switch (it.kind) {
    case "user":
      return <UserOrNotice item={it} />;
    case "assistant":
      return <Assistant item={it} />;
    case "tool":
    {
      const m = messageOf(it);
      return m ? <Messaged item={it} message={m} /> : isPlan(it) ? <Plan item={it} /> : <Tool item={it} />;
    }
    case "compaction":
      return <Summary label={`Context compacted · ${it.tokensBefore.toLocaleString()} tokens before`} text={it.summary} />;
    case "branchSummary":
      return <Summary label="Went back · what came after, summarised" text={it.summary} />;
    case "notification":
      return <Notification level={it.level} text={it.text} />;
    case "extension":
      return <FromExtension item={it} />;
  }
});

// A notification an extension showed in pi's terminal: an info quietly, a
// warning or an error in its colour, as pi shows them.
function Notification(p: { level: "info" | "warning" | "error"; text: string }) {
  const [mark, tone] = p.level === "error" ? ["✕", "text-block"] : p.level === "warning" ? ["⚠", "text-work"] : ["·", "text-ink3"];
  return (
    <p className={`flex gap-2 text-[13.5px] leading-snug ${p.level === "info" ? "text-ink3" : tone} `}>
      <span className={`w-3 flex-none text-center font-mono font-semibold ${tone}`} aria-hidden="true">{mark}</span>
      <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{p.text}</span>
    </p>
  );
}

// A summary pi wrote, folded under a line.
function Summary(p: { label: string; text: string }) {
  return (
    <details className="group">
      <summary className="flex cursor-pointer list-none justify-center gap-1.5 [&::-webkit-details-marker]:hidden text-[13px] font-normal tracking-normal text-ink2 normal-case">
        {p.label}
      </summary>
      <p className="mt-2 border-l border-rule pl-3.5 font-read text-[15px] leading-relaxed text-ink2 italic whitespace-pre-wrap [overflow-wrap:anywhere]">{p.text}</p>
    </details>
  );
}

// A user message no person sent (a task's notice, another agent, a
// schedule) is a quiet line, as a notification is; any other, the user's.
function UserOrNotice(p: { item: UserItem }) {
  return useNoPerson(p.item.entryId) ? <Notification level="info" text={p.item.text} /> : <User item={p.item} />;
}

// The user's message. Tapping it offers going back or a fork from there,
// once pi has saved it (its ID is pi's entry); a tap that ends selecting
// its text does not.
function User(p: { item: UserItem }) {
  const it = p.item;
  const from = useContext(OfferFrom);
  // Photos too big to come with it, fetched from the computer; their
  // chips are those photos, so not shown as files.
  const photos = usePhotos(it.entryId);
  // One not fetched yet shows as this page sent it.
  const images = photos.refs.length ? [...it.images, ...photos.refs.map((r, i) => ({ mimeType: r.mediaType, url: photos.urls[i] ?? sentUrl(it.requestId, it.images.length + i) }))] : it.images;
  const files = photos.refs.length ? it.attachments?.filter((f) => !f.mimeType.startsWith("image/")) : it.attachments;
  const chips = files?.length ? files : undefined;
  const offer = from && it.entryId
    ? () => {
      if (!window.getSelection()?.toString()) from(it);
    }
    : undefined;
  // Copy, as a reply has: shown under it while pointed at or focused, and
  // always on a touch screen.
  return (
    <div className="group flex flex-col items-end">
    <Bubble offer={offer}>
      {images.length > 0 && <div className={it.text || chips ? "pb-1.5" : ""}><Thumbs images={images} /></div>}
      {chips && <div className={it.text ? "pb-1.5" : ""}><FileChips files={chips} inBubble /></div>}
      <UserText text={it.text} />
    </Bubble>
    <div className="-mb-1.5 flex items-center gap-2.5 text-[12px] text-ink3 tabular-nums">
      {it.text && <CopyButton text={() => it.text} label="Copy your message" className="opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100" />}
      <Sent at={it.at} read />
    </div>
    </div>
  );
}

// The words of the user's message, as typed but for code (usertext.ts):
// inline code in monospace, and a code block in a box of its own that
// scrolls sideways, with its language and file when named, and Copy.
function UserText(p: { text: string }) {
  const parts = useMemo(() => userParts(p.text), [p.text]);
  const out: React.ReactNode[] = [];
  let run: UserPart[] = [];
  const flush = () => {
    if (!run.length) return;
    out.push(
      <span key={out.length} data-find="">
        {run.map((r, i) => r.kind === "code"
          ? <code key={i} className="rounded-[4px] bg-[color-mix(in_srgb,currentColor_10%,transparent)] px-1 py-px font-mono text-[0.86em]">{r.text}</code>
          : r.text)}
      </span>,
    );
    run = [];
  };
  for (const part of parts) {
    if (part.kind !== "block") {
      run.push(part);
      continue;
    }
    flush();
    out.push(<UserCode key={out.length} part={part} />);
  }
  flush();
  return out;
}

function UserCode(p: { part: Extract<UserPart, { kind: "block" }> }) {
  const f = fence(p.part.lang, p.part.meta);
  return (
    <div className="my-1.5 overflow-hidden rounded-lg bg-[color-mix(in_srgb,currentColor_8%,transparent)] whitespace-normal">
      <div className="flex items-center gap-2 pl-3 pr-1 pt-0.5">
        <span className="flex min-w-0 flex-1 items-baseline gap-2 text-[12px] opacity-75">
          {f.lang && <span className="flex-none font-semibold">{f.lang}</span>}
          {f.file && <span className="min-w-0 truncate font-mono [direction:rtl]" title={f.file}><bdi>{f.file}</bdi></span>}
        </span>
        <CopyButton text={() => p.part.text} label="Copy code" className="text-inherit! opacity-75 hover:opacity-100" />
      </div>
      <pre data-find="" className="overflow-x-auto px-3 pt-0.5 pb-2.5 font-mono text-[12.5px] leading-[1.55] whitespace-pre [overflow-wrap:normal]">{p.part.text}</pre>
    </div>
  );
}

// A message of the user's, said to a screen reader as the user's. With offer, a click on it, but on its own
// controls (an image, a file), offers going back or forking from it; it is
// not itself a button, which may hold no other, so the keyboard and screen
// readers have one of their own after its text, shown while it has the
// focus.
function Bubble(p: { faded?: boolean; refused?: boolean; offer?: () => void; children: React.ReactNode }) {
  // React passes events up from a portal inside the bubble (an image open
  // full screen) as if they happened in it: only the bubble's own count.
  const own = (e: React.SyntheticEvent) => e.currentTarget.contains(e.target as Node) && !(e.target as Element).closest("button, a");
  return (
    <div
      title={p.offer ? "Go back or fork from here" : undefined}
      onClick={p.offer && ((e) => {
        if (own(e)) p.offer!();
      })}
      className={`edge max-w-[82%] self-end ${p.offer ? "cursor-pointer" : ""} px-3.5 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-[20px_20px_6px_20px] py-[9px] text-[15px] leading-[1.42] ${p.refused ? "ring-1 ring-block ring-inset bg-block-wash" : "bg-mine text-ink"} ${p.faded ? "opacity-50" : ""}`}>
      <span className="sr-only select-none">You: </span>
      {p.children}
      {p.offer && (
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={p.offer}
          className="sr-only rounded-full text-[13px] font-semibold whitespace-nowrap ring-1 ring-current focus:not-sr-only focus:mt-1.5 focus:inline-block focus:px-2.5 focus:py-1 focus:outline-none"
        >
          Go back or fork from here
        </button>
      )}
    </div>
  );
}

// pi is working, and nothing in the chat shows it.
function Dots(p: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-1.5 text-sm text-ink2" role="status" aria-label={p.label ?? "Working"}>
      <span className="flex gap-1.5">
        {[0, 200, 400].map((d) => <span key={d} className="size-1.5 animate-pulse rounded-full bg-ink2" style={{ animationDelay: `${d}ms` }} />)}
      </span>
      {p.label}
    </div>
  );
}

// What a swipe brings in beside the chat: the session there, its title
// and its latest words; or, with none, the list it goes back to.
function Peek(p: { session: SessionView | undefined; dx: number; settling: boolean }) {
  const s = p.session;
  return (
    <div
      aria-hidden="true"
      className="absolute inset-0 flex flex-col bg-paper"
      style={{ transform: `translateX(calc(${p.dx < 0 ? "100%" : "-100%"} + ${p.dx}px))`, transition: p.settling ? "transform 180ms ease-out" : "none" }}
    >
      {s
        ? (
          <>
            <div className="flex items-center justify-center px-3 pt-1 pb-2.5">
              <div className="flex max-w-[70%] min-w-0 flex-col items-center rounded-[22px] bg-card px-4 pt-1 pb-1.5 leading-tight shadow-[0_2px_12px_rgb(20_20_40/0.08)]">
                <span className="max-w-full truncate text-[15px] font-semibold tracking-[-0.015em]">{title(s)}</span>
                {hostOf(s) && <span className="max-w-full truncate text-[11.5px] text-ink3">{hostOf(s)}</span>}
              </div>
            </div>
            {s.last && <p className="line-clamp-6 px-5 pt-3 font-read text-[16px] leading-relaxed text-ink2">{s.last.who === "user" ? "You: " : ""}{s.last.text}</p>}
          </>
        )
        : <p className="px-5 pt-4 text-[28px] font-bold tracking-[-0.02em]">Sessions</p>}
    </div>
  );
}

// A message sent from here that pi's chat does not show yet. One sent
// while pi asks a question waits for the answer: an extension may ask
// before the run starts.
function Unsent(p: { pending: Pending; asking: boolean; compacting: boolean; retry: () => void; edit: () => void; dismiss: () => void; stop?: () => void }) {
  const x = p.pending;
  // When it was sent from here: pi's own time comes with its copy.
  const [at] = useState(Date.now);
  const upFailed = x.upload === "failed";
  const uploading = x.upload === "sending" || x.upload === "paused";
  const rate = useUploadRate(x);
  const trouble = x.state === "failed" || x.state === "lost" || upFailed;
  // No answer came: it may have arrived, and its copy settles it. A retry
  // goes under the same request ID, so the agent runs it at most once.
  const unconfirmed = x.state === "unconfirmed" && !upFailed;
  const agent = useAgentName();
  const why = upFailed
    ? `Couldn't send: ${x.why || "the upload stopped"}`
    : uploading
    ? uploadLine({ sent: x.sent ?? 0, total: x.total ?? 0, upload: x.upload as "sending" | "paused" }, rate, true)
    : x.state === "sending"
    ? (p.asking ? `${agent} asks something first` : "")
    : x.state === "sent"
    ? ""
    : x.state === "queued"
    ? p.compacting ? `sends when ${agent} finishes compacting`
    : (x.delivery === "steer" ? `${agent} sends it after the current step` : "sends when this turn ends")
    : x.state === "unconfirmed"
    ? "Not confirmed yet: it may have arrived"
    : x.state === "failed"
    ? `Not sent: ${x.error || "no answer"}`
    : `Not sent: ${agent} stopped first, and put it back in its own input box`;
  const link = "hit relative min-h-9 px-2.5 text-sm font-semibold underline decoration-ink3 underline-offset-[3px]";
  return (
    <div className="flex max-w-[84%] flex-col items-end gap-1.5 self-end">
      <Bubble faded={!trouble && !x.upload} refused={trouble}>
        {x.images && <div className={x.text || x.files ? "pb-1.5" : ""}><Thumbs images={x.images} /></div>}
        {x.files && <div className={x.text ? "pb-1.5" : ""}>{x.upload && x.upload !== "sent" ? <Uploads files={x.files} uploads={x.uploads ?? []} state={x.upload} stop={p.stop ?? p.dismiss} /> : <FileChips files={x.files} inBubble />}</div>}
        {x.text}
      </Bubble>
      {trouble || unconfirmed
        ? (
          <>
            <p className={`text-right text-[13.5px] leading-snug ${trouble ? "text-block" : "text-ink2"}`}>{why}</p>
            <div className="flex">
              <button className={link} onClick={p.retry}>Retry</button>
              <button className={link} onClick={p.edit}>Edit</button>
              <button className={`${link} font-normal text-ink2`} onClick={p.dismiss}>Dismiss</button>
            </div>
          </>
        )
        : (
          <>
            {!uploading && <span className="-mt-0.5 text-[12px] text-ink3 tabular-nums"><Sent at={at} sending={x.state === "sending"} /></span>}
            {uploading ? <span className="text-right text-[12px] leading-snug text-ink3 tabular-nums" aria-live="off">{why}</span> : why && <span className="text-right text-[12.5px] leading-snug text-ink2">{why.startsWith(`${agent} `) ? why : `${why.charAt(0).toUpperCase()}${why.slice(1)}`}</span>}
          </>
        )}
    </div>
  );
}

// Bytes a second of the upload under way, from its samples.
function useUploadRate(x: Pending): number | undefined {
  const r = useRef<Rate>(undefined);
  r.current ??= new Rate();
  return r.current.sample(x.sent ?? 0, Date.now(), x.upload === "sending");
}

// A reply, said to a screen reader as pi's; one that ends a turn can be
// copied, as the Markdown it was written in.
function Assistant(p: { item: AssistantItem }) {
  const thinking = useThinkingOpen();
  const it = p.item;
  const agent = useAgentName();
  const markdown = useMarkdown();
  const text = it.blocks.filter((b) => b.kind === "text" && b.text).map((b) => b.text).join("\n\n");
  const done = !it.streaming && (it.stop === "stop" || it.stop === "length") && text.trim() !== "";
  return (
    <div className="flex flex-col gap-3">
      {it.blocks.some((b) => b.text) && <span className="sr-only select-none">{agent}: </span>}
      {it.blocks.map((b, i) => {
        if (!b.text) return null;
        if (b.kind === "thinking") {
          return (
            <details key={`${i} ${thinking}`} open={thinking} className="group">
              <summary className="hit relative inline-flex cursor-pointer list-none items-center gap-1.5 font-read [&::-webkit-details-marker]:hidden min-h-[30px] rounded-full bg-wash px-3 text-ink3 not-italic text-sm font-medium">
                <Icon name="think" className="size-3.5" />Thinking<Icon name="chevron" className="size-3 transition-transform group-open:rotate-90" />
              </summary>
              <p className="font-read leading-relaxed text-ink2 italic whitespace-pre-wrap [overflow-wrap:anywhere] mt-2.5 border-l-2 border-wash2 pl-3 text-sm">{b.text}</p>
            </details>
          );
        }
        // While it streams, a thin cursor follows the last word.
        const writing = it.streaming && i === it.blocks.length - 1;
        return (
          <div key={i} data-find="" className={`prose-chat ${writing ? "writing" : ""}`}>
            {writing ? blocksOf(b.text).map((t, j) => <Block key={j} text={t} options={markdown} />) : <Markdown {...markdown}>{b.text}</Markdown>}
          </div>
        );
      })}
      {it.streaming && <span className={`cursor ${it.blocks.at(-1)?.kind === "text" ? "after-text" : ""}`} />}
      {it.stop === "error" && <p className="text-sm text-block">⚠ The model failed: {it.error || "no reason given"}</p>}
      {it.stop === "aborted" && <Note>Stopped</Note>}
      {done && (
        <div className="-mt-2 -ml-1.5 flex items-center gap-2.5 self-start text-[12px] text-ink3 tabular-nums">
          {done && <CopyButton text={() => text} label="Copy reply" />}
          <Said at={it.at} />
        </div>
      )}
    </div>
  );
}

// When a reply was written, as a message of yours says when it was sent.
function Said(p: { at: number }) {
  const now = useNow(60_000);
  return <time className="pl-1.5" dateTime={new Date(p.at).toISOString()} title={new Date(p.at).toLocaleString()}>{clockOf(p.at, now)}</time>;
}

// When a message of yours was sent, and how far it got: a clock while
// on its way, one tick once pi has it, two once it is in the conversation
// pi works from.
function Sent(p: { at: number; read?: boolean; sending?: boolean }) {
  const now = useNow(60_000);
  const mark = p.sending ? "◷" : p.read ? "✓✓" : "✓";
  const agent = useAgentName();
  const said = p.sending ? "sending" : p.read ? `read by ${agent}` : `${agent} has it`;
  return (
    <span className="inline-flex items-center gap-1.5" title={new Date(p.at).toLocaleString()}>
      <time dateTime={new Date(p.at).toISOString()}>{clockOf(p.at, now)}</time>
      <span className={p.read ? "tracking-[-0.3em]" : ""} aria-label={said} role="img">{mark}</span>
    </span>
  );
}

// On a phone: what pi is doing, under the session's name: asking,
// working and for how long, or when it last finished.
function HeaderState(p: { session: SessionView; since: number | undefined }) {
  const s = p.session;
  const now = useNow(s.working || s.compacting ? 1000 : 60_000);
  if (asks(s)) return <span className="font-semibold text-attn"><span aria-hidden="true">● </span>Asking you</span>;
  if (s.working || s.compacting) {
    const t = p.since === undefined ? -1 : Math.floor((now - p.since) / 1000);
    const took = t < 0 || t > 24 * 3600 ? "" : t >= 3600 ? ` · ${Math.floor(t / 3600)}h ${Math.floor(t / 60) % 60}m` : t >= 60 ? ` · ${Math.floor(t / 60)}m` : ` · ${t}s`;
    return <span className="text-ink2 tabular-nums"><span aria-hidden="true">◐ </span>{s.compacting ? "Compacting" : "Working"}{took}</span>;
  }
  const at = s.last?.at;
  return <span className="tabular-nums">{at ? `Done · ${clockOf(at, now)}` : hostOf(s) ?? "Idle"}</span>;
}


// Whether the page is shown: not a tab behind others, a minimised window
// or an installed app in the background.
function useLooking(): boolean {
  const [looking, setLooking] = useState(() => document.visibilityState === "visible");
  useEffect(() => {
    const check = () => setLooking(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", check);
    return () => document.removeEventListener("visibilitychange", check);
  }, []);
  return looking;
}
