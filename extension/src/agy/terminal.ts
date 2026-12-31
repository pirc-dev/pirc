// The terminal an Antigravity CLI conversation runs in, as model.ts types
// into it: the pane its environment names, reached as pane.ts reaches one.
export { openedOf } from "../opened.ts";
import type { Pane } from "../pane.ts";
import type { Terminal } from "./model.ts";

// The CLI's terminal as model.ts types into it.
export function terminalOf(p: Pane): Terminal {
  return {
    async screen() {
      return (await p.read())?.screen;
    },
    async type(text, now) {
      // As one paste, so that a newline in it is text, not Enter.
      await p.text(text.includes("\n") ? `\x1b[200~${text}\x1b[201~` : text, false);
      await new Promise((r) => setTimeout(r, 80));
      // Alt+M, as a terminal sends it: ESC, then the letter.
      if (now) await p.text("\x1bm", false);
      else await p.key("enter");
    },
    async key(k) {
      if (/^[0-9]$/.test(k)) return p.text(k, false);
      if (k === "escape" || k === "enter" || k === "up" || k === "down") return p.key(k);
      if (k === "k") return p.text("k", false);
      // Ctrl+U: the input emptied.
      if (k === "clear") return p.text("\x15", false);
      // Shift+Tab, as a terminal sends it.
      if (k === "btab") return p.text("\x1b[Z", false);
      throw new Error(`no such key: ${k}`);
    },
  };
}
