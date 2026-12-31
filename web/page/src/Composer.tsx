// Where a message is written and sent, with Stop and how long the turn
// has taken.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ExtensionUiView, SessionView } from "../../core/view.ts";
import { commandMenu, type CommandView, slashQuery } from "../../core/commands.ts";
import { useAgentName } from "./agents.tsx";
import { Running } from "./Running.tsx";
import { boxSettings, SettingChips, SettingsSheetChip } from "./AgentSettings.tsx";
import { useNow } from "./time.ts";
import { type Run } from "./chat.ts";
import { Ask } from "./Ask.tsx";
import { ExtensionStatuses, ExtensionWidgets } from "./Extensions.tsx";
import { Icon } from "./icons.tsx";
import { aheadFile, type Attachment, type PickedFile, readFile, shrink } from "./attach.ts";
import { sendsAhead } from "./sends.ts";
import { Thumbs } from "./Images.tsx";
import { FileChips, size } from "./Files.tsx";
import { useKeyboard, useKeys } from "./keys.ts";
import { screenKeyboard } from "./viewport.ts";
import { live } from "./live.ts";
import { SHORT, useMedia } from "./media.ts";
import { FILES_BYTES_MAX, FILES_MAX, FILES_REQUEST, IMAGES_MAX, UPLOADS_BYTES_MAX } from "../../core/api.ts";
import { THINKING_NAMES } from "@pirc/protocol";
import type { ModelChoice } from "../../core/results.ts";
import { afterLayers, useLayer } from "./layer.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";
import { noFill } from "./fill.ts";

// An Apple keyboard, whose Alt key is Option (⌥).
const mac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

// What pi is doing and for how long the turn has run, by the host's clock:
// "Working · 27m 22s", on a phone's width "Working · 27m", the word kept
// beside Stop turn, the seconds let go.
function Status(p: { since: number | undefined; compacting: boolean }) {
  const now = useNow(1000);
  const s = p.since === undefined ? -1 : Math.floor((now - p.since) / 1000);
  const known = s >= 0 && s <= 24 * 3600;
  const elapsed = !known ? undefined : s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
  const short = !known ? undefined : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m` : s >= 60 ? `${Math.floor(s / 60)}m` : `${s}s`;
  return (
    <span className="whitespace-nowrap tabular-nums">
      {p.compacting ? "Compacting" : "Working"}
      {elapsed && (
        <>
          {" · "}
          <span className="hidden @[24rem]:inline">{elapsed}</span>
          <span className="@[24rem]:hidden">{short}</span>
        </>
      )}
    </span>
  );
}

// Whether the session's model is known not to take images, asked of pi
// once images are attached, and again when the model changes.
function useBlind(s: SessionView, attached: boolean): boolean {
  const [blind, setBlind] = useState(false);
  const model = s.model && `${s.model.provider}/${s.model.id}`;
  useEffect(() => {
    setBlind(false);
    if (!attached || !model) return;
    let current = true;
    // Quietly: sending works without it.
    void live.command(s.id, "models", {}).then((r) => {
      if (!current || !r.ok || r.result.kind !== "models") return;
      const m = r.result.current;
      if (m && `${m.model.provider}/${m.model.id}` === model) setBlind(!m.images);
    }, () => {});
    return () => {
      current = false;
    };
  }, [s.id, model, attached]);
  return blind;
}

// The composer. Idle, the message and Send. While pi works: Stop on its
// own line, by how long the turn has run and away from the send button;
// Send then steers, pi reading the message after the step it is on (as
// Enter in pi), and held, or right-clicked, offers to queue it instead,
// for when the whole task is done (as Alt+Enter in pi). Neither interrupts
// pi: only Stop does. Images come with the button beside
// the box, or pasted or dropped anywhere on the page; so do other files,
// for a session that takes them, up to FILES_BYTES_MAX together, or, sent
// ahead to a session-model computer (sends.ts), UPLOADS_BYTES_MAX. Enter sends
// as the button would, Shift+Enter making a new line, and Alt+Enter
// queues; Cmd/Ctrl+Enter sends always. While the screen's own keyboard is
// up (viewport.ts), its Enter is its return key, a new line, as in the
// apps (chat_screen.dart); a hardware keyboard on an iPad or a phone sends.
// With the keys on, Esc leaves the box, and a second stops the turn (Chat.tsx).
export function Composer(p: {
  session: SessionView;
  run: Run;
  text: string;
  setText: (t: string) => void;
  images: Attachment[];
  setImages: (f: (was: Attachment[]) => Attachment[]) => void;
  files: PickedFile[];
  setFiles: (f: (was: PickedFile[]) => PickedFile[]) => void;
  ready: boolean;
  since: number | undefined;
  // Other extensions' widgets and status texts, shown over the box.
  ui?: ExtensionUiView;
  // Beside the list: the box is a computer's.
  wide?: boolean;
  send: (delivery?: "steer" | "followUp") => void;
  // A command chosen from the "/" menu.
  choose?: (c: CommandView) => void;
}) {
  const agent = useAgentName();
  const { text, setText } = p;
  const area = useRef<HTMLTextAreaElement>(null);
  const keyboard = useKeyboard();
  const keys = useKeys();
  const short = useMedia(SHORT);
  const busy = p.session.working || p.session.compacting;
  const [problem, setProblem] = useState<string>();
  // The "/" menu: while a slash starts the box and no space follows,
  // the session's commands matching what follows it. Esc closes it until
  // the name typed changes.
  const query = slashQuery(text);
  const [shut, setShut] = useState<string>();
  const [at, setAt] = useState(0);
  // Asked for each time the menu opens, as an agent's list grows while it
  // runs (skills, MCP prompts).
  const [commands, setCommands] = useState<CommandView[]>();
  const opened = query !== undefined;
  useEffect(() => {
    if (!opened || !p.choose) return;
    let live = true;
    void p.run("commands", {}).then((r) => {
      if (live && r?.ok && r.result.kind === "commands") setCommands(r.result.commands);
    }, () => {});
    return () => {
      live = false;
    };
    // Once per opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, p.session.id]);
  const found = query === undefined || query === shut || !p.choose ? [] : commandMenu(commands ?? [], query);
  useEffect(() => setAt(0), [query]);
  const choose = (c: CommandView) => {
    setShut(undefined);
    p.choose?.(c);
  };
  // What was refused is not said again once the message goes.
  const sendAs = (delivery?: "steer" | "followUp") => {
    if (empty) return;
    setProblem(undefined);
    p.send(delivery);
  };
  const send = () => sendAs(busy ? "steer" : undefined);
  // The box grows with what is written, up to two fifths of what the
  // screen shows above the keyboard and never less than eight lines; then
  // it scrolls. On a phone on its side, four lines, leaving the chat some
  // room. Fitted again when the keyboard or the window changes size.
  const [room, setRoom] = useState(() => window.visualViewport?.height ?? window.innerHeight);
  useEffect(() => {
    const v = window.visualViewport;
    const sized = () => setRoom(v?.height ?? window.innerHeight);
    (v ?? window).addEventListener("resize", sized);
    return () => (v ?? window).removeEventListener("resize", sized);
  }, []);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, short ? 100 : Math.max(200, Math.round(room * 0.4)))}px`;
    // Also when it comes back, after a question.
  }, [text, Boolean(p.session.questions?.length), short, room]);
  const empty = (!text.trim() && p.images.length === 0 && p.files.length === 0) || !p.ready;
  const picker = useRef<HTMLInputElement>(null);
  // Whether the session's extension takes files (session.proto, Prompt).
  const takesFiles = p.session.requests?.includes(FILES_REQUEST) ?? false;
  // Sent ahead, a part at a time, rather than read whole into the message:
  // larger, and unshrunk (sends.ts).
  const ahead = sendsAhead(p.session);
  const bytesMax = ahead ? UPLOADS_BYTES_MAX : FILES_BYTES_MAX;
  // The files being read, counted with those attached against the limits.
  const reading = useRef({ count: 0, bytes: 0 });
  const attached = useRef(p.files);
  attached.current = p.files;
  // A file within the limits, read and attached; otherwise why not.
  const addFile = async (f: File) => {
    const count = attached.current.length + reading.current.count;
    const bytes = attached.current.reduce((n, x) => n + x.size, 0) + reading.current.bytes;
    if (count >= FILES_MAX) return setProblem(`At most ${FILES_MAX} files in a message.`);
    if (bytes + f.size > bytesMax) {
      return setProblem(`${f.name} is ${size(f.size)}${bytes ? `, and ${size(bytes)} are attached` : ""}. A message's files go up to ${size(bytesMax)}.`);
    }
    if (ahead) {
      const picked = aheadFile(f);
      attached.current = [...attached.current, picked];
      p.setFiles((all) => [...all, picked]);
      return;
    }
    reading.current = { count: reading.current.count + 1, bytes: reading.current.bytes + f.size };
    try {
      const picked = await readFile(f);
      attached.current = [...attached.current, picked];
      p.setFiles((all) => [...all, picked]);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      reading.current = { count: reading.current.count - 1, bytes: reading.current.bytes - f.size };
    }
  };
  const add = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    const others = files.filter((f) => !f.type.startsWith("image/"));
    if (files.length === 0) return;
    setProblem(undefined);
    if (others.length > 0 && !takesFiles) {
      setProblem(`This session's extension (${p.session.extensionVersion}) takes images only; update it to send other files.`);
    }
    const room = IMAGES_MAX - p.images.length;
    if (images.length > room) setProblem(`At most ${IMAGES_MAX} images in a message.`);
    for (const f of images.slice(0, Math.max(0, room))) {
      try {
        const a = await shrink(f);
        p.setImages((was) => (was.length < IMAGES_MAX ? [...was, a] : was));
      } catch (e) {
        // One the browser cannot draw still goes as it is, as a file.
        if (takesFiles) await addFile(f);
        else setProblem((e as Error).message);
      }
    }
    if (takesFiles) for (const f of others) await addFile(f);
  };
  const adding = useRef(add);
  adding.current = add;
  // Dropped anywhere on the page, rather than opened by the browser in
  // place of it.
  useEffect(() => {
    const files = (e: DragEvent) => Boolean(e.dataTransfer?.types.includes("Files"));
    const over = (e: DragEvent) => {
      if (files(e)) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      void adding.current([...e.dataTransfer!.files]);
    };
    window.addEventListener("dragover", over);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("drop", drop);
    };
  }, []);
  const blind = useBlind(p.session, p.images.length > 0);
  const frame = "flex-none bg-paper px-3 pb-[max(0.625rem,env(safe-area-inset-bottom))] keyboard:pb-2.5";
  const shell = `${frame} pt-2.5`;
  // The box, with Stop inside it while pi works and nothing is written.
  // On a computer, a plain bordered one, what it takes under the text:
  // Attach, the model and the thinking level, then Send, or Stop while pi
  // works.
  const desk = Boolean(p.wide);
  // On a phone, a pill of two rows: the text, then Attach, the model and
  // thinking level in one button, and Send or Stop.
  const pocket = !p.wide;
  // While pi asks, the question is in the composer's place, "Dismiss and
  // stop" in Stop's; what was being written waits for it to go.
  const asked = p.session.questions?.[0];
  if (asked) {
    return (
      <div className={frame}>
        <div className="@container mx-auto max-w-[40rem]">
          <Ask key={asked.id} q={asked} more={p.session.questions!.length - 1} session={p.session} run={p.run} />
        </div>
      </div>
    );
  }
  return (
    <div className={shell}>
      <div className="@container mx-auto flex max-w-[40rem] flex-col gap-2.5">
        <ExtensionWidgets ui={p.ui} />
        <Running session={p.session} />
        {busy && pocket && text.trim() && <p className="px-1 text-[12.5px] text-ink3">Hold Send to queue it for when the whole task is done</p>}
        {busy && desk && (
          <div className="flex items-center gap-2.5 text-[13.5px] text-ink2">
            <span className="w-4 text-center font-mono font-semibold text-work" aria-hidden="true">◐</span>
            <Status since={p.since} compacting={Boolean(p.session.compacting)} />
            {/* How to queue instead, once there is something to send, in
                the way the reader has: a hold on a touch screen, a
                right-click and Option or Alt with Enter on a computer. */}
            {text.trim() && <span className="min-w-0 truncate text-[12.5px] text-ink3">{keyboard ? `Right-click Send or ${mac ? "⌥↩" : "Alt+Enter"} to queue` : "Hold Send to queue"}</span>}
          </div>
        )}
        {/* Over the chat, from the box up, rather than pushing it away. */}
        {found.length > 0 && <div className="relative"><SlashMenu commands={found} at={Math.min(at, found.length - 1)} choose={choose} /></div>}
        {p.images.length > 0 && (
          <div className="pt-2">
            <Thumbs images={p.images} onRemove={(i) => p.setImages((was) => was.filter((_, j) => j !== i))} />
          </div>
        )}
        {p.files.length > 0 && (
          <div className={p.images.length > 0 ? "" : "pt-2"}>
            <FileChips files={p.files} onRemove={(i) => p.setFiles((was) => was.filter((_, j) => j !== i))} />
          </div>
        )}
        {(problem || blind) && <p className="text-[13.5px] text-block" role="alert">{problem ?? `The current model does not take images; ${agent} will leave them out or the model will refuse them.`}</p>}
        <div className={desk ? "flex flex-wrap items-center gap-1 rounded-xl border border-rule bg-card p-1.5 shadow-[0_2px_10px_rgb(20_20_40/0.06)] focus-within:border-ink3/50" : "flex flex-wrap items-center gap-1 rounded-[24px] bg-card px-2 pt-1.5 pb-2 shadow-[0_2px_12px_rgb(20_20_40/0.12)]"}>
          <input ref={picker} type="file" accept={takesFiles ? undefined : "image/*"} multiple hidden onChange={(e) => {
            void add([...(e.target.files ?? [])]);
            e.target.value = "";
          }} />
          {takesFiles
            ? (
              <button className={desk ? `${CHIP} order-2` : `${ROUND} order-2`} aria-label="Attach an image or file" title="Attach an image or file" onClick={() => picker.current?.click()}>
                {pocket ? <span className="text-[24px] leading-none font-light" aria-hidden="true">+</span> : <><Icon name="clip" className="size-4" />Attach</>}
              </button>
            )
            : (
              <button className={`${desk ? CHIP : ROUND} order-2 disabled:opacity-40`} aria-label="Add an image" disabled={p.images.length >= IMAGES_MAX} onClick={() => picker.current?.click()}>
                <Icon name="image" className="size-[18px]" />{desk && "Image"}
              </button>
            )}
          {pocket && (
            <>
              <span className={SHEET_SLOT}>{boxSettings(p.session).length ? <SettingsSheetChip session={p.session} /> : <ModelSheetChip session={p.session} run={p.run} />}</span>
            </>
          )}
          {desk && (
            <>
              {boxSettings(p.session).length
                ? <SettingChips session={p.session} className={CHIP} />
                : (
                  <>
                    <ModelChip session={p.session} run={p.run} />
                    {p.session.thinking && <ThinkingChip session={p.session} run={p.run} />}
                  </>
                )}
              {/* The keys' hint takes only the room left on the line, from
                  nothing, so that it never pushes Send onto a line of its own. */}
              <span className="order-4 mr-1.5 min-w-0 flex-1 truncate text-right text-[11.5px] text-ink3">{keys && !busy && "↵ send · ⇧↵ new line"}</span>
            </>
          )}
          <div className="contents">
          <textarea {...noFill}
            ref={area}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const files = [...e.clipboardData.files].filter((f) => takesFiles || f.type.startsWith("image/"));
              if (files.length === 0) return;
              // A file alone is attached; text with it still pastes.
              if (!e.clipboardData.getData("text/plain")) e.preventDefault();
              void add(files);
            }}
            onKeyDown={(e) => {
              // Not while an input method is composing: its Enter picks the word.
              if (e.nativeEvent.isComposing) return;
              if (found.length) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  setAt((i) => (i + (e.key === "ArrowDown" ? 1 : found.length - 1)) % found.length);
                  return;
                }
                // Tab completes the name and runs nothing, as in a shell;
                // Enter runs the command.
                if (e.key === "Tab") {
                  e.preventDefault();
                  setShut(undefined);
                  setText(`/${found[Math.min(at, found.length - 1)].name} `);
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  choose(found[Math.min(at, found.length - 1)]);
                  return;
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  setShut(query);
                  return;
                }
              }
              if (e.key === "Escape" && keys) {
                e.preventDefault();
                e.currentTarget.blur();
                return;
              }
              if (e.key !== "Enter" || e.shiftKey) return;
              if (e.altKey) {
                // Queued, as in pi; never a new line, which Option+Enter
                // would otherwise make.
                e.preventDefault();
                sendAs(busy ? "followUp" : undefined);
                return;
              }
              if (e.metaKey || e.ctrlKey || keyboard || !screenKeyboard()) {
                e.preventDefault();
                send();
              }
            }}
            enterKeyHint={keyboard ? "send" : "enter"}
            placeholder={desk ? (busy ? `Message ${agent}: it reads it after the step it is on` : `Message ${agent}`) : busy ? `Message ${agent} now` : "Message"}
            aria-label="Message"
            role={found.length ? "combobox" : undefined}
            aria-expanded={found.length ? true : undefined}
            aria-controls={found.length ? "slash-menu" : undefined}
            aria-activedescendant={found.length ? `slash-${Math.min(at, found.length - 1)}` : undefined}
            className={pocket ? "order-first min-h-10 min-w-0 basis-full resize-none bg-transparent px-2.5 pt-1.5 pb-1 text-base leading-[1.4] outline-none placeholder:text-ink3" : "order-first min-h-10 min-w-0 basis-full resize-none bg-transparent px-2 pt-1 pb-0.5 text-[15px] leading-[1.4] outline-none placeholder:text-ink3"}
          />
          <div className="order-5 flex items-center">
          {desk && busy && empty
            ? (
              <button className="flex h-8 items-center gap-1.5 rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-paper" aria-label="Stop turn" aria-keyshortcuts="Escape" title="Stop turn (Esc)" onClick={() => p.run("abort", {})}>
                <span className="size-[9px] rounded-[2px] bg-paper" aria-hidden="true" />Stop
              </button>
            )
            : busy && empty
            ? (
              <button className="hit relative grid size-9 flex-none place-items-center rounded-full bg-ink" aria-label="Stop turn" title="Stop turn" onClick={() => p.run("abort", {})}>
                <span className="size-[11px] rounded-[2px] bg-paper" aria-hidden="true" />
              </button>
            )
            : <Send busy={busy} empty={empty} send={sendAs} />}
          </div>
          </div>
        </div>
        <ExtensionWidgets ui={p.ui} below />
        <ExtensionStatuses ui={p.ui} />
      </div>
    </div>
  );
}

// Send, idle or working, the same: working, it steers; held on a touch
// screen, right-clicked, or with the menu key, it offers to queue instead,
// as a messaging app offers other ways to send: a round arrow.
function Send(p: { busy: boolean; empty: boolean; send: (delivery?: "steer" | "followUp") => void }) {
  const [menu, setMenu] = useState(false);
  const agent = useAgentName();
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const hold = useRef<ReturnType<typeof setTimeout>>(undefined);
  // The click that ends a hold opens the menu, and does not send.
  const held = useRef(false);
  const offers = p.busy && !p.empty;
  useEffect(() => {
    if (!offers) setMenu(false);
  }, [offers]);
  useEffect(() => {
    if (!menu) return;
    box.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setMenu(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMenu(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [menu]);
  const open = () => setMenu(true);
  const stopHold = () => clearTimeout(hold.current);
  return (
    <div ref={box} className="relative flex-none">
      {menu && (
        <div className="edge absolute right-0 bottom-full z-20 mb-2 w-64 overflow-hidden bg-card text-left shadow-[0_8px_30px_rgb(0_0_0/0.18)] ring-1 ring-rule rounded-[14px]" role="menu" aria-label="Send">
          {([["steer", "Send now", `${agent} reads it after the step it is on`], ["followUp", "Queue", `${agent} reads it when the whole task is done`]] as const).map(([d, label, sub]) => (
            <button
              key={d}
              role="menuitem"
              className="block w-full border-b border-rule px-4 py-2.5 text-left last:border-0 hover:bg-wash focus-visible:bg-wash focus-visible:outline-none"
              onClick={() => {
                setMenu(false);
                p.send(d);
              }}
            >
              <span className="block text-[15px] font-semibold text-ink">{label}</span>
              <span className="block text-[12.5px] text-ink2">{sub}</span>
            </button>
          ))}
        </div>
      )}
      <button
        ref={button}
        className="hit relative flex-none touch-manipulation rounded-full font-semibold select-none [-webkit-touch-callout:none] px-0 h-9 w-9 text-lg bg-brand text-on-brand disabled:bg-transparent disabled:text-ink3"
        disabled={p.empty}
        aria-label="Send"
        aria-haspopup={offers ? "menu" : undefined}
        aria-expanded={offers ? menu : undefined}
        title={offers ? `${agent} reads it after the step it is on; hold, or right-click, to queue it for when the whole task is done` : undefined}
        onClick={() => {
          if (held.current) held.current = false;
          else p.send(p.busy ? "steer" : undefined);
        }}
        onContextMenu={(e) => {
          if (!offers) return;
          e.preventDefault();
          stopHold();
          open();
        }}
        onPointerDown={(e) => {
          held.current = false;
          if (offers && e.pointerType !== "mouse") {
            hold.current = setTimeout(() => {
              held.current = true;
              open();
            }, 450);
          }
        }}
        onPointerUp={stopHold}
        onPointerLeave={stopHold}
        onPointerCancel={stopHold}
      >
        <span aria-hidden="true">↑</span>
      </button>
    </div>
  );
}

// The controls under the text on a computer: small, quiet buttons.
const CHIP = "flex h-8 flex-none items-center gap-1.5 rounded-lg px-2 text-[12.5px] text-ink2 hover:bg-wash hover:text-ink";

function Chevron() {
  return <svg viewBox="0 0 10 10" className="size-2.5 fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>;
}

// The model, which opens pi's list of them to change it (as the session's
// actions do).
function ModelChip(p: { session: SessionView; run: Run }) {
  const [models, setModels] = useState<ModelChoice[]>();
  const [open, setOpen] = useState(false);
  const layer = useLayer(open, () => setOpen(false));
  const m = p.session.model;
  return (
    <>
      <button
        className={`${CHIP} order-3 max-w-[18rem]`}
        aria-haspopup="dialog"
        aria-label={`Model: ${m ? `${m.name || m.id}${m.provider ? `, ${m.provider}` : ""}` : "unknown"}. Change it`}
        onClick={() => {
          layer.show();
          setOpen(true);
          void p.run("models", {}).then((r) => {
            if (r?.ok && r.result.kind === "models") setModels(r.result.models);
          });
        }}
      >
        <span className="max-w-[12rem] flex-none truncate">{m ? m.name || m.id : "Model"}</span>
        {m?.provider && <span className="min-w-0 truncate text-ink3">· {m.provider}</span>}
        <Chevron />
      </button>
      {open && (
        <ModelPicker
          models={models}
          current={m}
          close={layer.close}
          pick={(x) => {
            layer.close();
            if (!m || x.provider !== m.provider || x.id !== m.id) void p.run("model", { provider: x.provider, id: x.id });
          }}
        />
      )}
    </>
  );
}

// The thinking level, a menu of pi's levels.
function ThinkingChip(p: { session: SessionView; run: Run }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const now = p.session.thinking;
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLButtonElement>("[aria-checked=true]")?.focus();
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      box.current?.querySelector<HTMLButtonElement>("[aria-haspopup]")?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
  return (
    <div ref={box} className="relative order-3">
      {open && (
        <div className="absolute bottom-full left-0 z-20 mb-1.5 w-44 rounded-xl bg-card p-1 shadow-[0_8px_30px_rgb(20_20_40/0.18)] ring-[0.5px] ring-rule" role="menu" aria-label="Thinking level">
          {THINKING_NAMES.map((l) => (
            <button
              key={l}
              role="menuitemradio"
              aria-checked={now === l}
              className="flex min-h-8 w-full items-center rounded-lg px-2.5 text-left text-[13px] text-ink hover:bg-wash focus-visible:bg-wash focus-visible:outline-none"
              onClick={() => {
                setOpen(false);
                if (l !== now) void p.run("thinking", { level: l });
              }}
            >
              {l}{now === l && <span className="ml-auto text-ink2" aria-hidden="true">✓</span>}
            </button>
          ))}
        </div>
      )}
      <button className={CHIP} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        Thinking: {now}<Chevron />
      </button>
    </div>
  );
}

// On a phone: a round, quiet button in the box (Attach).
const ROUND = "hit relative grid size-9 flex-none place-items-center rounded-full text-ink2 hover:text-ink";

// The last models used here with each agent, newest first, for the
// phone's sheet.
type Recent = { provider: string; id: string; name?: string };
const recentKey = (agent: string) => `pirc.recentModels.${agent}`;
function recentModels(agent: string): Recent[] {
  try {
    return (JSON.parse(localStorage.getItem(recentKey(agent)) ?? "[]") as Recent[]).filter((m) => m && m.provider && m.id);
  } catch {
    return [];
  }
}
function remember(agent: string, m: Recent): Recent[] {
  const list = [m, ...recentModels(agent).filter((x) => x.provider !== m.provider || x.id !== m.id)].slice(0, 3);
  try {
    localStorage.setItem(recentKey(agent), JSON.stringify(list));
  } catch {
    // Kept for this visit only.
  }
  return list;
}

/** A button's two lines: what it is, and under it, smaller, the rest. */
/**
 * The model, then the rest, smaller: on one line where it fits, else the
 * rest on a second. The dot between them is drawn in the gap, so it takes
 * no room, and shows only while they share the line.
 */
export function TwoLines(p: { top: string; under: string }) {
  const box = useRef<HTMLSpanElement>(null);
  const [apart, setApart] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !p.under) return;
    const check = () => {
      const [a, b] = [el.children[0] as HTMLElement, el.children[1] as HTMLElement];
      // On their baseline the smaller sits lower: apart is below the first.
      setApart(b.offsetTop >= a.offsetTop + a.offsetHeight);
    };
    check();
    const watch = new ResizeObserver(check);
    watch.observe(el);
    return () => watch.disconnect();
  }, [p.top, p.under]);
  return (
    <span ref={box} className="flex min-w-0 flex-wrap items-baseline gap-x-[0.8em] leading-tight">
      <span className="max-w-full truncate">{p.top}</span>
      {p.under && (
        <span className="relative flex min-w-0 max-w-full text-[11.5px] text-ink3">
          {!apart && <span className="absolute -left-[5px] -translate-x-1/2" aria-hidden="true">·</span>}
          <span className="truncate">{p.under}</span>
        </span>
      )}
    </span>
  );
}

/** The phone's button in the box that opens the model's sheet. */
export const SHEET_CHIP = "flex min-h-8 max-w-full min-w-0 items-center gap-1 rounded-[14px] bg-wash px-3 py-1 text-left text-[13.5px] text-ink2";

/** Its place: all the width between + and Send, from none, so that it never pushes Send onto a line of its own. */
export const SHEET_SLOT = "order-3 flex min-w-0 flex-1 basis-0";

const SHORT_LEVEL: Record<string, string> = { minimal: "min", medium: "med" };

// On a phone: the model, its provider and the thinking level, in one button, which opens a sheet: the thinking level first,
// then the last three models used with this agent that this session
// offers, then all of them (the same list as the session's actions).
function ModelSheetChip(p: { session: SessionView; run: Run }) {
  const [open, setOpen] = useState(false);
  const [all, setAll] = useState(false);
  const [models, setModels] = useState<ModelChoice[]>();
  const [recent, setRecent] = useState<Recent[]>([]);
  const sheet = useLayer(open, () => setOpen(false));
  const picker = useLayer(all, () => setAll(false));
  const m = p.session.model;
  const now = p.session.thinking;
  const agent = p.session.sessionModel?.agent?.id || "pi";
  const load = () =>
    void p.run("models", {}).then((r) => {
      if (r?.ok && r.result.kind === "models") setModels(r.result.models);
    });
  // The current one, and those the session offers: until its models
  // come, only the current one.
  const offered = recent.filter((x) => (m && m.provider === x.provider && m.id === x.id) || models?.some((c) => c.model.provider === x.provider && c.model.id === x.id));
  const pick = (x: Recent) => {
    setRecent(remember(agent, { provider: x.provider, id: x.id, name: x.name }));
    if (!m || x.provider !== m.provider || x.id !== m.id) void p.run("model", { provider: x.provider, id: x.id });
  };
  return (
    <>
      <button
        className={SHEET_CHIP}
        aria-haspopup="dialog"
        aria-label={`Model: ${m ? `${m.name || m.id}${m.provider ? `, ${m.provider}` : ""}` : "unknown"}${now ? `, thinking ${now}` : ""}. Change them`}
        onClick={() => {
          setRecent(m ? remember(agent, { provider: m.provider, id: m.id, name: m.name }) : recentModels(agent));
          sheet.show();
          setOpen(true);
          load();
        }}
      >
        <TwoLines top={m ? m.name || m.id : "Model"} under={[m?.provider, now].filter(Boolean).join(" · ")} />
        <svg viewBox="0 0 10 10" className="size-2.5 flex-none fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>
      </button>
      {open && (
        <Sheet title="Model" done="Done" close={sheet.close}>
          {now && (
            <div className="flex flex-col gap-2 px-5 pb-3">
              <span className="text-[13px] font-semibold text-ink3">Thinking</span>
              <div className="grid grid-cols-7 gap-0.5 rounded-[10px] bg-wash p-[3px]" role="group" aria-label="Thinking level">
                {THINKING_NAMES.map((l) => (
                  <button
                    key={l}
                    aria-pressed={now === l}
                    aria-label={l}
                    className="min-h-8 rounded-[7px] text-[12.5px] text-ink2 aria-pressed:bg-ink aria-pressed:font-semibold aria-pressed:text-paper"
                    onClick={() => {
                      if (l !== now) void p.run("thinking", { level: l });
                    }}
                  >
                    {SHORT_LEVEL[l] ?? l}
                  </button>
                ))}
              </div>
            </div>
          )}
          <SheetGroup>
            {offered.map((x) => (
              <SheetRow
                key={`${x.provider}/${x.id}`}
                label={x.name || x.id}
                sub={x.provider}
                checked={Boolean(m && m.provider === x.provider && m.id === x.id)}
                onClick={() => {
                  sheet.close();
                  pick(x);
                }}
              />
            ))}
            <SheetRow
              label="All models"
              value={<Icon name="chevron" />}
              onClick={() => {
                sheet.close();
                // Once the sheet's step back has landed: one pushed before
                // it would be taken back with it.
                afterLayers(() => {
                  picker.show();
                  setAll(true);
                });
              }}
            />
          </SheetGroup>
        </Sheet>
      )}
      {all && (
        <ModelPicker
          models={models}
          current={m}
          close={picker.close}
          pick={(x) => {
            picker.close();
            pick({ provider: x.provider, id: x.id, name: x.name });
          }}
        />
      )}
    </>
  );
}

// The commands matching what follows the "/", over the box: name, what it
// takes and what it does; those only for the terminal greyed, with why.
function SlashMenu(p: { commands: CommandView[]; at: number; choose: (c: CommandView) => void }) {
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => {
    list.current?.querySelector(`#slash-${p.at}`)?.scrollIntoView({ block: "nearest" });
  }, [p.at]);
  return (
    <ul ref={list} id="slash-menu" role="listbox" aria-label="Commands" className="absolute inset-x-0 bottom-full z-20 mb-1.5 max-h-[min(18rem,50dvh)] overflow-y-auto rounded-xl border border-rule bg-card py-1 shadow-[0_8px_30px_rgb(20_20_40/0.16)]">
      {p.commands.map((c, i) => (
        <li
          key={c.name}
          id={`slash-${i}`}
          role="option"
          aria-selected={i === p.at}
          aria-disabled={c.atComputer || undefined}
          className={`flex cursor-pointer items-baseline gap-2 px-3 py-1.5 text-[14.5px] ${i === p.at ? "bg-wash" : ""} ${c.atComputer ? "text-ink3" : "text-ink"}`}
          // Keeps the box's focus, and its keyboard on a phone.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => p.choose(c)}
        >
          <span className="flex-none font-mono text-[13.5px]">/{c.name}</span>
          {c.hint && !c.atComputer && <span className="flex-none font-mono text-[12.5px] text-ink3">{c.hint}</span>}
          <span className="min-w-0 truncate text-[13px] text-ink3">{c.atComputer ? "Runs only in the terminal" : c.description}</span>
        </li>
      ))}
    </ul>
  );
}
