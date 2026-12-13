// What the user wrote, as shown in their bubble: as typed, but for code.
// A fenced block (a line of three or more backticks, its info string after
// them, to a line of at least as many, or to the end) and inline code (a
// run of backticks to the next run of as many) are code; every other mark
// stays as written, since the agent reads the text as it is. The app's
// user_text.dart parses the same way.

export type UserPart =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "block"; text: string; lang?: string; meta?: string };

const OPEN = /^ {0,3}(`{3,})([^`]*)$/;

export function userParts(text: string): UserPart[] {
  const out: UserPart[] = [];
  const lines = text.split("\n");
  let prose: string[] = [];
  const flush = (beforeBlock: boolean) => {
    let s = prose.join("\n");
    prose = [];
    // A block stands apart: the line breaks beside it are its edges.
    if (out.at(-1)?.kind === "block") s = s.replace(/^\n+/, "");
    if (beforeBlock) s = s.replace(/\n+$/, "");
    if (s) out.push(...inline(s));
  };
  for (let i = 0; i < lines.length; i++) {
    const open = OPEN.exec(lines[i]);
    if (!open) {
      prose.push(lines[i]);
      continue;
    }
    flush(true);
    const close = new RegExp(`^ {0,3}\`{${open[1].length},}\\s*$`);
    const code: string[] = [];
    for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i]);
    const info = open[2].trim();
    const sp = info.search(/\s/);
    const lang = sp < 0 ? info : info.slice(0, sp);
    const meta = sp < 0 ? "" : info.slice(sp + 1).trim();
    out.push({ kind: "block", text: code.join("\n").replace(/\r$/, ""), ...(lang ? { lang } : {}), ...(meta ? { meta } : {}) });
  }
  if (prose.length) flush(false);
  return out;
}

// Inline code in a stretch of text: a run of backticks closed by the next
// run of exactly as many; one space just inside each end, both there, is
// not the code's. A run with no partner is text.
function inline(s: string): UserPart[] {
  const out: UserPart[] = [];
  let text = "";
  let i = 0;
  while (i < s.length) {
    if (s[i] !== "`") {
      text += s[i++];
      continue;
    }
    let n = 0;
    while (s[i + n] === "`") n++;
    const close = closing(s, i + n, n);
    if (close < 0) {
      text += s.slice(i, i + n);
      i += n;
      continue;
    }
    let code = s.slice(i + n, close);
    if (code.length > 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim()) code = code.slice(1, -1);
    if (text) out.push({ kind: "text", text });
    text = "";
    out.push({ kind: "code", text: code });
    i = close + n;
  }
  if (text) out.push({ kind: "text", text });
  return out;
}

function closing(s: string, from: number, n: number): number {
  for (let i = from; i < s.length;) {
    if (s[i] !== "`") {
      i++;
      continue;
    }
    let m = 0;
    while (s[i + m] === "`") m++;
    if (m === n) return i;
    i += m;
  }
  return -1;
}
