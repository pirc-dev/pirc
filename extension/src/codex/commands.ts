// Codex's slash commands as its terminal lists them (codex 0.180's menu, in
// its order), then the skills its app server lists for the session's
// folder (skills/list), which a prompt runs as a skill input.
//
// How each runs from PiRC: "action:<id>" or "setting:<id>" is that action
// or setting; "here" is run by the adapter itself (model.ts); "computer"
// opens a picker, a panel or a dialog in the terminal, or acts on the
// terminal or the computer, and runs only there.

export interface CodexCommand {
  name: string;
  description: string;
  kind: number;
  argumentHint?: string;
  atComputer?: boolean;
  action?: string;
  setting?: string;
  /** A skill's file, for a skill input. */
  path?: string;
}

const OWN: [string, string, string, string?][] = [
  ["exit", "exit Codex", "action:quit"],
  ["new", "start a new chat during a conversation", "action:clear"],
  ["status", "show current session configuration and token usage", "computer"],
  ["model", "choose model and reasoning effort", "setting:model"],
  ["rename", "rename the current thread", "action:rename", "<name>"],
  ["fast", "2x speed, increased usage", "computer"],
  ["presets", "run or save reusable prompts and slash commands", "computer"],
  ["daybreak", "Learn about broader access for cybersecurity work", "computer"],
  ["ide", "include current selection, open files, and other context from your IDE", "computer"],
  ["permissions", "choose what Codex is allowed to do", "computer"],
  ["keymap", "remap TUI shortcuts", "computer"],
  ["vim", "toggle Vim mode for the composer", "computer"],
  ["experimental", "toggle experimental features", "computer"],
  ["approve", "approve one retry of a recent auto-review denial", "computer"],
  ["memories", "configure memory use and generation", "computer"],
  ["skills", "use skills to improve how Codex performs specific tasks", "computer"],
  ["import", "import setup, this project, and recent chats from Claude Code", "computer"],
  ["hooks", "view and manage lifecycle hooks", "computer"],
  ["review", "review my current changes and find issues", "here", "[instructions]"],
  ["archive", "archive this session", "computer"],
  ["delete", "permanently delete this session", "computer"],
  ["resume", "resume a saved chat", "computer"],
  ["fork", "fork the current chat", "computer"],
  ["worktree", "start or continue a conversation in a new worktree", "computer"],
  ["app", "continue this session in the Desktop app", "computer"],
  ["init", "create an AGENTS.md file with instructions for Codex", "computer"],
  ["compact", "summarize conversation to prevent hitting the context limit", "action:compact"],
  ["config", "configure Codex preferences", "computer"],
  ["recap", "summarize the current conversation now", "computer"],
  ["plan", "switch to Plan mode", "here", "[prompt]"],
  ["voice", "start or stop voice", "computer"],
  ["goal", "use persistent mode for long-running tasks", "computer"],
  ["persistent", "enable persistent mode", "computer"],
  ["agents", "open the agent command center", "computer"],
  ["side", "start a side conversation", "computer"],
  ["copy", "copy the last response or part of it", "computer"],
  ["export", "export the conversation as markdown", "computer"],
  ["raw", "toggle raw scrollback mode for copy-friendly terminal selection", "computer"],
  ["tui", "choose the TUI mode for the next launch", "computer"],
  ["diff", "show git diff (including untracked files)", "computer"],
  ["mention", "mention a file", "computer"],
  ["daemon", "Manage the local background server", "computer"],
  ["rc", "manage remote control for the local background server", "computer"],
  ["warnings", "view retained warnings and diagnostic details", "computer"],
  ["cd", "change the current working directory", "computer"],
  ["pwd", "show the current working directory", "computer"],
  ["usage", "view ChatGPT account analytics", "computer"],
  ["title", "configure which items appear in the terminal title", "computer"],
  ["statusline", "configure which items appear in the status line", "computer"],
  ["theme", "choose a syntax highlighting theme", "computer"],
  ["pets", "choose or hide the terminal pet", "computer"],
  ["mcp", "list MCP tools", "computer"],
  ["plugins", "browse plugins", "computer"],
  ["logout", "log out of Codex", "computer"],
  ["feedback", "send logs to maintainers or save a ZIP", "computer"],
  ["ps", "list background terminals", "computer"],
  ["stop", "stop all background terminals", "computer"],
  ["clear", "clear the terminal and start a new chat", "action:clear"],
];

/** Codex's own commands, as PiRC offers them. */
export function ownCommands(): CodexCommand[] {
  return OWN.map(([name, description, how, argumentHint]) => ({
    name,
    description,
    kind: 1,
    ...(argumentHint ? { argumentHint } : {}),
    ...(how === "computer" ? { atComputer: true } : {}),
    ...(how.startsWith("action:") ? { action: how.slice(7) } : {}),
    ...(how.startsWith("setting:") ? { setting: how.slice(8) } : {}),
  }));
}

/** The skills of skills/list's answer, enabled ones, by name, once each. */
export function skillCommands(r: { data?: { skills?: { name?: unknown; description?: unknown; shortDescription?: unknown; path?: unknown; enabled?: unknown }[] }[] }): CodexCommand[] {
  const out = new Map<string, CodexCommand>();
  for (const entry of r.data ?? []) {
    for (const s of entry.skills ?? []) {
      if (typeof s.name !== "string" || typeof s.path !== "string" || s.enabled === false || out.has(s.name)) continue;
      const description = typeof s.shortDescription === "string" && s.shortDescription ? s.shortDescription : typeof s.description === "string" ? s.description : "";
      out.set(s.name, { name: s.name, description, kind: 3, argumentHint: "[prompt]", path: s.path });
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}
