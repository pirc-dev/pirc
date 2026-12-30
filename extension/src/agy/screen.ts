// What the Antigravity CLI's terminal shows, read as text (pane.ts): the
// choices of the prompt it waits on, whether a turn runs, and whether the
// person has started typing. The CLI's terminal is the only place its
// choices are listed; each is answered there by its number.

/** A choice the terminal offers, by the number that picks it. */
export interface Choice {
  key: string;
  label: string;
  /** In a list that takes several ("[x] pear"): whether it is ticked. */
  ticked?: boolean;
}

const CHOICE = /^\s*(?:[>❯›▸]\s*)?([1-9])\.\s+(.+?)\s*$/;

/**
 * The choices of the prompt at the end of the screen: the last run of
 * numbered lines counting up from 1, below which only the prompt's own hint
 * lines follow, not the input line. None when the screen ends otherwise.
 */
export function choices(screen: string): Choice[] {
  const lines = screen.split("\n");
  let end = lines.length;
  // The hints under the choices ("↑/↓ Navigate", "esc to cancel", the status line).
  while (end > 0 && !CHOICE.test(lines[end - 1]!)) {
    end--;
    // Below a prompt's choices are its hints, never the input line: a
    // numbered list above the input line is a reply's.
    if (lines.length - end > 6 || /^─{20,}/.test(lines[end]!)) return [];
  }
  const out: Choice[] = [];
  for (let i = end - 1; i >= 0; i--) {
    const m = CHOICE.exec(lines[i]!);
    if (!m) break;
    const box = /^\[( |x|X)\]\s+(.*)$/.exec(m[2]!);
    out.unshift(box ? { key: m[1]!, label: box[2]!, ticked: box[1] !== " " } : { key: m[1]!, label: m[2]! });
  }
  // A list counts up from 1 without a gap.
  return out.every((c, i) => c.key === String(i + 1)) ? out : [];
}

/** Whether the footer says a turn is running ("esc to cancel"), idle ("? for shortcuts"), or neither is seen. */
export function footer(screen: string): "working" | "idle" | undefined {
  const tail = screen.split("\n").slice(-3).join("\n");
  if (/esc to cancel/.test(tail)) return "working";
  if (/\? for shortcuts/.test(tail)) return "idle";
  return undefined;
}

/**
 * The model the footer names, as "Gemini Neon · high" for the model named
 * "Gemini Neon (High)": the one of [names] it shows, or undefined.
 */
export function footerModel(screen: string, names: string[]): string | undefined {
  const last = screen.split("\n").filter((l) => l.trim()).at(-1)?.toLowerCase() ?? "";
  const parts = last.split(/\s+·\s+|\s{2,}/).map((p) => p.trim());
  for (const name of names) {
    const m = /^(.*?) \(([^)]+)\)$/.exec(name);
    const [base, level] = m ? [m[1]!.toLowerCase(), m[2]!.toLowerCase()] : [name.toLowerCase(), undefined];
    const i = parts.indexOf(base);
    if (i >= 0 && (level === undefined ? parts[i + 1] === undefined || !/^(minimal|low|medium|high|xhigh)$/.test(parts[i + 1]!) : parts[i + 1] === level)) return name;
  }
  return undefined;
}

/**
 * Whether the input line is empty: what the person typed there and has not
 * sent would run together with anything typed from elsewhere. The input
 * line is the last line starting with ">" between the two rules above the
 * footer.
 */
export function inputEmpty(screen: string): boolean | undefined {
  const lines = screen.split("\n");
  const rules = lines.map((l, i) => (/^─{20,}/.test(l) ? i : -1)).filter((i) => i >= 0);
  if (rules.length < 2) return undefined;
  const a = rules[rules.length - 2]!;
  const b = rules[rules.length - 1]!;
  const box = lines.slice(a + 1, b);
  if (!box.length || !/^>/.test(box[0]!)) return undefined;
  const typed = box.map((l, i) => (i === 0 ? l.replace(/^>\s?/, "") : l)).join("").trim();
  // The placeholder the CLI shows in an empty line, in its words.
  return typed === "" || /^[\w-]+ mode: .*\(shift\+tab to cycle\)$/.test(typed);
}

/** The CLI's modes, in the order Shift+Tab steps through them. */
export const MODES = ["auto", "plan", "default", "accept-edits"] as const;
export type Mode = (typeof MODES)[number];

/**
 * The mode the idle footer names ("? for shortcuts  plan · Gemini Neon ·
 * low"): the default mode is named by none. Undefined when the footer is
 * not the idle one, or names nothing (as before a new conversation's first
 * reply).
 */
export function footerMode(screen: string): Mode | undefined {
  const last = screen.split("\n").filter((l) => l.trim()).at(-1) ?? "";
  if (!/\? for shortcuts/.test(last)) return undefined;
  const parts = last.replace(/^.*?\? for shortcuts/, "").split(/\s+·\s+|\s{2,}/).map((p) => p.trim()).filter(Boolean);
  // A footer that names no model either says nothing of the mode.
  if (!parts.length) return undefined;
  const named = MODES.find((m) => m !== "default" && parts[0] === m);
  return named ?? "default";
}
