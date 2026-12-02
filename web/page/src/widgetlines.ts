// Another extension's widget, which arrives as the lines pi's terminal would
// draw (session.proto, Widget), read for showing: its first line a heading
// when the lines under it are a tree ("● Todos (1/4)" over "├─ ✓ …"), as
// rpiv-todo and pi-subagents draw theirs; each line's tree drawing, its
// status sign and any closing "(…)" set apart, so that they can be drawn in
// the status colours the terminal gives them. Signs the terminal draws in
// one colour, in the same tone here: done ✓, working ◐ and the spinner's
// braille, waiting ○, active ●, failed ✗. The apps read them alike
// (widget_lines.dart).

export type Tone = "tree" | "done" | "work" | "idle" | "accent" | "block" | "dim" | "text";
export type Span = { text: string; tone: Tone };
export type WidgetLine = { spans: Span[]; done: boolean };
export type ReadWidget = { heading?: WidgetLine; lines: WidgetLine[] };

const TREE = /^[\s│├└┌┬┴┼─╭╰╮╯┃┣┗━]+/;
const SIGN = /^([✓✔☑]|[◐◑◒◓]|[⠀-⣿]|[○◦☐]|[●◉]|[✗✘✕]|⎿)(\s|$)/u;

function toneOf(sign: string): Tone {
  if (/[✓✔☑]/.test(sign)) return "done";
  if (/[◐◑◒◓]/.test(sign) || /[⠀-⣿]/u.test(sign)) return "work";
  if (/[○◦☐]/.test(sign)) return "idle";
  if (/[●◉]/.test(sign)) return "accent";
  if (/[✗✘✕]/.test(sign)) return "block";
  return "tree";
}

export function readLine(line: string): WidgetLine {
  const spans: Span[] = [];
  let rest = line;
  const tree = TREE.exec(rest);
  if (tree && tree[0].trim()) {
    spans.push({ text: tree[0], tone: "tree" });
    rest = rest.slice(tree[0].length);
  } else if (tree) {
    spans.push({ text: tree[0], tone: "text" });
    rest = rest.slice(tree[0].length);
  }
  let done = false;
  const sign = SIGN.exec(rest);
  if (sign) {
    const tone = toneOf(sign[1]);
    done = tone === "done";
    spans.push({ text: sign[1], tone });
    rest = rest.slice(sign[1].length);
  }
  // A closing aside, such as what a task is doing now: dimmed, as drawn.
  const aside = /\s\([^()]*\)$/.exec(rest);
  const body = aside ? rest.slice(0, aside.index) : rest;
  if (body) spans.push({ text: body, tone: done ? "dim" : "text" });
  if (aside) spans.push({ text: aside[0], tone: "dim" });
  return { spans, done };
}

// The heading is the first line when every other line hangs from a tree or
// is set in under it.
// Blank lines at either end, a spacer drawn for the terminal, go.
export function readWidget(all: string[]): ReadWidget {
  let a = 0;
  let b = all.length;
  while (a < b && !all[a].trim()) a++;
  while (b > a && !all[b - 1].trim()) b--;
  const lines = all.slice(a, b);
  const read = lines.map(readLine);
  const tree = lines.length > 1 && lines.slice(1).every((l) => !l.trim() || /^(\s+\S|\s*[│├└╰┣┗⎿])/.test(l));
  return tree ? { heading: read[0], lines: read.slice(1) } : { lines: read };
}

// The heading said in words, for a folded widget's label.
export const plain = (l: WidgetLine) => l.spans.map((s) => s.text).join("").trim();
