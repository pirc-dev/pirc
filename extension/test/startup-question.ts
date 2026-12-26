// A pi extension for the end-to-end tests and the demo: a question in the
// terminal before PiRC connects, as an agent asks one at startup (Claude
// Code's "trust this folder"). In a pi that PiRC launched (PIRC_LAUNCH
// set) on a terminal, it holds pi's start until answered: the arrows or a
// number choose, Enter confirms, Escape or "No" exits. Nothing runs
// meanwhile, so the session does not announce itself until then.
import { readSync, writeSync } from "node:fs";

const OPTIONS = ["Yes, go on", "No, exit"];

function ask(): number {
  let at = 0;
  const draw = () => {
    const lines = ["", " Do you trust this folder?", "", ` ${process.cwd()}`, "", ...OPTIONS.map((o, i) => ` ${i === at ? "❯" : " "} ${i + 1}. ${o}`), "", " Enter to confirm · Esc to exit", ""];
    writeSync(1, `\x1b[2J\x1b[H${lines.join("\r\n")}`);
  };
  process.stdin.setRawMode(true);
  const buf = Buffer.alloc(16);
  draw();
  for (;;) {
    let n: number;
    try {
      n = readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EAGAIN") continue;
      throw e;
    }
    // Each key of what came: an escape sequence, or one character.
    let input = buf.subarray(0, n).toString("latin1");
    let done = false;
    while (input && !done) {
      const seq = /^\x1b[[O][A-D]/.exec(input)?.[0];
      const k = seq ?? input[0]!;
      input = input.slice(k.length);
      if (k === "\x1b[A" || k === "\x1bOA") at = (at + OPTIONS.length - 1) % OPTIONS.length;
      else if (k === "\x1b[B" || k === "\x1bOB") at = (at + 1) % OPTIONS.length;
      else if (/^[1-9]$/.test(k) && Number(k) <= OPTIONS.length) at = Number(k) - 1;
      else if (k === "\r" || k === "\n") done = true;
      else if (k === "\x1b" || k === "\x03") {
        at = OPTIONS.length - 1;
        done = true;
      }
    }
    if (done) break;
    draw();
  }
  process.stdin.setRawMode(false);
  writeSync(1, "\x1b[2J\x1b[H");
  return at;
}

export default function (): void {
  if (!process.env.PIRC_LAUNCH || !process.stdin.isTTY) return;
  if (ask() !== 0) process.exit(1);
}
