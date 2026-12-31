// The pane a program runs in, by what its environment says, as place.ts
// finds a terminal's place: the nearest program first (terminals/index.ts).
import type { Opened } from "./launching.ts";
import { nearestFirst } from "./terminals/index.ts";

export async function openedOf(env: NodeJS.ProcessEnv, pid: number): Promise<Opened | undefined> {
  for (const t of nearestFirst()) {
    const o = await t.openedOf(env, pid);
    if (o) return o;
  }
  return undefined;
}
