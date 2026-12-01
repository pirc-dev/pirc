// Questions (src/questions.ts): pi's dialogs, wrapped so that clients can
// answer them as well as the terminal, whichever comes first.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { EventEmitter } from "node:events";

import { AnswerSchema, QuestionKind, type Answer } from "@pirc/protocol";

import { ASK_ANSWER, ASK_BLOCKED, ASK_PROMPT, ASK_RESULT, Questions } from "../src/questions.ts";

// pi's terminal dialogs as far as PiRC sees them: open until the terminal
// answers (here) or their signal closes them.
function terminal() {
  const t = {
    open: 0,
    here: [] as ((v: unknown) => void)[],
    dialog(signal?: AbortSignal, closed: unknown = undefined) {
      t.open++;
      return new Promise((resolve) => {
        let done = false;
        const end = (v: unknown) => {
          if (done) return;
          done = true;
          t.open--;
          resolve(v);
        };
        signal?.addEventListener("abort", () => end(closed), { once: true });
        t.here.push(end);
      });
    },
  };
  const ui = {
    select: (_t: string, _o: string[], opts?: { signal?: AbortSignal }) => t.dialog(opts?.signal),
    confirm: (_t: string, _m: string, opts?: { signal?: AbortSignal }) => t.dialog(opts?.signal, false),
    input: (_t: string, _p?: string, opts?: { signal?: AbortSignal }) => t.dialog(opts?.signal),
    editor: () => t.dialog(),
    custom: () => t.dialog(),
  };
  return { t, ui: ui as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext };
}

const answer = (questionId: string, value: Answer["value"]) => create(AnswerSchema, { requestId: "r", questionId, value });

test("a select, an input and a dismissal answered by a client close the terminal's dialog", async () => {
  const { t, ui } = terminal();
  let changes = 0;
  const q = new Questions(() => changes++);
  q.install(ui, () => q);
  const picked = ui.select("Which?", ["a", "b", "c"]);
  const typed = ui.input("Name?", "e.g. api");
  const [s, i] = q.list();
  assert.deepEqual([s.kind, s.title, s.options, s.answerable], [QuestionKind.SELECT, "Which?", ["a", "b", "c"], true]);
  assert.deepEqual([i.kind, i.placeholder], [QuestionKind.INPUT, "e.g. api"]);
  assert.equal(q.answer(answer(s.id, { case: "option", value: 3 })), "a select is answered with one of its options");
  assert.equal(q.answer(answer(s.id, { case: "option", value: 1 })), undefined);
  assert.equal(await picked, "b");
  assert.equal(q.answer(answer(i.id, { case: "dismissed", value: true })), undefined);
  assert.equal(await typed, undefined);
  assert.equal(t.open, 0);
  assert.deepEqual(q.list(), []);
  assert.equal(changes, 4);
});

test("the terminal answering first takes the question back; the extension's own signal still closes it", async () => {
  const { t, ui } = terminal();
  const q = new Questions(() => {});
  q.install(ui, () => q);
  const asked = ui.confirm("Sure?", "really");
  const id = q.list()[0].id;
  t.here[0](true);
  assert.equal(await asked, true);
  assert.equal(q.answer(answer(id, { case: "confirmed", value: false })), "that question is no longer asked");

  const stop = new AbortController();
  const timed = ui.input("Quick?", "", { signal: stop.signal });
  stop.abort();
  assert.equal(await timed, undefined);
  assert.deepEqual(q.list(), []);
});

test("an editor or a custom dialog is shown to clients, answered only in the terminal", async () => {
  const { t, ui } = terminal();
  const q = new Questions(() => {});
  q.install(ui, () => q);
  const edited = ui.editor("Commit message");
  const [e] = q.list();
  assert.deepEqual([e.kind, e.title, e.answerable], [QuestionKind.EDITOR, "Commit message", false]);
  assert.equal(q.answer(answer(e.id, { case: "text", value: "x" })), "that question can be answered only in pi's terminal");
  t.here[0]("fix");
  assert.equal(await edited, "fix");
  assert.deepEqual(q.list(), []);
});

test("a newer load wraps pi's own methods, not the older load's wrappers; a ui that cannot change is reported", async () => {
  const { t, ui } = terminal();
  const older = new Questions(() => {});
  older.install(ui, () => older);
  const newer = new Questions(() => {});
  newer.install(ui, () => newer);
  const asked = ui.select("Which?", ["a"]);
  assert.equal(older.list().length, 0);
  assert.equal(newer.list().length, 1);
  assert.equal(t.open, 1, "one dialog, not one per load");
  newer.answer(answer(newer.list()[0].id, { case: "option", value: 0 }));
  assert.equal(await asked, "a");

  const frozen = Object.freeze({ ...terminal().ui });
  const q = new Questions(() => {});
  q.install(frozen, () => q);
  assert.match(q.problem, /^questions cannot be answered from clients: /);
});

test("a note goes with an option or a yes or no, and is given its moment before the extension has the answer", async () => {
  const { t, ui } = terminal();
  const q = new Questions(() => {});
  q.install(ui, () => q);
  const order: string[] = [];
  const asked = ui.confirm("Run it?", "ls").then((v) => order.push(`answer ${v}`));
  const typed = ui.input("Name?");
  const [c, i] = q.list();
  const noted = (id: string, value: Answer["value"]) => create(AnswerSchema, { requestId: "r", questionId: id, value, note: "and then" });
  const giving = () => order.push("note");
  assert.equal(q.answer(noted(i.id, { case: "text", value: "x" }), giving), "a note goes with an option or a yes or no");
  assert.equal(q.answer(noted(c.id, { case: "dismissed", value: true }), giving), "a note goes with an option or a yes or no");
  assert.equal(q.answer(noted(c.id, { case: "option", value: 0 }), giving), "a confirm is answered yes or no");
  assert.deepEqual(order, [], "giving ran for an answer refused");
  assert.equal(q.answer(noted(c.id, { case: "confirmed", value: true }), giving), undefined);
  await asked;
  assert.deepEqual(order, ["note", "answer true"]);
  assert.equal(q.answer(answer(i.id, { case: "dismissed", value: true })), undefined);
  assert.equal(await typed, undefined);
  assert.equal(t.open, 0);
});

test("a notification still shows in pi's terminal, and is passed on with its level", () => {
  const { ui } = terminal();
  const shown: string[] = [];
  (ui as { notify: unknown }).notify = (m: string, t?: string) => void shown.push(`${t ?? "info"}: ${m}`);
  const passed: string[] = [];
  const q = new Questions(() => {}, (m, t) => void passed.push(`${t}: ${m}`));
  q.install(ui, () => q);
  ui.notify("Auto mode blocked bash: rm -rf /", "warning");
  ui.notify("done");
  assert.deepEqual(shown, ["warning: Auto mode blocked bash: rm -rf /", "info: done"]);
  assert.deepEqual(passed, ["warning: Auto mode blocked bash: rm -rf /", "info: done"]);
});

// pi's event bus (its event-bus.ts): handlers run as the event is emitted.
function bus() {
  const e = new EventEmitter();
  return {
    on: (channel: string, handler: (data: unknown) => void) => {
      e.on(channel, handler);
      return () => void e.off(channel, handler);
    },
    emit: (channel: string, data: unknown) => void e.emit(channel, data),
  };
}

// rpiv-ask-user-question's side of it: one questionnaire, answered once.
function asker(b: ReturnType<typeof bus>, refuse?: string) {
  const got: Record<string, unknown>[] = [];
  b.on(ASK_ANSWER, (d) => {
    const p = d as Record<string, unknown>;
    got.push(p);
    const ok = !refuse && got.length === 1;
    b.emit(ASK_RESULT, { ok, requestId: p.requestId, toolCallId: p.toolCallId, ...(ok ? {} : { code: refuse ?? "not_found", reason: "no" }) });
  });
  const questions = [
    { header: "Caching", question: "Which strategy?", multiSelect: false, options: [{ label: "In memory", description: "fast", hasPreview: false }, { label: "Redis", description: "shared", hasPreview: false }] },
    { header: "Tests", question: "Which tests?", multiSelect: true, options: [{ label: "Unit", description: "" }, { label: "Integration", description: "" }] },
  ];
  return { got, open: (toolCallId = "call-1") => b.emit(ASK_PROMPT, { questions, toolCallId }) };
}

const replies = (...r: { options?: number[]; text?: string; note?: string }[]) => ({
  case: "questionnaire" as const,
  value: { replies: r.map((x) => ({ options: x.options ?? [], text: x.text ?? "", note: x.note ?? "" })) } as never,
});

test("a questionnaire is asked of clients in place of its custom dialog, and answered through its extension", async () => {
  const { t, ui } = terminal();
  const q = new Questions(() => {});
  q.install(ui, () => q);
  const b = bus();
  q.listen(b);
  const a = asker(b);
  a.open();
  // Its own dialog, drawn in the terminal, is not asked of clients as well.
  const drawn = ui.custom(() => ({}) as never);
  const [qq] = q.list();
  assert.equal(q.list().length, 1);
  assert.deepEqual([qq.kind, qq.title, qq.message, qq.answerable], [QuestionKind.QUESTIONNAIRE, "Which strategy?", "and 1 more question", true]);
  assert.deepEqual(qq.items.map((i) => [i.header, i.multiSelect, i.options.map((o) => o.label)]), [["Caching", false, ["In memory", "Redis"]], ["Tests", true, ["Unit", "Integration"]]]);
  // Answers that do not fit never reach the extension.
  assert.equal(q.answer(answer(qq.id, { case: "option", value: 0 })), "a questionnaire is answered with a reply to each of its questions");
  assert.equal(q.answer(answer(qq.id, replies({ options: [0] }))), "a questionnaire of 2 questions takes 2 replies");
  assert.equal(q.answer(answer(qq.id, replies({ options: [0], text: "both" }, { options: [1] }))), "question 1 takes one option or your own answer");
  assert.equal(q.answer(answer(qq.id, replies({ options: [2] }, { options: [1] }))), "question 1 has no such option");
  assert.equal(q.answer(answer(qq.id, replies({ options: [1] }, {}))), "question 2 takes options, your own answer, or both");
  assert.equal(q.answer(answer(qq.id, replies({ options: [1] }, { options: [1, 1] }))), "question 2 has an option twice");
  assert.equal(a.got.length, 0);
  const given = create(AnswerSchema, { requestId: "r", questionId: qq.id, note: "keep it small", value: replies({ options: [1], note: "we run redis" }, { options: [0, 1], text: "and e2e" }) });
  assert.equal(q.answer(given), undefined);
  assert.deepEqual(a.got.map(({ requestId: _, ...p }) => p), [{
    toolCallId: "call-1",
    answers: [{ questionIndex: 0, optionIndexes: [1], notes: "we run redis" }, { questionIndex: 1, optionIndexes: [0, 1], text: "and e2e" }],
    globalNote: "keep it small",
  }]);
  assert.deepEqual(q.list(), []);
  // The extension closes its own dialog.
  t.here[0](undefined);
  await drawn;
  assert.equal(q.answer(given), "that question is no longer asked");
});

test("a questionnaire dismissed is cancelled; one closed in the terminal leaves; one the extension does not take is refused", () => {
  const q = new Questions(() => {});
  const b = bus();
  const stop = q.listen(b);
  const a = asker(b);
  a.open("c1");
  assert.equal(q.answer(create(AnswerSchema, { questionId: q.list()[0].id, note: "x", value: { case: "dismissed", value: true } })), "a note goes with the answers");
  assert.equal(q.answer(answer(q.list()[0].id, { case: "dismissed", value: true })), undefined);
  assert.deepEqual(a.got.map((p) => [p.toolCallId, p.cancel]), [["c1", true]]);

  a.open("c2");
  assert.equal(q.list().length, 1);
  b.emit(ASK_BLOCKED, { active: true, toolCallId: "c2" });
  assert.equal(q.list().length, 1);
  b.emit(ASK_BLOCKED, { active: false, toolCallId: "c2" });
  assert.deepEqual(q.list(), []);

  // Refused: the extension's reason, and the question stays.
  const r = new Questions(() => {});
  const rb = bus();
  r.listen(rb);
  asker(rb, "invalid_answer").open("c3");
  assert.equal(r.answer(answer(r.list()[0].id, replies({ options: [0] }, { text: "all" }))), "the extension refused the answer: no");
  assert.equal(r.list().length, 1);

  // No answer channel at all (an older extension): said so.
  const o = new Questions(() => {});
  const ob = bus();
  o.listen(ob);
  ob.emit(ASK_PROMPT, { toolCallId: "c4", questions: [{ header: "h", question: "q?", multiSelect: false, options: [{ label: "a", description: "" }] }] });
  assert.match(o.answer(answer(o.list()[0].id, replies({ options: [0] }))) ?? "", /did not take the answer/);
  // Without its tool call's ID it is shown only.
  ob.emit(ASK_PROMPT, { questions: [{ header: "h", question: "old?", multiSelect: false, options: [] }] });
  assert.equal(o.list()[1].answerable, false);

  stop();
  a.open("c5");
  assert.deepEqual(q.list(), []);
});
