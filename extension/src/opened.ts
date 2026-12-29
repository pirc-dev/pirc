// The pane a program runs in, by what its environment says, as place.ts
// finds a terminal's place: a Rex block first (only when the program runs
// under it), then herdr's pane, then tmux's.
import { onPath } from "./launch.ts";
import type { Opened } from "./launching.ts";
import { herdrPane, run as runCmd } from "./place.ts";
import { rexBin, rexHere } from "./rex.ts";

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
