// pi's /mcp manager (its extensions/mcp/ui.js, McpManagerView), asked of
// clients screen by screen (src/questions.ts, mcpScreens). The view here
// does what pi's does with what PiRC reads: a frame of Text children, a
// SelectList taking a menu's keys, a status screen without one.
import assert from "node:assert/strict";
import { test } from "node:test";

import { create } from "@bufbuild/protobuf";

import { AnswerSchema, QuestionKind, type Answer } from "@pirc/protocol";

import { Questions } from "../src/questions.ts";

class Text {
  constructor(readonly text: string) {}
}
class Spacer {}
type Item = { value: string; label: string; description?: string };
class SelectList {
  onSelect?: (i: Item) => void;
  onCancel?: () => void;
  constructor(readonly items: Item[]) {}
}

const frame = (title: string, body: unknown[], footer?: string) => ({
  children: [new Spacer(), new Text(`\x1b[1m${title}\x1b[0m`), ...body, ...(footer ? [new Spacer(), new Text(footer)] : []), new Spacer()],
});

class View {
  content: { children: unknown[] } = frame("MCP servers", [new Text("Loading…")]);
  inputHandler: unknown;
  setContent(content: { children: unknown[] }, handler?: unknown) {
    this.content = content;
    this.inputHandler = handler;
  }
  menu(build: () => { title: string; items: Item[]; details?: string }, subscribe?: (f: () => void) => () => void): Promise<string | undefined> {
    return new Promise((resolve) => {
      const render = () => {
        const m = build();
        const list = new SelectList(m.items);
        list.onSelect = (i) => resolve(i.value);
        list.onCancel = () => resolve(undefined);
        this.setContent(frame(m.title, [...(m.details ? [new Text(m.details)] : []), new Spacer(), list], "enter manage • esc close"), list);
      };
      render();
      subscribe?.(render);
    });
  }
  status(title: string, message: string) {
    this.setContent(frame(title, [new Spacer(), new Text(message)]));
  }
  redirectUrl() {}
  render() {
    return [];
  }
}

const answer = (questionId: string, value: Answer["value"]) => create(AnswerSchema, { requestId: "r", questionId, value });

test("pi's /mcp manager: each menu is a select a client answers, its other screens are shown, and Escape closes it", async () => {
  let rebuild = () => {};
  let state = "connecting";
  const servers = () => ({ title: "MCP servers", items: [{ value: "browser", label: "browser", description: `${state} · 25 tools` }, { value: "search", label: "search" }] });
  const actions: string[] = [];
  // pi's manage(): the servers, then a server's actions, until closed.
  const manage = async (ui: View) => {
    for (;;) {
      const name = await ui.menu(servers, (f) => ((rebuild = f), () => {}));
      if (!name) return;
      const action = await ui.menu(() => ({ title: name, details: "connected", items: [{ value: "reconnect", label: "Reconnect" }] }));
      if (!action) continue;
      ui.status(name, "Reconnecting…");
      actions.push(`${action} ${name}`);
    }
  };
  // pi's custom(): the factory makes the view, which starts manage() at once.
  const ui = {
    custom: (factory: (tui: unknown, theme: unknown, kb: unknown, done: (r: unknown) => void) => unknown) =>
      new Promise((resolve) => {
        void factory({}, {}, {}, resolve);
      }),
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    editor: () => Promise.resolve(undefined),
    notify: () => {},
  } as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext;
  const q = new Questions(() => {});
  q.install(ui, () => q);
  q.mcpTested = true;
  const closed = ui.custom(((_t: unknown, _th: unknown, _k: unknown, done: (r: unknown) => void) => {
    const v = new View();
    void manage(v).then(() => done(undefined));
    return v;
  }) as never);

  let [s] = q.list();
  assert.deepEqual([s.kind, s.title, s.options, s.answerable], [QuestionKind.SELECT, "MCP servers", ["browser: connecting · 25 tools", "search"], true]);
  // Rebuilt as a server connects: the same question, its words new.
  state = "connected";
  rebuild();
  const old = s.id;
  [s] = q.list();
  assert.equal(s.id, old);
  assert.deepEqual(s.options, ["browser: connected · 25 tools", "search"]);
  assert.equal(q.answer(answer(s.id, { case: "option", value: 2 })), "a select is answered with one of its options");
  assert.equal(q.answer(answer(s.id, { case: "option", value: 0 })), undefined);
  await Promise.resolve();

  [s] = q.list();
  assert.deepEqual([s.kind, s.title, s.message, s.options], [QuestionKind.SELECT, "browser", "connected", ["Reconnect"]]);
  assert.equal(q.ended(old), "client");
  const menu = s.id;
  assert.equal(q.answer(answer(s.id, { case: "option", value: 0 })), undefined);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(q.ended(menu), "client");
  assert.deepEqual(actions, ["reconnect browser"]);

  // Back at the servers; Escape from a client closes the manager.
  [s] = q.list();
  assert.equal(s.title, "MCP servers");
  assert.equal(q.answer(answer(s.id, { case: "dismissed", value: true })), undefined);
  await closed;
  assert.deepEqual(q.list(), []);
  assert.equal(q.ended(s.id), "client");
});

test("on a pi version not checked, /mcp's manager is shown as waiting on the terminal", () => {
  const ui = {
    custom: (factory: (...a: unknown[]) => unknown) => new Promise(() => void factory({}, {}, {}, () => {})),
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
    input: () => Promise.resolve(undefined),
    editor: () => Promise.resolve(undefined),
    notify: () => {},
  } as unknown as import("@earendil-works/pi-coding-agent").ExtensionUIContext;
  const q = new Questions(() => {});
  q.install(ui, () => q);
  void ui.custom((() => {
    const v = new View();
    void v.menu(() => ({ title: "MCP servers", items: [{ value: "a", label: "a" }] }));
    return v;
  }) as never);
  const [s] = q.list();
  assert.deepEqual([s.kind, s.answerable], [QuestionKind.CUSTOM, false]);
});
