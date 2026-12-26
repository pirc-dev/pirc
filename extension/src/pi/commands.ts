// pi's built-in slash commands (its dist/core/slash-commands.js, pi 1.10),
// which run only in its terminal: pi does not export the list. Sent as
// prompt text they would reach the model as words. Each says how a client
// runs it instead: as an action, by setting a setting, or not at all.
// /copy's action is the client's own (it copies the reply it shows);
// /session and /export answer with text (Accepted.text).
export interface Builtin {
  name: string;
  description: string;
  argumentHint?: string;
  /** The action that does the same (pi/model.ts). */
  action?: string;
  /** The setting it sets. */
  setting?: string;
}

export const BUILTINS: readonly Builtin[] = [
  { name: "settings", description: "Open settings menu" },
  { name: "model", description: "Select model", argumentHint: "<provider/model>", setting: "model" },
  { name: "tree", description: "Navigate session tree (switch branches)", action: "navigate" },
  { name: "thinking", description: "Set thinking level", argumentHint: "<level>", setting: "effort" },
  { name: "scoped-models", description: "Enable/disable models for Ctrl+P cycling" },
  { name: "export", description: "Export session (HTML default, or specify path: .html/.jsonl)", argumentHint: "<path>", action: "pi/export" },
  { name: "import", description: "Import a JSONL session, preserving its ID and working directory" },
  { name: "share", description: "Share session via a Radius artifact or a GitHub gist" },
  { name: "bug", description: "Report a bug to the Pi developers" },
  { name: "copy", description: "Copy last agent message to clipboard", action: "copy" },
  { name: "name", description: "Set session display name", argumentHint: "<name>", action: "rename" },
  { name: "session", description: "Show session info and stats", action: "pi/session" },
  { name: "changelog", description: "Show changelog entries" },
  { name: "hotkeys", description: "Show all keyboard shortcuts" },
  { name: "fork", description: "Create a new fork from a previous user message", action: "fork" },
  { name: "clone", description: "Duplicate the current session at the current position", action: "clone" },
  { name: "trust", description: "Save project trust decision for future sessions" },
  { name: "login", description: "Configure provider authentication" },
  { name: "logout", description: "Remove provider authentication" },
  { name: "new", description: "Start a new session", action: "clear" },
  { name: "compact", description: "Manually compact the session context", argumentHint: "<instructions>", action: "compact" },
  { name: "resume", description: "Resume another session", action: "resume" },
  { name: "reload", description: "Reload keybindings, extensions, skills, prompts, themes, and context files", action: "pi/reload" },
  { name: "quit", description: "Quit pi", action: "quit" },
];

export const BUILTIN_COMMANDS: ReadonlySet<string> = new Set(BUILTINS.map((b) => b.name));
