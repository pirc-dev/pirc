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
// and :answer-result). Its custom() is then not shown as well.
import { create } from "@bufbuild/protobuf";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import { randomBytes } from "node:crypto";

import { QuestionKind, QuestionSchema, type Answer, type Question, type QuestionnaireAnswer } from "@pirc/protocol";

import { atMs } from "./convert.ts";

// What is sent of a question; a select with more options is shown only.
const TEXT_MAX = 2000;
const OPTION_MAX = 500;
const OPTIONS_MAX = 200;

// pi's own methods, kept on the ui object so that a newer load of the
// extension wraps them rather than the older load's wrappers.
const ORIGINALS = Symbol.for("pirc.questions.originals");
type Wrapped = "select" | "confirm" | "input" | "editor" | "custom" | "notify";
type UI = ExtensionUIContext & { [ORIGINALS]?: Pick<ExtensionUIContext, Wrapped> };

interface Pending {
  question: Question;
  // A client's answer: the value to give the extension.
  answer?: (value: unknown) => void;
  // The options as the extension gave them (a select's).
  options?: string[];
  // A questionnaire's tool call, and whether its custom() has been seen.
  toolCallId?: string;
  drawn?: boolean;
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

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class Questions {
  private pending: Pending[] = [];
  // Where questionnaires are answered, and the verdict on the answer being
  // given, which the extension sends back at once.
  private bus: Bus | undefined;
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
      u.custom = ((factory: never, options: never) => current().show({ kind: QuestionKind.CUSTOM, title: "" }, () => orig.custom.call(ui, factory, options))) as ExtensionUIContext["custom"];
      if (u.select !== select) throw new Error("pi's ui object cannot be changed");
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

  private remove(p: Pending): void {
    const i = this.pending.indexOf(p);
    if (i < 0) return;
    this.pending.splice(i, 1);
    this.changed();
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
      const settle = (f: () => void) => {
        if (settled) return;
        settled = true;
        this.remove(p);
        f();
      };
      p.answer = (value) => {
        settle(() => resolve(value as T));
        closing.abort();
      };
      run({ ...opts, signal: closing.signal }).then((v) => settle(() => resolve(v)), (e) => settle(() => reject(e)));
    });
  }

  // Shown to clients until the terminal answers it. A custom() of an open
  // questionnaire's is the questionnaire, shown already.
  show<T>(q: Parameters<Questions["add"]>[0], run: () => Promise<T>): Promise<T> {
    const mine = q.kind === QuestionKind.CUSTOM ? this.pending.find((x) => x.toolCallId && !x.drawn) : undefined;
    if (mine) {
      mine.drawn = true;
      return run();
    }
    const p = this.add(q, false);
    return run().finally(() => this.remove(p));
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
      header: clip(str(q.header), HEADER_MAX),
      question: clip(str(q.question), TEXT_MAX),
      multiSelect: q.multiSelect === true,
      options: (Array.isArray(q.options) ? q.options : []).filter(isRecord).map((o) => ({ label: clip(str(o.label), OPTION_MAX), description: clip(str(o.description), OPTION_MAX) })),
    }));
    const fits = items.length <= ITEMS_MAX && items.every((i) => i.options.length <= ITEM_OPTIONS_MAX);
    const p: Pending = {
      question: create(QuestionSchema, {
        id: randomBytes(8).toString("hex"),
        kind: QuestionKind.QUESTIONNAIRE,
        title: items[0]?.question ?? "",
        message: items.length > 1 ? `and ${items.length - 1} more question${items.length > 2 ? "s" : ""}` : "",
        items: fits ? items : [],
        answerable: fits && toolCallId !== "",
        askedAt: atMs(Date.now()),
      }),
      ...(toolCallId ? { toolCallId } : {}),
    };
    this.pending.push(p);
    this.changed();
  }

  private closeQuestionnaire(toolCallId: string): void {
    const p = this.pending.find((x) => x.toolCallId === toolCallId);
    if (p) this.remove(p);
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
    this.remove(p);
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
      return this.answerQuestionnaire(p, a);
    }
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
