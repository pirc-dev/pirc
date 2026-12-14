// What a search matched, marked in the text shown: the characters at a
// match's positions (offset into the searched text, of which this text is a
// part), bold and underlined, on a tint.
export function Marked(p: { text: string; offset: number; positions: Set<number> }) {
  const parts: React.ReactNode[] = [];
  let run = "";
  let on = false;
  const flush = (k: number) => {
    if (run) parts.push(on ? <b key={k} className="decoration-2 underline-offset-[3px] rounded-[3px] bg-accent-soft font-semibold text-accent no-underline decoration-brand">{run}</b> : run);
    run = "";
  };
  // Positions count UTF-16 units, as the search's indexOf does.
  let i = 0;
  for (const c of p.text) {
    const hit = p.positions.has(p.offset + i);
    if (hit !== on) {
      flush(i);
      on = hit;
    }
    run += c;
    i += c.length;
  }
  flush(p.text.length);
  return <>{parts}</>;
}
