// A pi extension for the end-to-end tests and the demo, standing in for
// extensions such as rpiv-todo, pi-subagents and plan mode: /show-things
// puts a todo list (lines) above pi's input, a widget it draws itself
// below it, counting up every half second, and a status text in pi's
// footer, and sends a message to the conversation, as a background agent's
// result comes, and a hidden one. /hide-things takes them away.
// /notify-turn starts a turn as pi-subagents' completion notice does (a
// message with triggerTurn, whose text the fake model takes as its
// prompt), and records an entry of its own after each user message, as
// pi-subagents records an agent it starts.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  let timer: NodeJS.Timeout | undefined;
  pi.registerCommand("show-things", {
    description: "Shows widgets, a status and messages (PiRC's tests)",
    handler: async (_args, ctx) => {
      ctx.ui.setStatus("plan-mode", "\x1b[33mplan mode\x1b[0m");
      ctx.ui.setWidget("todo", ["Todo", "\x1b[32m✔\x1b[0m read the schema", "▸ run the migration", "☐ update the API types"]);
      let n = 0;
      ctx.ui.setWidget("agents", (tui) => {
        clearInterval(timer);
        timer = setInterval(() => {
          n++;
          tui.requestRender();
        }, 500);
        return { invalidate() {}, render: (width: number) => [`${"─".repeat(Math.max(0, width - 1))}`, `2 agents running, tick ${n}`] };
      }, { placement: "belowEditor" });
      pi.sendMessage({ customType: "subagent-notify", content: "reviewer finished: 3 issues", display: true });
      pi.sendMessage({ customType: "plan-state", content: "kept for the model only", display: false });
    },
  });
  pi.registerCommand("notify-turn", {
    description: "Starts a turn with an extension's message (PiRC's tests)",
    handler: async (args) => {
      pi.sendMessage({ customType: "subagent-notification", content: args.trim() || "medium", display: true }, { triggerTurn: true });
    },
  });
  pi.on("message_end", (e) => {
    if (e.message.role === "user") setTimeout(() => pi.appendEntry("subagents:record", { id: "a1", status: "running" }), 50);
  });
  pi.registerCommand("hide-things", {
    description: "Takes them away (PiRC's tests)",
    handler: async (_args, ctx) => {
      clearInterval(timer);
      ctx.ui.setStatus("plan-mode", undefined);
      ctx.ui.setWidget("todo", undefined);
      ctx.ui.setWidget("agents", undefined);
    },
  });
}
