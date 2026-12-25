// The dialogs extensions ask pi to show (ctx.ui), asked in pi's terminal
// and of PiRC's clients at once (docs/design.md, section 8). pi gives
// every extension the same ui object, and no way to answer another's
// dialog, so PiRC wraps that object's select, confirm and input: each
// still shows in the terminal, and a client's answer closes it there with
// the signal pi's dialogs take, as Escape would, the answer going to the
// extension instead. editor() takes no signal, so it, and custom(), are
// only shown to clients, as what the session waits for. notify() is
// wrapped too: pi still shows each notification, and clients get it in the
// chat (live.ts, onNotify).
//
// This relies on pi's internals (one shared, writable ui object, checked
// against pi 1.0.0): where wrapping fails, questions are shown only through
// pi's ui_prompt events, and /pirc status says so.
//
// One extension's own dialog is answered too: the questionnaire of
// rpiv-ask-user-question's ask_user_question tool, which it draws itself
// (custom()) but announces on pi's event bus, and takes answers from other
// extensions there (its events.ts: rpiv:ask-user:prompt, :blocked, :answer
// and :answer-result). Its custom() is then not shown as well. So are the
// questionnaires of tools that ask through @narumitw/pi-tui-kit, such as
// pi-plan-mode's plan_mode_question (tuikit.ts): their questions come from
// the tool call, and a client's answers are keys to the kit's own dialog.
// And the kit's menus PiRC knows by what they draw, such as pi-plan-mode's
// "Proposed plan ready", asked as a select of their choices. So is pi's
// own /mcp manager (its extensions/mcp/ui.js, McpManagerView), on the pi
// versions checked: one dialog showing menus in turn, each a SelectList
// asked as a select, its other screens shown.
import { create } from "@bufbuild/protobuf";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";

import { QuestionKind, QuestionSchema, type Answer, type Question, type QuestionnaireAnswer } from "@pirc/protocol";

import { atMs } from "./convert.ts";
import { closeKeys, KIT_TOOLS, keysFor, kitMenu, menuKeys, noteKey, withKeys, type KitReply, type KitTool } from "./tuikit.ts";
import { plain } from "./widgets.ts";

// What is sent of a question; a select with more options is shown only.
const TEXT_MAX = 2000;
const OPTION_MAX = 500;
const OPTIONS_MAX = 200;

// pi's own methods, kept on the ui object so that a newer load of the
// extension wraps them rather than the older load's wrappers.
const ORIGINALS = Symbol.for("pirc.questions.originals");
type Wrapped = "select" | "confirm" | "input" | "editor" | "custom" | "notify";
type UI = ExtensionUIContext & { [ORIGINALS]?: Pick<ExtensionUIContext, Wrapped> };

/** How a question stopped being asked. */
export type Ended = "client" | "answered" | "dismissed" | "withdrawn" | "expired";

interface Pending {
  question: Question;
  // A client's answer: the value to give the extension.
  answer?: (value: unknown) => void;
  // The options as the extension gave them (a select's).
  options?: string[];
  // A questionnaire's tool call, and whether its custom() has been seen.
  toolCallId?: string;
  drawn?: boolean;
  // How its dialog went, once it has, for its closing to say.
  endedAs?: Ended;
  // One a tool asks through pi-tui-kit (tuikit.ts): its dialog once
  // drawn, the keybindings pi gave it, whether a key has come from the
  // terminal, whether PiRC is giving keys, and whether it has finished.
  kit?: Kit;
  // A kit's menu known by what it draws: its dialog, and the items its
  // options choose.
  menu?: { dialog: Kit; choices: number[] };
  // pi's /mcp manager: its view, the values its current menu's options
  // choose, and whether a client chose last.
  mcp?: { view: McpView; chosen?: boolean };
}

// pi's /mcp manager view, by what PiRC uses of it: the frame it shows
// (a border, the title, the body, a footer when it takes keys, a border)
// and what takes its keys, a SelectList on a menu.
interface McpView {
  content?: { children?: unknown[] };
  inputHandler?: unknown;
  setContent(...a: unknown[]): void;
}
interface Listed {
  items: { value: string; label?: string; description?: string }[];
  onSelect(item: unknown): void;
  onCancel?(): void;
}

/** Whether a dialog drawn is pi's /mcp manager. */
export function isMcpManager(d: unknown): d is McpView {
  if (!isRecord(d)) return false;
  return ["menu", "status", "redirectUrl", "setContent", "render"].every((k) => typeof d[k] === "function");
}

const listed = (h: unknown): h is Listed => isRecord(h) && Array.isArray(h.items) && typeof h.onSelect === "function";

interface Kit {
  tool?: KitTool;
  dialog?: { handleInput?(data: string): void };
  keybindings?: unknown;
  touched?: boolean;
  giving?: boolean;
  finished?: boolean;
}

interface Item {
  header: string;
  question: string;
  multiSelect: boolean;
  options: { label: string; description: string }[];
}

// rpiv-ask-user-question's events (its events.ts).
export const ASK_PROMPT = "rpiv:ask-user:prompt";
export const ASK_BLOCKED = "rpiv:ask-user:blocked";
export const ASK_ANSWER = "rpiv:ask-user:answer";
export const ASK_RESULT = "rpiv:ask-user:answer-result";
// What it takes: at most four questions, of two to four options each; a
// little more is let through, and it judges.
const ITEMS_MAX = 8;
const ITEM_OPTIONS_MAX = 12;
const HEADER_MAX = 60;

export interface Bus {
  on(channel: string, handler: (data: unknown) => void): () => void;
  emit(channel: string, data: unknown): void;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

type Factory = (tui: unknown, theme: unknown, keybindings: unknown, done: (result: unknown) => void) => unknown;

// The dialog as pi gets it: a key or click from the terminal marks it the
// terminal's.
function watched(dialog: unknown, kit: Kit): unknown {
  if (typeof dialog !== "object" || dialog === null) return dialog;
  const d = dialog as Record<string | symbol, unknown>;
  return new Proxy(d, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      if (prop === "handleInput") {
        return (data: string) => {
          if (!kit.giving) kit.touched = true;
          return (v as (x: string) => unknown).call(target, data);
        };
      }
      if (prop === "handleMouse") {
        return (event: { type?: string }) => {
          if (!kit.giving && (event?.type === "press" || event?.type === "click")) kit.touched = true;
          return (v as (x: unknown) => unknown).call(target, event);
        };
      }
      return (v as (...a: unknown[]) => unknown).bind(target);
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target);
    },
  });
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class Questions {
  private pending: Pending[] = [];
  private ends = new Map<string, Ended>();
  // Where questionnaires are answered, and the verdict on the answer being
  // given, which the extension sends back at once.
  private bus: Bus | undefined;
  // pi's ui object, wrapped: whether another extension's editor is in use.
  private ui: { getEditorComponent?(): unknown } | undefined;
  private verdict: { requestId: string; result?: Record<string, unknown> } | undefined;
  // Why wrapping failed, if it did.
  problem = "";

  constructor(
    private readonly onChange: () => void,
    // A notification an extension showed (ctx.ui.notify).
    private readonly onNotify: (message: string, type: "info" | "warning" | "error") => void = () => {},
  ) {}

  notified(message: string, type: "info" | "warning" | "error" = "info"): void {
    try {
      this.onNotify(message, type);
    } catch {
      // pi has shown it; clients do without.
    }
  }

  // The questions now, oldest first.
  list(): Question[] {
    return this.pending.map((p) => p.question);
  }

  // Wraps pi's ui object, if not already this extension's; again after a
  // newer load, or when pi makes a new one.
  install(ui: ExtensionUIContext, current: () => Questions): void {
    try {
      const u = ui as UI;
      // A load before notify was wrapped kept the others only.
      const kept = u[ORIGINALS];
      const orig = kept ? { ...kept, notify: kept.notify ?? u.notify } : { select: u.select, confirm: u.confirm, input: u.input, editor: u.editor, custom: u.custom, notify: u.notify };
      if (u[ORIGINALS] && (u.select as { pirc?: Questions }).pirc === this) return;
      Object.defineProperty(u, ORIGINALS, { value: orig, configurable: true });
      const select = (title: string, options: string[], opts?: ExtensionUIDialogOptions) =>
        current().ask({ kind: QuestionKind.SELECT, title, options }, opts, (o) => orig.select.call(ui, title, options, o));
      (select as { pirc?: Questions }).pirc = this;
      u.select = select;
      u.confirm = (title, message, opts) => current().ask({ kind: QuestionKind.CONFIRM, title, message }, opts, (o) => orig.confirm.call(ui, title, message, o));
      u.input = (title, placeholder, opts) => current().ask({ kind: QuestionKind.INPUT, title, placeholder }, opts, (o) => orig.input.call(ui, title, placeholder, o));
      u.editor = (title, prefill) => current().show({ kind: QuestionKind.EDITOR, title }, () => orig.editor.call(ui, title, prefill));
      u.notify = (message, type) => {
        orig.notify.call(ui, message, type);
        current().notified(String(message ?? ""), type ?? "info");
      };
      u.custom = ((factory: Factory, options: never) => current().custom(factory, (f) => orig.custom.call(ui, f as never, options))) as ExtensionUIContext["custom"];
      if (u.select !== select) throw new Error("pi's ui object cannot be changed");
      this.ui = ui as unknown as Questions["ui"];
      this.problem = "";
    } catch (e) {
      this.problem = `questions cannot be answered from clients: ${(e as Error).message}`;
    }
  }

  private add(q: { kind: QuestionKind; title: string; message?: string; options?: string[]; placeholder?: string }, answerable: boolean): Pending {
    const options = q.options ?? [];
    const fits = options.length <= OPTIONS_MAX;
    const p: Pending = {
      question: create(QuestionSchema, {
        id: randomBytes(8).toString("hex"),
        kind: q.kind,
        title: clip(q.title ?? "", TEXT_MAX),
        message: clip(q.message ?? "", TEXT_MAX),
        options: fits ? options.map((o) => clip(String(o), OPTION_MAX)) : [],
        placeholder: clip(q.placeholder ?? "", TEXT_MAX),
        answerable: answerable && fits,
        askedAt: atMs(Date.now()),
      }),
      ...(q.options ? { options: q.options } : {}),
    };
    this.pending.push(p);
    this.changed();
    return p;
  }

  // How a question went: answered at pi's terminal unless said otherwise;
  // "client" when a client's answer was taken.
  private remove(p: Pending, how: Ended = "answered"): void {
    const i = this.pending.indexOf(p);
    if (i < 0) return;
    this.pending.splice(i, 1);
    this.ends.set(p.question.id, how);
    // The last few are enough: they are read as the change is told.
    if (this.ends.size > 64) this.ends.delete(this.ends.keys().next().value!);
    this.changed();
  }

  /** How a question no longer asked went, if it was one of the last few. */
  ended(id: string): Ended | undefined {
    return this.ends.get(id);
  }

  private changed(): void {
    try {
      this.onChange();
    } catch {
      // Clients learn of it with the next announcement.
    }
  }

  // Asked in the terminal and of clients; the first answer wins, and a
  // client's closes the terminal's dialog.
  ask<T>(q: Parameters<Questions["add"]>[0], opts: ExtensionUIDialogOptions | undefined, run: (opts: ExtensionUIDialogOptions) => Promise<T>): Promise<T> {
    const closing = new AbortController();
    const given = opts?.signal;
    if (given?.aborted) closing.abort();
    given?.addEventListener("abort", () => closing.abort(), { once: true });
    const p = this.add(q, true);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (how: Ended, f: () => void) => {
        if (settled) return;
        settled = true;
        this.remove(p, how);
        f();
      };
      p.answer = (value) => {
        settle("client", () => resolve(value as T));
        closing.abort();
      };
      // The asker giving up comes first: pi's dialogs then give what
      // Escape does (a confirm: false, as "No" does; others: nothing).
      const since = Date.now();
      run({ ...opts, signal: closing.signal }).then(
        (v) =>
          settle(
            given?.aborted ? "withdrawn"
            : v !== undefined ? "answered"
            : opts?.timeout && Date.now() - since >= opts.timeout - 50 ? "expired"
            : "dismissed",
            () => resolve(v),
          ),
        (e) => settle("withdrawn", () => reject(e)),
      );
    });
  }

  // Shown to clients until the terminal answers it.
  show<T>(q: Parameters<Questions["add"]>[0], run: () => Promise<T>): Promise<T> {
    const p = this.add(q, false);
    return run().then(
      (v) => {
        this.remove(p, v === undefined ? "dismissed" : "answered");
        return v;
      },
      (e) => {
        this.remove(p, "withdrawn");
        throw e;
      },
    );
  }

  // A dialog an extension draws itself. One of an open questionnaire's is
  // the questionnaire, shown already. A pi-tui-kit one's is given PiRC's
  // keys, kept, and watched for the terminal's.
  custom<T>(factory: Factory, run: (factory: Factory) => Promise<T>): Promise<T> {
    const mine = this.pending.find((x) => x.toolCallId && !x.drawn);
    if (!mine) return this.drawnDialog(factory, run);
    mine.drawn = true;
    const kit = mine.kit;
    // An extension's questionnaire closes by its event; how, from what the
    // dialog gave.
    if (!kit) return run(factory).then((v) => ((mine.endedAs = dialogEnded(v)), v), (e) => ((mine.endedAs = "withdrawn"), Promise.reject(e)));
    const kept: Factory = (tui, theme, keybindings, done) => {
      kit.keybindings = keybindings;
      const made = factory(tui, theme, withKeys(keybindings), (r) => {
        kit.finished = true;
        done(r);
      });
      return Promise.resolve(made).then((d) => {
        kit.dialog = d as Kit["dialog"];
        return watched(d, kit);
      });
    };
    return this.whenDone(mine, run(kept));
  }

  // Removes `p` as `done` settles: dismissed when the dialog gave nothing
  // or was cancelled, withdrawn when it failed (its tool stopped).
  private whenDone<T>(p: Pending, done: Promise<T>): Promise<T> {
    return done.then(
      (v) => {
        this.remove(p, p.mcp?.chosen ? "client" : dialogEnded(v));
        return v;
      },
      (e) => {
        this.remove(p, "withdrawn");
        throw e;
      },
    );
  }

  // A dialog of an extension's own, shown to clients as waiting; asked as
  // a select if it is a kit's menu PiRC knows (tuikit.ts, KIT_MENUS), when
  // the kit is a version checked.
  private drawnDialog<T>(factory: Factory, run: (factory: Factory) => Promise<T>): Promise<T> {
    const p = this.add({ kind: QuestionKind.CUSTOM, title: "" }, false);
    const dialog: Kit = {};
    const kept: Factory = (tui, theme, keybindings, done) => {
      dialog.keybindings = keybindings;
      const made = factory(tui, theme, this.menusTested ? withKeys(keybindings) : keybindings, (r) => {
        dialog.finished = true;
        done(r);
      });
      const mcp = (d: unknown) => {
        if (this.mcpTested && isMcpManager(d)) this.mcpScreens(p, d);
        return d;
      };
      if (!this.menusTested) return made instanceof Promise ? made.then(mcp) : mcp(made);
      return Promise.resolve(made).then((d) => {
        if (this.mcpTested && isMcpManager(d)) return mcp(d);
        dialog.dialog = d as Kit["dialog"];
        this.knownMenu(p, dialog);
        return watched(d, dialog);
      });
    };
    return this.whenDone(p, run(kept));
  }

  // Whether the kit's menus are a version checked, as the tools known to
  // use it load it (index.ts).
  menusTested = false;
  // Whether pi is a version whose /mcp manager is checked (index.ts).
  mcpTested = false;

  // pi's /mcp manager: each screen it shows, as it shows it, asked of
  // clients. A menu is a select of its items, kept under one question
  // while its items stay the same (it rebuilds as servers connect); the
  // others are shown.
  private mcpScreens(p: Pending, view: McpView): void {
    p.mcp = { view };
    const show = () => {
      try {
        if (!this.pending.includes(p)) return;
        const h = view.inputHandler;
        const kids = Array.isArray(view.content?.children) ? view.content!.children! : [];
        const at = kids.indexOf(h);
        let texts = (at >= 0 ? kids.slice(0, at) : kids).flatMap((c) => (isRecord(c) && typeof c.text === "string" ? [plain(c.text, TEXT_MAX)] : [])).filter((t) => t.trim());
        // A screen that takes keys ends with the keys' hint.
        if (at < 0 && h) texts = texts.slice(0, -1);
        const [title = "", ...rest] = texts;
        const message = rest.join("\n");
        const menu = listed(h);
        const options = menu ? h.items.map((i) => (i.description ? `${i.label || i.value}: ${plain(i.description, OPTION_MAX)}` : i.label || i.value)) : [];
        const kind = menu ? QuestionKind.SELECT : QuestionKind.CUSTOM;
        const q = p.question;
        const values = menu ? h.items.map((i) => i.value) : undefined;
        // The same screen, its items' words changed: the same question.
        const same = q.kind === kind && q.title === clip(title, TEXT_MAX) && (values ?? []).join("\n") === (p.options ?? []).join("\n");
        const fits = options.length <= OPTIONS_MAX;
        const shown = { kind, title: clip(title, TEXT_MAX), message: clip(message, TEXT_MAX), options: fits ? options.map((o) => clip(o, OPTION_MAX)) : [], answerable: menu && fits };
        if (same) {
          if (q.message === shown.message && q.options.join("\n") === shown.options.join("\n")) return;
          p.question = create(QuestionSchema, { ...q, ...shown });
          this.changed();
          return;
        }
        // Another screen: the last one's question ends, as chosen.
        const was = q.id;
        p.question = create(QuestionSchema, {
          id: randomBytes(8).toString("hex"),
          ...shown,
          askedAt: atMs(Date.now()),
        });
        p.options = values;
        this.ends.set(was, p.mcp!.chosen ? "client" : "answered");
        p.mcp!.chosen = false;
        this.changed();
      } catch {
        // Shown as it was.
      }
    };
    const set = view.setContent;
    view.setContent = (...a: unknown[]) => {
      set.apply(view, a);
      show();
    };
    show();
  }

  // A client's choice in pi's /mcp manager, given to its menu as the
  // terminal's Enter or Escape would.
  private answerMcp(p: Pending, a: Answer): string | undefined {
    const h = p.mcp!.view.inputHandler;
    if (!listed(h) || h.items.map((i) => i.value).join("\n") !== (p.options ?? []).join("\n")) return "pi's MCP manager shows something else now; answer what it shows";
    // A note goes after the choice, as with any command's dialog (live.ts).
    const v = a.value;
    if (v.case === "dismissed") {
      p.mcp!.chosen = true;
      h.onCancel?.();
      return undefined;
    }
    if (v.case !== "option" || v.value >= h.items.length) return "a select is answered with one of its options";
    p.mcp!.chosen = true;
    h.onSelect(h.items[v.value]);
    return undefined;
  }

  private knownMenu(p: Pending, dialog: Kit): void {
    try {
      // Only a kit's list screens: they take the whole view.
      const d = dialog.dialog as { render?(width: number): string[]; capturesViewportInput?: boolean } | undefined;
      if (d?.capturesViewportInput !== true) return;
      const lines = d.render?.(120);
      if (!Array.isArray(lines)) return;
      const menu = kitMenu(lines.map((l) => plain(String(l), 1000)));
      if (!menu || !this.pending.includes(p)) return;
      const options = menu.choices.map((i) => menu.items[i]!);
      p.question = create(QuestionSchema, { ...p.question, kind: QuestionKind.SELECT, title: menu.title, options, answerable: true });
      p.options = options;
      p.menu = { dialog, choices: menu.choices };
      this.changed();
    } catch {
      // Shown as waiting.
    }
  }

  // A client's choice in a kit's menu, given as keys: why it was refused.
  private answerMenu(p: Pending, a: Answer): string | undefined {
    const { dialog, choices } = p.menu!;
    if (dialog.touched) return "it is being answered in pi's terminal; answer it there";
    const v = a.value;
    let keys: string[];
    if (v.case === "dismissed") keys = closeKeys();
    else if (v.case === "option" && v.value < choices.length) keys = menuKeys(choices[v.value]!);
    else return "a select is answered with one of its options";
    if (a.note.trim()) return "a note cannot go with this menu's choice";
    return this.give(p, dialog, keys);
  }

  // Keys given to a kit's dialog: refused, and left to the terminal, if
  // the dialog did not finish with them.
  private give(p: Pending, dialog: Kit, keys: string[]): string | undefined {
    const d = dialog.dialog;
    if (!d?.handleInput) return "pi has not shown that question yet; answer again in a moment";
    dialog.giving = true;
    try {
      for (const k of keys) {
        if (dialog.finished) break;
        d.handleInput(k);
      }
    } catch {
      // Told below.
    } finally {
      dialog.giving = false;
    }
    if (!dialog.finished) {
      dialog.touched = true;
      p.question.answerable = false;
      this.changed();
      return "pi's dialog did not take the answer; answer it in pi's terminal";
    }
    this.remove(p, "client");
    return undefined;
  }

  // A tool call starting: a pi-tui-kit questionnaire if it is one of the
  // tools known to ask through it, answerable from clients if the kit, as
  // the tool's extension loads it, is a version checked (tuikit.ts).
  toolStarted(toolCallId: string, toolName: string, args: unknown, tested: boolean): void {
    const tool = Object.hasOwn(KIT_TOOLS, toolName) ? KIT_TOOLS[toolName]! : undefined;
    const questions = tool?.questions(args);
    if (!tool || !questions || questions.length === 0 || !toolCallId) return;
    if (this.pending.some((p) => p.toolCallId === toolCallId)) return;
    this.addQuestionnaire(
      questions.map((q) => ({ ...q, multiSelect: false })),
      toolCallId,
      tested,
      { kit: { tool } },
    );
  }

  // A tool call ended: its questionnaire, if still asked, no longer is.
  toolEnded(toolCallId: string): void {
    const p = this.pending.find((x) => x.kit && x.toolCallId === toolCallId);
    if (p) this.remove(p, "withdrawn");
  }

  // Listens for questionnaires on pi's event bus; returns how to stop.
  listen(bus: Bus): () => void {
    this.bus = bus;
    const offs = [
      bus.on(ASK_PROMPT, (d) => this.questionnaire(d)),
      bus.on(ASK_BLOCKED, (d) => {
        if (isRecord(d) && d.active === false && typeof d.toolCallId === "string") this.closeQuestionnaire(d.toolCallId);
      }),
      bus.on(ASK_RESULT, (d) => {
        if (isRecord(d) && this.verdict && d.requestId === this.verdict.requestId) this.verdict.result = d;
      }),
    ];
    return () => {
      for (const off of offs) off();
      if (this.bus === bus) this.bus = undefined;
    };
  }

  // A questionnaire opened: asked of clients until it closes. One without
  // its tool call's ID (an older extension) cannot be answered from here.
  private questionnaire(d: unknown): void {
    if (!isRecord(d) || !Array.isArray(d.questions) || d.questions.length === 0) return;
    const toolCallId = str(d.toolCallId);
    if (toolCallId && this.pending.some((p) => p.toolCallId === toolCallId)) return;
    const items = d.questions.filter(isRecord).map((q) => ({
      header: str(q.header),
      question: str(q.question),
      multiSelect: q.multiSelect === true,
      options: (Array.isArray(q.options) ? q.options : []).filter(isRecord).map((o) => ({ label: str(o.label), description: str(o.description) })),
    }));
    this.addQuestionnaire(items, toolCallId, toolCallId !== "", {});
  }

  private addQuestionnaire(given: Item[], toolCallId: string, answerable: boolean, more: Pick<Pending, "kit">): void {
    const items = given.map((i) => ({
      header: clip(i.header, HEADER_MAX),
      question: clip(i.question, TEXT_MAX),
      multiSelect: i.multiSelect,
      options: i.options.map((o) => ({ label: clip(o.label, OPTION_MAX), description: clip(o.description, OPTION_MAX) })),
    }));
    const fits = items.length <= ITEMS_MAX && items.every((i) => i.options.length <= ITEM_OPTIONS_MAX);
    const p: Pending = {
      question: create(QuestionSchema, {
        id: randomBytes(8).toString("hex"),
        kind: QuestionKind.QUESTIONNAIRE,
        title: items[0]?.question ?? "",
        message: items.length > 1 ? `and ${items.length - 1} more question${items.length > 2 ? "s" : ""}` : "",
        items: fits ? items : [],
        answerable: fits && answerable,
        askedAt: atMs(Date.now()),
      }),
      ...(toolCallId ? { toolCallId } : {}),
      ...more,
    };
    this.pending.push(p);
    this.changed();
  }

  // A client's answer to a pi-tui-kit questionnaire, given as keys to its
  // dialog: why it was refused, if it was.
  private answerKit(p: Pending, a: Answer): string | undefined {
    const kit = p.kit!;
    const dialog = kit.dialog;
    if (!dialog?.handleInput) return "pi has not shown that question yet; answer again in a moment";
    if (kit.touched) return "it is being answered in pi's terminal; answer it there";
    const v = a.value;
    let keys: string[];
    if (v.case === "dismissed") keys = closeKeys();
    else if (v.case === "questionnaire") {
      const why = repliesProblem(p.question, v.value);
      if (why) return why;
      const last = v.value.replies.length - 1;
      const replies: KitReply[] = v.value.replies.map((r, i) => {
        // The questionnaire's note goes with the last question's: the kit
        // takes notes on each.
        const note = [r.note.trim(), i === last ? a.note.trim() : ""].filter(Boolean).join("\n\n");
        if (r.options.length > 0) return { option: r.options[0]!, ...(note ? { note } : {}) };
        // One question answered in the person's own words ends the dialog
        // with them: its note goes with the words.
        if (last === 0) return { text: note ? `${r.text}\n\n${note}` : r.text };
        return { text: r.text, ...(note ? { note } : {}) };
      });
      if (replies.some((r) => (r.text?.length ?? 0) > kit.tool!.textMax || (r.note?.length ?? 0) > kit.tool!.textMax)) return `an answer or note takes at most ${kit.tool!.textMax} characters`;
      const written = replies.some((r) => r.text !== undefined || r.note);
      if (written && this.ui?.getEditorComponent?.()) return "with another editor in pi, only options can be chosen from here; write in pi's terminal";
      if (replies.some((r) => r.note) && !noteKey(kit.keybindings)) return "n is bound to another key in pi, so notes can be added only in pi's terminal";
      keys = keysFor(p.question.items, replies);
    } else return "a questionnaire is answered with a reply to each of its questions";
    return this.give(p, kit, keys);
  }

  private closeQuestionnaire(toolCallId: string): void {
    const p = this.pending.find((x) => x.toolCallId === toolCallId);
    if (p) this.remove(p, p.endedAs ?? "answered");
  }

  // A client's answer to a questionnaire, given through the extension's
  // event: why it was refused, if it was.
  private answerQuestionnaire(p: Pending, a: Answer): string | undefined {
    const v = a.value;
    let payload: Record<string, unknown>;
    if (v.case === "dismissed") payload = { cancel: true };
    else if (v.case === "questionnaire") {
      const why = repliesProblem(p.question, v.value);
      if (why) return why;
      payload = {
        answers: v.value.replies.map((r, i) => ({
          questionIndex: i,
          ...(r.options.length > 0 ? { optionIndexes: [...r.options] } : {}),
          ...(r.text.trim() ? { text: r.text } : {}),
          ...(r.note.trim() ? { notes: r.note } : {}),
        })),
        ...(a.note.trim() ? { globalNote: a.note } : {}),
      };
    } else return "a questionnaire is answered with a reply to each of its questions";
    const bus = this.bus;
    if (!bus) return "that question can be answered only in pi's terminal";
    const requestId = randomBytes(8).toString("hex");
    const verdict: { requestId: string; result?: Record<string, unknown> } = { requestId };
    this.verdict = verdict;
    try {
      bus.emit(ASK_ANSWER, { toolCallId: p.toolCallId, requestId, ...payload });
    } finally {
      this.verdict = undefined;
    }
    const result = verdict.result;
    if (!result) return "the extension asking did not take the answer; update rpiv-ask-user-question, or answer in pi's terminal";
    if (result.ok !== true) return result.code === "not_found" ? "that question is no longer asked" : `the extension refused the answer: ${clip(str(result.reason) || str(result.code), 300)}`;
    this.remove(p, "client");
    return undefined;
  }

  // A client's answer: why it cannot be taken, or undefined once given.
  // giving runs once the answer is known to fit, just before the extension
  // gets it: where a note is queued for pi, so that the model reads it
  // with what follows from the answer (live.ts).
  answer(a: Answer, giving: () => void = () => {}): string | undefined {
    const p = this.pending.find((x) => x.question.id === a.questionId);
    if (!p) return "that question is no longer asked";
    const v = a.value;
    const noted = a.note.trim() !== "";
    if (p.question.kind === QuestionKind.QUESTIONNAIRE && p.question.answerable) {
      // The note goes with the answers, to the extension.
      if (noted && v.case === "dismissed") return "a note goes with the answers";
      return p.kit ? this.answerKit(p, a) : this.answerQuestionnaire(p, a);
    }
    if (p.menu && p.question.answerable) return this.answerMenu(p, a);
    if (p.mcp && p.question.answerable) return this.answerMcp(p, a);
    if (!p.question.answerable || !p.answer) return "that question can be answered only in pi's terminal";
    if (noted && (v.case === "dismissed" || v.case === "text")) return "a note goes with an option or a yes or no";
    let value: unknown;
    if (v.case === "dismissed") {
      // What Escape gives: the extension carries on as refused.
      value = p.question.kind === QuestionKind.CONFIRM ? false : undefined;
    } else {
      switch (p.question.kind) {
        case QuestionKind.SELECT:
          if (v.case !== "option" || v.value >= (p.options?.length ?? 0)) return "a select is answered with one of its options";
          value = p.options![v.value];
          break;
        case QuestionKind.CONFIRM:
          if (v.case !== "confirmed") return "a confirm is answered yes or no";
          value = v.value;
          break;
        case QuestionKind.INPUT:
          if (v.case !== "text") return "an input is answered with text";
          value = v.value;
          break;
        default:
          return "that question can be answered only in pi's terminal";
      }
    }
    giving();
    p.answer(value);
    return undefined;
  }
}

// Why replies do not fit a questionnaire, if they do not: one for each
// question, an option or the person's own words for a single choice,
// either or both for a multi_select, each option once.
export function repliesProblem(q: Question, a: QuestionnaireAnswer): string | undefined {
  if (a.replies.length !== q.items.length) return `a questionnaire of ${q.items.length} questions takes ${q.items.length} replies`;
  for (const [i, r] of a.replies.entries()) {
    const item = q.items[i]!;
    const n = `question ${i + 1}`;
    if (r.options.some((o) => o >= item.options.length)) return `${n} has no such option`;
    if (new Set(r.options).size !== r.options.length) return `${n} has an option twice`;
    const own = r.text.trim() !== "";
    if (item.multiSelect ? r.options.length === 0 && !own : r.options.length + (own ? 1 : 0) !== 1) {
      return item.multiSelect ? `${n} takes options, your own answer, or both` : `${n} takes one option or your own answer`;
    }
  }
  return undefined;
}

// How a dialog that gave `v` went: nothing or a cancelled result is the
// person turning it down.
function dialogEnded(v: unknown): Ended {
  if (v === undefined || v === null) return "dismissed";
  if (typeof v === "object" && (v as { cancelled?: unknown }).cancelled === true) return "dismissed";
  return "answered";
}
