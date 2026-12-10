// Questions (src/questions.ts): pi's dialogs, wrapped so that clients can
// answer them as well as the terminal, whichever comes first.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";
import { EventEmitter } from "node:events";

import { AnswerSchema, QuestionKind, type Answer } from "@pirc/protocol";

import { ASK_ANSWER, ASK_BLOCKED, ASK_PROMPT, ASK_RESULT, Questions } from "../src/questions.ts";
import { keysFor, kitMenu, kitVersion, menuKeys, withKeys } from "../src/tuikit.ts";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

// A pi-tui-kit dialog as PiRC meets it through pi's custom(): drawn by the
// kit's factory, which is given pi's keybindings and done. Here it reads
// keys as the kit's QuestionnaireComponent does, enough to follow them.
function kitTerminal(questions: { options: unknown[] }[]) {
  const state = { page: 0, sel: questions.map(() => 0), answers: [] as unknown[], editing: "" as "" | "answer" | "note", text: "", got: [] as string[] };
  let done: (v: unknown) => void = () => {};
  const kb = { matches: (_d: string, _a: string) => false, getKeys: () => [] as string[] };
  const ui = {
    select: () => new Promise(() => {}),
    custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) =>
      new Promise((resolve) => {
        done = resolve;
        void factory({}, {}, kb, resolve);
      }),
  };
  // The kit's factory: a dialog reading keys through the keybindings given.
  const factory = (_tui: unknown, _theme: unknown, keys: unknown, finish: (v: unknown) => void) => {
    const k = keys as typeof kb;
    const review = questions.length > 1;
    const next = () => {
      if (!review) return finish({ kind: "completed", value: { kind: "submitted", answers: state.answers } });
      state.page++;
    };
    return Promise.resolve({
      render: () => [],
      handleInput(data: string) {
        state.got.push(data);
        if (data === "\x03") return finish({ kind: "completed", value: { kind: "closed", reason: "close" } });
        if (state.editing) {
          if (k.matches(data, "tui.input.submit")) {
            const p = state.page;
            if (state.editing === "answer") {
              state.answers[p] = { custom: state.text };
              state.editing = "";
              next();
            } else {
              (state.answers[p] as Record<string, unknown>).note = state.text;
              state.editing = "";
            }
          } else state.text = data.replace("\x1b[200~", "").replace("\x1b[201~", "");
          return;
        }
        const q = questions[state.page];
        if (k.matches(data, "tui.select.down")) state.sel[state.page] = (state.sel[state.page]! + 1) % (q!.options.length + 1);
        else if (k.matches(data, "tui.select.confirm")) {
          if (!q) return finish({ kind: "completed", value: { kind: "submitted", answers: state.answers } });
          const s = state.sel[state.page]!;
          if (s === q.options.length) {
            state.editing = "answer";
            return;
          }
          const prev = state.answers[state.page] as { option?: number; note?: string } | undefined;
          state.answers[state.page] = { option: s, ...(prev?.option === s && prev.note ? { note: prev.note } : {}) };
          next();
        } else if (k.matches(data, "tui.input.tab")) state.page++;
        else if (data === "\x1b[D") state.page--;
        else if (data === "n") {
          const s = state.sel[state.page]!;
          if (!state.answers[state.page] || (s < q!.options.length && (state.answers[state.page] as { option?: number }).option !== s)) state.answers[state.page] = { option: s };
          state.editing = "note";
        } else state.got.push(`unread:${data}`);
      },
    });
  };
  return { state, ui: ui as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext, factory, kb, finish: () => done({ kind: "completed", value: { kind: "submitted", answers: [] } }) };
}

const planArgs = {
  questions: [
    { id: "storage", header: "Storage", question: "Where are todos kept?", options: [{ label: "A file", description: "JSON" }, { label: "SQLite", description: "a db" }] },
    { id: "ui", header: "UI", question: "Which interface?", options: [{ label: "CLI", description: "" }, { label: "TUI", description: "" }] },
  ],
};

test("a pi-tui-kit questionnaire (plan_mode_question) is asked of clients, and their answers are given as keys to its dialog", async () => {
  const k = kitTerminal(planArgs.questions);
  const q = new Questions(() => {});
  q.install(k.ui, () => q);
  q.toolStarted("t1", "other_tool", planArgs, true);
  assert.deepEqual(q.list(), []);
  q.toolStarted("t1", "plan_mode_question", planArgs, true);
  const [qq] = q.list();
  assert.deepEqual([qq.kind, qq.title, qq.message, qq.answerable], [QuestionKind.QUESTIONNAIRE, "Where are todos kept?", "and 1 more question", true]);
  assert.deepEqual(qq.items.map((i) => [i.header, i.multiSelect, i.options.map((o) => o.label)]), [["Storage", false, ["A file", "SQLite"]], ["UI", false, ["CLI", "TUI"]]]);
  // Before the kit has drawn its dialog there is nothing to give keys to.
  assert.match(q.answer(answer(qq.id, replies({ options: [1] }, { text: "web" }))) ?? "", /has not shown that question yet/);
  const result = k.ui.custom(k.factory as never);
  await new Promise((r) => setImmediate(r));
  assert.equal(q.list().length, 1, "its dialog is the questionnaire, not asked again");
  assert.equal(q.answer(answer(qq.id, replies({ options: [0, 1] }, { text: "web" }))), "question 1 takes one option or your own answer");
  assert.equal(q.answer(answer(qq.id, replies({ text: "x".repeat(4001) }, { options: [0] }))), "an answer or note takes at most 4000 characters");
  const given = create(AnswerSchema, { requestId: "r", questionId: qq.id, note: "keep it small", value: replies({ options: [1], note: "one user" }, { text: "web" }) });
  assert.equal(q.answer(given), undefined);
  assert.deepEqual(await result, { kind: "completed", value: { kind: "submitted", answers: [{ option: 1, note: "one user" }, { custom: "web", note: "keep it small" }] } });
  assert.ok(!k.state.got.some((g) => g.startsWith("unread:")), `every key read: ${k.state.got}`);
  assert.deepEqual(q.list(), []);
  assert.equal(q.answer(given), "that question is no longer asked");
});

test("a pi-tui-kit questionnaire dismissed closes; one ended leaves; one of an unchecked kit is shown only", async () => {
  const k = kitTerminal(planArgs.questions);
  const q = new Questions(() => {});
  q.install(k.ui, () => q);
  q.toolStarted("t1", "plan_mode_question", planArgs, true);
  const first = k.ui.custom(k.factory as never);
  await new Promise((r) => setImmediate(r));
  assert.equal(q.answer(answer(q.list()[0].id, { case: "dismissed", value: true })), undefined);
  assert.deepEqual(await first, { kind: "completed", value: { kind: "closed", reason: "close" } });

  // The tool ended before an answer: no longer asked.
  q.toolStarted("t2", "plan_mode_question", planArgs, true);
  q.toolEnded("t2");
  assert.deepEqual(q.list(), []);

  q.toolStarted("t4", "plan_mode_question", planArgs, false);
  assert.deepEqual(q.list().map((x) => [x.kind, x.answerable, x.items.length]), [[QuestionKind.QUESTIONNAIRE, false, 2]]);
  assert.equal(q.answer(answer(q.list()[0].id, replies({ options: [0] }, { options: [0] }))), "that question can be answered only in pi's terminal");
  // A malformed call asks nothing.
  q.toolStarted("t6", "plan_mode_question", { questions: "no" }, true);
  assert.equal(q.list().length, 1);
});

test("the terminal's own key makes a pi-tui-kit questionnaire the terminal's; a dialog that does not finish is left to it", async () => {
  // pi hands the drawn dialog to its terminal, which gives it keys.
  let shown: { handleInput(d: string): void } | undefined;
  const k = kitTerminal(planArgs.questions);
  const ui = {
    ...(k.ui as unknown as Record<string, unknown>),
    custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (v: unknown) => void) => unknown) =>
      new Promise((resolve) => void Promise.resolve(factory({}, {}, k.kb, resolve)).then((d) => (shown = d as typeof shown))),
  } as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext;
  const q = new Questions(() => {});
  q.install(ui, () => q);
  q.toolStarted("t1", "plan_mode_question", planArgs, true);
  void ui.custom(k.factory as never);
  await new Promise((r) => setImmediate(r));
  shown!.handleInput("j");
  assert.equal(q.answer(answer(q.list()[0].id, replies({ options: [0] }, { options: [0] }))), "it is being answered in pi's terminal; answer it there");

  // Keys that do not finish it (a dialog that reads none): left to the terminal.
  const deaf = { ...(k.ui as unknown as Record<string, unknown>), custom: (factory: (...a: unknown[]) => unknown) => new Promise(() => void factory({}, {}, k.kb, () => {})) } as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext;
  const r = new Questions(() => {});
  r.install(deaf, () => r);
  r.toolStarted("t2", "plan_mode_question", planArgs, true);
  void deaf.custom((() => Promise.resolve({ handleInput() {} })) as never);
  await new Promise((res) => setImmediate(res));
  assert.equal(r.answer(answer(r.list()[0].id, replies({ options: [0] }, { options: [0] }))), "pi's dialog did not take the answer; answer it in pi's terminal");
  assert.equal(r.list()[0].answerable, false);
});

test("PiRC's keys: one action each, read as that action by the keybindings it hands the dialog", () => {
  const kb = { matches: (d: string, a: string) => d === "\r" && a === "tui.select.confirm", getKeys: () => ["enter"] };
  const keys = withKeys(kb) as typeof kb;
  assert.equal(keys.matches("\r", "tui.select.confirm"), true);
  assert.deepEqual(keys.getKeys(), ["enter"]);
  const ks = keysFor([{ options: [1, 2] }], [{ option: 1 }]);
  assert.equal(keys.matches(ks[0]!, "tui.select.down"), true);
  assert.equal(keys.matches(ks[0]!, "tui.select.confirm"), false);
  assert.equal(keys.matches(ks[1]!, "tui.select.confirm"), true);
  assert.equal(ks.length, 2, "one question: no review page");
});

test("pi-tui-kit's version is the one nearest the extension, as Node finds it", () => {
  const root = mkdtempSync(join(tmpdir(), "pirc-kit-"));
  const ext = join(root, "node_modules/@narumitw/pi-plan-mode/dist");
  mkdirSync(ext, { recursive: true });
  writeFileSync(join(ext, "index.ts"), "");
  assert.equal(kitVersion(join(ext, "index.ts")), "");
  mkdirSync(join(root, "node_modules/@narumitw/pi-tui-kit"), { recursive: true });
  writeFileSync(join(root, "node_modules/@narumitw/pi-tui-kit/package.json"), JSON.stringify({ name: "@narumitw/pi-tui-kit", version: "0.75.1" }));
  assert.equal(kitVersion(join(ext, "index.ts")), "0.75.1");
  assert.equal(kitVersion(join(root, "node_modules/@narumitw/pi-plan-mode")), "0.75.1");
  assert.equal(kitVersion(join(root, "missing.ts")), "");
});

const READY = ["\x1b[1mProposed plan ready. What next?\x1b[0m", "", "→ 1. Implement here", "  2. Start fresh and implement", "  3. Export plan…", "  4. Save for later", "  5. Stay in Plan mode", "  6. Discard plan and exit"];

test("a kit's menu known by what it draws: all its items in order, after its title", () => {
  assert.equal(kitMenu(READY.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "")))?.choices.length, 4);
  assert.equal(kitMenu(["Proposed plan ready. What next?", "Implement here", "Save for later"]), undefined);
  assert.equal(kitMenu(["Implement here", "Proposed plan ready. What next?"]), undefined);
  const keys = withKeys({ matches: () => false, getKeys: () => [] }) as { matches(d: string, a: string): boolean };
  const k = menuKeys(3);
  assert.deepEqual(k.map((x) => keys.matches(x, "tui.select.down")), [true, true, true, false]);
  assert.equal(keys.matches(k[3]!, "tui.select.confirm"), true);
});

test("plan mode's plan-ready menu, drawn by the kit, is asked as a select of its choices, given as keys; others stay waiting", async () => {
  const got: string[] = [];
  let picked: unknown;
  const kb = { matches: () => false, getKeys: () => [] as string[] };
  // A menu screen: a list that takes the whole view, reading keys as the kit's does.
  const menu = (lines: string[], whole = true) => (_t: unknown, _th: unknown, keys: unknown, done: (v: unknown) => void) => {
    const k = keys as typeof kb & { matches(d: string, a: string): boolean };
    let sel = 0;
    return Promise.resolve({
      capturesViewportInput: whole,
      render: () => lines,
      handleInput(d: string) {
        got.push(d);
        if (k.matches(d, "tui.select.down")) sel++;
        else if (k.matches(d, "tui.select.confirm")) done((picked = sel));
      },
    });
  };
  let shown: { handleInput(d: string): void } | undefined;
  const ui = {
    select: () => new Promise(() => {}),
    custom: (factory: (...a: unknown[]) => unknown) => new Promise((resolve) => void Promise.resolve(factory({}, {}, kb, resolve)).then((d) => (shown = d as typeof shown))),
  } as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext;
  const q = new Questions(() => {});
  q.install(ui, () => q);
  q.menusTested = true;
  const ready = ui.custom(menu(READY) as never);
  await new Promise((r) => setImmediate(r));
  const [m] = q.list();
  assert.deepEqual([m.kind, m.title, m.options, m.answerable], [QuestionKind.SELECT, "Proposed plan ready. What next?", ["Implement here", "Save for later", "Stay in Plan mode", "Discard plan and exit"], true]);
  assert.equal(q.answer(answer(m.id, { case: "option", value: 9 })), "a select is answered with one of its options");
  assert.equal(q.answer(answer(m.id, { case: "option", value: 2 })), undefined);
  assert.equal(await ready, 4, "Stay in Plan mode, the fifth item");
  assert.deepEqual(q.list(), []);

  // Touched in the terminal: answered there.
  void ui.custom(menu(READY) as never);
  await new Promise((r) => setImmediate(r));
  shown!.handleInput("x");
  assert.equal(q.answer(answer(q.list()[0].id, { case: "option", value: 0 })), "it is being answered in pi's terminal; answer it there");

  // Another dialog, or one not taking the whole view, is shown as waiting.
  const o = new Questions(() => {});
  o.install(ui, () => o);
  o.menusTested = true;
  void ui.custom(menu(["Something else", "a", "b"]) as never);
  void ui.custom(menu(READY, false) as never);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(o.list().map((x) => [x.kind, x.answerable]), [[QuestionKind.CUSTOM, false], [QuestionKind.CUSTOM, false]]);
  // Nor is any read when the kit is not a version checked.
  const n = new Questions(() => {});
  n.install(ui, () => n);
  void ui.custom(menu(READY) as never);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(n.list().map((x) => x.kind), [QuestionKind.CUSTOM]);
  void picked;
});

test("how each dialog went: a confirm its asker gave up on is withdrawn, an editor Escaped dismissed, a select run out expired, a drawn dialog cancelled dismissed", async () => {
  const q = new Questions(() => {});
  const id = () => q.list().at(-1)!.id;
  const stop = new AbortController();
  const confirm = q.ask({ kind: QuestionKind.CONFIRM, title: "Sure?" }, { signal: stop.signal }, (o) => new Promise<boolean>((res) => o.signal?.addEventListener("abort", () => res(false))));
  const a = id();
  stop.abort();
  await confirm;
  const editor = q.show({ kind: QuestionKind.EDITOR, title: "Write" }, async () => undefined);
  const b = id();
  await editor;
  const select = q.ask({ kind: QuestionKind.SELECT, title: "Which?", options: ["x"] }, { timeout: 30 }, () => new Promise<undefined>((res) => setTimeout(() => res(undefined), 40)));
  const c = id();
  await select;
  const drawn = q.custom(() => ({}) as never, async () => ({ cancelled: true }));
  const d = id();
  await drawn;
  assert.deepEqual([q.ended(a), q.ended(b), q.ended(c), q.ended(d)], ["withdrawn", "dismissed", "expired", "dismissed"]);
});
