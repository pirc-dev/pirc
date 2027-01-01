// A question an agent shows in its terminal at startup, read from the
// pane's screen (PendingLaunch.screen): a menu of numbered choices with one
// marked as selected, under the paragraph that asks it. Only a screen of
// that shape is read; any other stays a terminal to answer by hand. The
// screen is a program's output, untrusted: what comes out is plain text,
// shown as text.

export interface Choice {
  // Its words, and what its last parenthesis said ("Hooks won't run").
  label: string;
  note: string;
}

export interface Asked {
  // The paragraph above the menu: its first line, and the rest.
  title: string;
  text: string;
  choices: Choice[];
  // The choice the menu has selected now.
  selected: number;
}

// "› 2. Trust all and continue": a marker where selected, a number, words.
const CHOICE = /^\s*([›❯>▶▸➤→*]\s*)?(\d{1,2})[.)]\s+(\S.*?)\s*$/;

/** The question a screen asks, if it shows a numbered menu with one choice selected. */
export function askedOf(screen: string): Asked | undefined {
  const lines = screen.split("\n");
  // The last run of choice lines numbered 1, 2, 3… in a row.
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (CHOICE.test(lines[i])) {
      end = i;
      break;
    }
  }
  if (end < 0) return undefined;
  let start = end;
  while (start > 0 && CHOICE.test(lines[start - 1])) start--;
  const found = lines.slice(start, end + 1).map((l) => CHOICE.exec(l)!);
  if (found.length < 2 || found.some((m, i) => Number(m[2]) !== i + 1)) return undefined;
  const marked = found.flatMap((m, i) => (m[1] ? [i] : []));
  if (marked.length !== 1) return undefined;
  const choices = found.map((m) => {
    const words = m[3];
    const paren = /^(.*\S)\s+\(([^()]+)\)$/.exec(words);
    return paren ? { label: paren[1], note: paren[2].charAt(0).toUpperCase() + paren[2].slice(1) } : { label: words, note: "" };
  });
  // The paragraph above the menu; and the one above that too when it ends
  // in a question, as "Do you trust this folder?" over the folder's path.
  let i = start - 1;
  const paragraph = (): string[] => {
    while (i >= 0 && !lines[i].trim()) i--;
    const para: string[] = [];
    while (i >= 0 && lines[i].trim()) para.unshift(lines[i--].trim());
    return para;
  };
  const near = paragraph();
  const above = paragraph();
  const para = above.length && above[above.length - 1].endsWith("?") ? [...above, ...near] : near;
  return { title: para[0] ?? "", text: para.slice(1).join(" "), choices, selected: marked[0] };
}

/** AnswerLaunch keys that take a menu from its selected choice to `to`, then Enter: Up 3, Down 4, Enter 1. */
export function keysFor(asked: Asked, to: number): number[] {
  const d = to - asked.selected;
  return [...Array<number>(Math.abs(d)).fill(d > 0 ? 4 : 3), 1];
}
