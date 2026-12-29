// The terminal an Antigravity CLI conversation runs in, as model.ts types
// into it: the pane its environment names, reached as pane.ts reaches one.
import { onPath } from "../launch.ts";
import type { Opened } from "../launching.ts";
import type { Pane } from "../pane.ts";
import { herdrPane, run as runCmd } from "../place.ts";
import { rexBin, rexHere } from "../rex.ts";
import type { Terminal } from "./model.ts";

// The pane the CLI runs in, by what its environment says, as place.ts
// finds a terminal's place: a Rex block first (only when the CLI runs under
// it), then herdr's pane, then tmux's.
export async function openedOf(env: NodeJS.ProcessEnv, pid: number): Promise<Opened | undefined> {
  const rex = await rexHere(env, runCmd, undefined, pid).catch(() => undefined);
  const bin = rexBin(env);
  if (rex && bin) return { kind: "rex", rex: bin, server: rex.server, block: rex.block, env };
  const h = herdrPane(env);
  if (h) return { kind: "herdr", socket: h.socket, pane: h.paneId };
  const tmux = onPath("tmux", env.PATH ?? "");
  const socket = env.TMUX?.split(",")[0];
  if (tmux && socket && env.TMUX_PANE) return { kind: "tmux", tmux, server: ["-S", socket], pane: env.TMUX_PANE, env };
  return undefined;
}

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
      if (k === "escape" || k === "enter") return p.key(k);
      throw new Error(`no such key: ${k}`);
    },
  };
}
