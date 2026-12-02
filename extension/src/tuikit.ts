// The questionnaires extensions draw with @narumitw/pi-tui-kit (its
// runQuestionnaire), as pi-plan-mode's plan_mode_question does: asked of
// clients too, and answered from there (questions.ts, docs/design.md,
// section 8). The kit announces nothing: PiRC knows the tools that use it
// by name and takes the questions from the tool call's arguments.
//
// A client's answers are given as the person would give them in pi's
// terminal: as keys to the kit's dialog, which PiRC passes on (pi's
// custom() hands the dialog what pi gives it). Closing the dialog from
// outside would not do: the kit takes that as abandoned. The keys are
// PiRC's own, which the keybindings PiRC hands the dialog read as the
// actions they stand for, whatever keys the person has set. They assume
// the dialog as it opens, so once a key has come from the terminal the
// questionnaire is answered there alone. The dialog's ways are the kit's
// internals: only the versions checked are answered, any other is shown
// only.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const KIT = "@narumitw/pi-tui-kit";
// The versions PiRC answers (checked against 0.75.0 and 0.75.1).
export const KIT_TESTED = /^0\.75\./;

// The tools that ask through the kit: how to read their questions.
export interface KitQuestion {
  header: string;
  question: string;
  options: { label: string; description: string }[];
}
export interface KitTool {
  questions(args: unknown): KitQuestion[] | undefined;
  // The longest answer or note in the person's own words it takes.
  textMax: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === "string" ? v : "");

export const KIT_TOOLS: Record<string, KitTool> = {
  // pi-plan-mode: 1-3 questions of 2-4 options, one chosen each, or the
  // person's own words, with a note each (its question-tool.ts).
  plan_mode_question: {
    questions(args) {
      if (!isRecord(args) || !Array.isArray(args.questions)) return undefined;
      return args.questions.filter(isRecord).map((q) => ({
        header: str(q.header),
        question: str(q.question),
        options: (Array.isArray(q.options) ? q.options : []).filter(isRecord).map((o) => ({ label: str(o.label), description: str(o.description) })),
      }));
    },
    textMax: 4000,
  },
};

// The kit's version as the extension at path (its file or folder) loads
// it, or "": the nearest node_modules/@narumitw/pi-tui-kit above it, as
// Node finds a package (the kit exports nothing require() could resolve).
export function kitVersion(path: string): string {
  try {
    let dir = statSync(path).isDirectory() ? path : dirname(path);
    for (;;) {
      const pkg = join(dir, "node_modules", KIT, "package.json");
      if (existsSync(pkg)) {
        const p = JSON.parse(readFileSync(pkg, "utf8")) as { name?: string; version?: string };
        return p.name === KIT ? str(p.version) : "";
      }
      const up = dirname(dir);
      if (up === dir) return "";
      dir = up;
    }
  } catch {
    return "";
  }
}

// The keys PiRC gives the dialog: one action each, as pi's keybindings
// name them, in a private-use character no terminal sends.
const MARK = "\u{F8FF}pirc:";
type Action = "tui.select.down" | "tui.select.confirm" | "tui.input.submit" | "tui.input.tab";
const key = (a: Action) => MARK + a;
const CLOSE = "\x03"; // ctrl+c, which the dialog takes as Close
const LEFT = "\x1b[D"; // a page back
const NOTE = "n"; // a note on the option chosen, unless n is bound
const paste = (text: string) => `\x1b[200~${text}\x1b[201~`;

interface Keybindings {
  matches(data: string, action: string): boolean;
  getKeys(action: string): string[];
}

// pi's keybindings, reading PiRC's keys as their actions too.
export function withKeys(kb: unknown): unknown {
  if (!isRecord(kb) || typeof kb.matches !== "function") return kb;
  return new Proxy(kb, {
    get(target, prop, receiver) {
      if (prop === "matches") {
        return (data: string, action: string) => (typeof data === "string" && data.startsWith(MARK) ? data === MARK + action : (target as unknown as Keybindings).matches(data, action));
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

// Whether n opens a note: the dialog takes it only when no action of its
// is bound to n.
export function noteKey(kb: unknown): boolean {
  try {
    const k = kb as Keybindings;
    return !["tui.select.cancel", "tui.select.up", "tui.select.down", "tui.select.confirm", "tui.input.tab"].some((a) => k.getKeys(a).includes(NOTE));
  } catch {
    return false;
  }
}

// One reply: the option (zero-based) or the person's own words, and a note.
export interface KitReply {
  option?: number;
  text?: string;
  note?: string;
}

// The keys that give replies, one per question (options counted from
// their number, the own-words row after them), to the dialog as it
// opens: on page one, the first option of each selected.
export function keysFor(questions: { options: unknown[] }[], replies: KitReply[]): string[] {
  const keys: string[] = [];
  const review = questions.length > 1;
  for (const [i, r] of replies.entries()) {
    const n = questions[i]!.options.length;
    const at = r.option ?? n;
    for (let j = 0; j < at; j++) keys.push(key("tui.select.down"));
    if (r.option !== undefined) {
      // A note first, on the option it opens with: the option then
      // chosen keeps it.
      if (r.note) keys.push(NOTE, paste(r.note), key("tui.input.submit"));
      keys.push(key("tui.select.confirm"));
    } else {
      keys.push(key("tui.select.confirm"), paste(r.text ?? ""), key("tui.input.submit"));
      // Answered, the dialog is on the next page: back for the note, then on.
      if (r.note) keys.push(LEFT, NOTE, paste(r.note), key("tui.input.submit"), key("tui.input.tab"));
    }
  }
  if (review) keys.push(key("tui.select.confirm"));
  return keys;
}

export const closeKeys = () => [CLOSE];

// Menus the kit draws (its runMenu) that PiRC knows by what they draw,
// asked of clients as a select of the choices that act at once: the others
// open screens of their own, answered in the terminal.
export interface KitMenu {
  title: string;
  // Every item, in order, as drawn: all must be there for the menu to be
  // taken for this one.
  items: string[];
  // The choices offered to clients, by their place among items.
  choices: number[];
}

export const KIT_MENUS: KitMenu[] = [
  // pi-plan-mode's, once a plan is complete (its interactive-ui.ts,
  // showReadyPlanMenu).
  {
    title: "Proposed plan ready. What next?",
    items: ["Implement here", "Start fresh and implement", "Export plan…", "Save for later", "Stay in Plan mode", "Discard plan and exit"],
    choices: [0, 3, 4, 5],
  },
];

// The known menu a dialog's drawn lines (escape sequences out) show, if
// any: its title, and each of its items in order.
export function kitMenu(lines: string[]): KitMenu | undefined {
  const text = lines.join("\n");
  return KIT_MENUS.find((m) => {
    let at = text.indexOf(m.title);
    if (at < 0) return false;
    for (const item of m.items) {
      at = text.indexOf(item, at);
      if (at < 0) return false;
      at += item.length;
    }
    return true;
  });
}

// The keys that choose an item of a menu as it opens, on its first item.
export function menuKeys(index: number): string[] {
  return [...Array.from({ length: index }, () => key("tui.select.down")), key("tui.select.confirm")];
}
