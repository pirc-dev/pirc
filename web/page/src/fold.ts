// A long message from another extension, folded to its start: a
// background agent's result can run to pages, and ends with what it tells
// the model. Its first lines, up to HEAD of them and never inside a code
// block, then how many more; the whole when it is short. The apps fold
// alike (chat_screen.dart, foldText).

export const HEAD = 6;
const LONG_LINES = 10;
const LONG_CHARS = 700;

export function foldText(text: string): { head: string; more: number } | undefined {
  const lines = text.trim().split("\n");
  if (lines.length <= LONG_LINES && text.length <= LONG_CHARS) return undefined;
  let end = 0;
  let fenced = false;
  let chars = 0;
  for (let i = 0; i < Math.min(lines.length, HEAD); i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) fenced = !fenced;
    chars += lines[i].length;
    if (!fenced) end = i + 1;
    if (chars > LONG_CHARS / 2 && !fenced) break;
  }
  if (end === 0) end = 1;
  // Not ending on a blank line or a heading alone.
  while (end > 1 && (!lines[end - 1].trim() || /^#{1,6}\s/.test(lines[end - 1]))) end--;
  const more = lines.slice(end).filter((l) => l.trim()).length;
  return more > 0 ? { head: lines.slice(0, end).join("\n"), more } : undefined;
}
