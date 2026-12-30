// The Antigravity CLI's slash commands as its terminal lists them: its own
// (as agy 1.6.5 lists them; the CLI says which of its own it lists nowhere
// but in that menu), then the skills of ~/.gemini/skills and of its plugins
// (<plugin>:<skill>), each by the name and description its SKILL.md gives,
// except one that keeps itself off the menu (disable-slash-command).
//
// A command that opens a panel or a dialog in the terminal runs only
// there: typed from elsewhere it would leave the terminal in that panel.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { AgyCommand } from "./model.ts";

// The skills the CLI comes with that its menu lists, by name.
const BUILT_IN_SKILLS: [string, string][] = [
  ["agy-customizations", "Comprehensive guide and reference for the Antigravity Customization System."],
  ["antigravity-guide", "Guide and live docs workflow for Google Antigravity."],
  ["run-workflow", "How to write and run a dynamic workflow script with the run_workflow tool."],
  ["swarm", "(Preview & Quota Heavy) Run a swarm: several agents working in parallel on one task."],
];

// The CLI's own, in its menu's order: [name, description, how it runs].
// "here" runs from PiRC as typed; "computer" opens something in the
// terminal; an action or setting is run as that.
const OWN: [string, string, string][] = [
  ["add-dir", "Add a directory to the workspace", "computer"],
  ["agents", "Inspect subagents and list custom agents", "computer"],
  ["artifact", "View and review artifacts", "computer"],
  ["btw", "Ask a side question without interrupting the current task", "computer"],
  ["changelog", "Show release notes and changes", "computer"],
  ["clear", "Clear conversation and start a new one", "action:clear"],
  ["config", "Open settings panel", "computer"],
  ["context", "Visualize current context usage", "computer"],
  ["copy", "Copy the last planner response to the clipboard", "computer"],
  ["credits", "Show remaining G1 credits and purchase link", "computer"],
  ["detach", "Detach from the shared CLI server, leaving active sessions running", "computer"],
  ["diff", "View uncommitted changes and per-turn diffs", "computer"],
  ["effort", "Set the reasoning effort", "here"],
  ["exit", "Exit the CLI", "action:quit"],
  ["feedback", "Submit qualitative feedback to improve the agent", "computer"],
  ["fork", "Create a branch of the current conversation at this point", "here"],
  ["help", "Show available commands and keybindings", "computer"],
  ["hooks", "Manage hook configurations for tool events", "computer"],
  ["keybindings", "Set custom keybindings", "computer"],
  ["logout", "Log out", "computer"],
  ["mcp", "Manage MCP servers", "computer"],
  ["model", "Set a model, or run a single prompt on another model", "setting:model"],
  ["open", "Open a file or view opened/edited files", "computer"],
  ["permissions", "Manage tool permissions", "computer"],
  ["plugin", "Manage, discover, install, uninstall, enable, and disable plugins", "computer"],
  ["projects", "Create and edit projects", "computer"],
  ["record", "Dictate a prompt using your microphone", "computer"],
  ["remote-control", "Turn on remote control for this session (off to disable)", "computer"],
  ["rename", "Rename the current conversation", "action:rename"],
  ["resume", "Browse and resume past conversations", "computer"],
  ["rewind", "Rewind conversation to a previous message", "computer"],
  ["skills", "List available skills", "computer"],
  ["statusline", "Toggle the statusline", "computer"],
  ["tasks", "View background tasks", "computer"],
  ["theme", "Select or customize the CLI color scheme", "computer"],
  ["thinking", "Toggle streaming the model's full thinking in the transcript", "computer"],
  ["title", "Toggle custom terminal window title", "computer"],
  ["upgrade", "Show your plan and open the page to upgrade it", "computer"],
  ["usage", "View model quota usage", "computer"],
  ["voice", "Dictate a prompt or talk with the agent by voice", "computer"],
  ["goal", "Run until the specified goal is completely finished.", "here"],
  ["compact", "Compact the conversation now (summarize history to free up the context window).", "action:compact"],
  ["schedule", "Run an instruction on a recurring schedule or as a one-time timer.", "here"],
  ["browser", "Invoke a browser agent for web tasks.", "here"],
  ["plan", "Plan carefully before executing a task.", "here"],
  ["grill-me", "Interview me to align on a plan.", "here"],
  ["teamwork", "Invoke a team of agents to autonomously tackle large projects.", "here"],
  ["learn", "Reflect on recent successes or corrections to capture reusable skills or rules.", "here"],
  ["boost", "Invoke the Boost multi-agent orchestrator for complex tasks.", "here"],
];

/** A SKILL.md's front matter: its name, description, and whether it keeps off the menu. */
export function skillOf(md: string): { name: string; description: string; hidden: boolean } | undefined {
  const m = /^---\n([\s\S]*?)\n---/.exec(md);
  if (!m) return undefined;
  const fm = m[1]!;
  const name = /^name:\s*(.+)$/m.exec(fm)?.[1]?.trim().replace(/^["']|["']$/g, "");
  if (!name) return undefined;
  // description: one line, or a folded block (>- / |) of indented lines.
  let description = "";
  const d = /^description:\s*(.*)$/m.exec(fm);
  if (d) {
    const first = d[1]!.trim();
    if (/^[>|][-+]?$/.test(first)) {
      const after = fm.slice(d.index + d[0].length).split("\n").slice(1);
      const lines: string[] = [];
      for (const l of after) {
        if (!/^\s+\S/.test(l)) break;
        lines.push(l.trim());
      }
      description = lines.join(" ");
    } else description = first.replace(/^["']|["']$/g, "");
  }
  return { name, description, hidden: /^disable-slash-command:\s*true\s*$/m.test(fm) };
}

function dirs(path: string): string[] {
  try {
    return readdirSync(path).sort();
  } catch {
    return [];
  }
}

function skillsIn(dir: string, prefix: string): AgyCommand[] {
  const out: AgyCommand[] = [];
  for (const d of dirs(dir)) {
    let md: string;
    try {
      md = readFileSync(join(dir, d, "SKILL.md"), "utf8");
    } catch {
      continue;
    }
    const s = skillOf(md);
    if (s && !s.hidden) out.push({ name: `${prefix}${s.name}`, description: s.description, kind: prefix ? 4 : 3 });
  }
  return out;
}

/** The commands the CLI's menu lists, from the CLI's home (~/.gemini). */
export function agyCommands(gemini = join(homedir(), ".gemini")): AgyCommand[] {
  const own: AgyCommand[] = OWN.map(([name, description, how]) => ({
    name,
    description,
    kind: 1,
    atComputer: how === "computer",
    ...(how.startsWith("action:") ? { action: how.slice(7) } : {}),
    ...(how.startsWith("setting:") ? { setting: how.slice(8) } : {}),
  }));
  const plugins = join(gemini, "config", "plugins");
  // Skills follow, all of them by name.
  const skills = [
    ...BUILT_IN_SKILLS.map(([name, description]) => ({ name, description, kind: 3 })),
    ...skillsIn(join(gemini, "skills"), ""),
    ...dirs(plugins).flatMap((p) => skillsIn(join(plugins, p, "skills"), `${p}:`)),
  ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const seen = new Set(own.map((c) => c.name));
  return [...own, ...skills.filter((c) => !seen.has(c.name) && (seen.add(c.name), true))];
}
