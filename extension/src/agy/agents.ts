// The Antigravity CLI's subagents and background commands: what its
// invoke_subagent call says of each subagent (the conversation it runs in,
// its role and type), and the panels where one still at work is stopped
// with "k": /agents ("k Kill Active Subagent") and /tasks ("k Kill Task").
//
// The panel lists each prompt's subagents under it:
//
//   ▾ Use invoke_subagent: have a subagent run the shell...  (1 running, 0 done)
//   >   |_ * Agent(self: Shell Runner) · Gemini Neon  Waiting for 1 background task · 18s
//   ▸ Use the invoke_subagent tool to have a subagent co...  (1 done)
//
// one that ended says so with how long it worked ("Done · worked 16s",
// "Killed · worked 11s"), and the line the cursor is on starts with ">".

/** What an invoke_subagent call made, from its arguments and its output. */
export interface Spawned {
  conversation: string;
  role: string;
  type: string;
  task: string;
}

const ID = /"conversationId":\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/;

/** The subagent an invoke_subagent call made, or undefined when its output names none. */
export function spawnedOf(args: string, output: string): Spawned | undefined {
  const conversation = ID.exec(output)?.[1];
  if (!conversation) return undefined;
  let a: Record<string, unknown> = {};
  try {
    a = JSON.parse(args) as Record<string, unknown>;
  } catch {
    // Not JSON: the subagent still is.
  }
  const s = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  return { conversation, role: s("Role"), type: s("TypeName"), task: s("Prompt") };
}

/** Whether the screen shows the /agents panel's list. */
export function panelShown(screen: string): boolean {
  return /k Kill Active Subagent/.test(screen);
}

/** A subagent's line in the panel: where it is, whether the cursor is on it, and whether it still works. */
export interface Row {
  line: number;
  cursor: boolean;
  label: string;
  active: boolean;
}

const ROW = /^(>?)\s*\|_\s*\*?\s*Agent\((.+?)\)\s*·(.*)$/;

/** The subagents the panel lists, in its order. */
export function rows(screen: string): Row[] {
  const out: Row[] = [];
  screen.split("\n").forEach((l, line) => {
    const m = ROW.exec(l);
    if (m) out.push({ line, cursor: m[1] === ">", label: m[2]!.trim(), active: !/·\s*worked\s+\d/.test(m[3]!) });
  });
  return out;
}

/** The line the cursor is on, among the panel's lines; -1 when none shows it. */
export function cursorLine(screen: string): number {
  const task = screen.split("\n").findIndex((l) => TASK.exec(l)?.[1] === ">");
  if (task >= 0) return task;
  const lines = screen.split("\n");
  // The panel's own lines: below the input box's rules.
  let from = 0;
  lines.forEach((l, i) => {
    if (/^─{20,}/.test(l)) from = i + 1;
  });
  for (let i = from; i < lines.length; i++) if (/^>\s*(\||[▸▾●])/.test(lines[i]!)) return i;
  return -1;
}

/** How the panel names a subagent: "Agent(<type>: <role>)". */
export function labelOf(s: Pick<Spawned, "type" | "role">): string {
  return `${s.type}: ${s.role}`;
}

/** A panel the CLI opens with a command, its rows, and where its cursor is. */
export interface Panel {
  command: string;
  shown(screen: string): boolean;
  rows(screen: string): Row[];
}

export const AGENTS: Panel = { command: "/agents", shown: panelShown, rows };

// /tasks lists the background commands, each with the time it started:
//
//   Tasks
//   Agent Backgrounded
//   > ● [04:32:37] sleep 400                                    running
//     ● [04:30:14] sleep 300                                  cancelled
//   Keyboard: ↑/↓ Navigate  ←/→ Page  enter View output  k Kill Task  x Remove Task From List
//
// each with its state at the line's end: "running" while it runs.
const TASK = /^(>?)\s*●\s*\[\d\d:\d\d:\d\d\]\s+(.+?)(?:\s{2,}([a-z]+))?\s*$/;

export const TASKS: Panel = {
  command: "/tasks",
  shown: (screen) => /k Kill Task/.test(screen),
  rows: (screen) => {
    const out: Row[] = [];
    screen.split("\n").forEach((l, line) => {
      const m = TASK.exec(l);
      if (m) out.push({ line, cursor: m[1] === ">", label: m[2]!, active: m[3] === "running" });
    });
    return out;
  },
};

/** Whether a /tasks row shows this command: its first line, whole or cut short with "…". */
export function showsCommand(label: string, command: string): boolean {
  const first = command.split("\n")[0]!.trim();
  if (label === first) return true;
  const cut = label.replace(/(…|\.\.\.)$/, "");
  return cut !== label && cut.length > 0 && first.startsWith(cut);
}
