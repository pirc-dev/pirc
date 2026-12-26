// A pi extension for the end-to-end tests and the demo, following the
// background:* contract on pi's bus (docs/design.md, "Background tasks
// from any extension"): its tool start_background starts `sleep <seconds>`
// beside the session and announces it as a task until it exits; a Stop
// ends it with SIGTERM.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildProcess, spawn } from "node:child_process";

export default function (pi: ExtensionAPI): void {
  const tasks = new Map<string, { child: ChildProcess; seconds: number; at: number }>();
  let n = 0;
  const announce = (id: string) => {
    const t = tasks.get(id)!;
    pi.events.emit("background:started", { id, title: `Sleep for ${t.seconds} seconds`, detail: `pid ${t.child.pid}`, startedAt: t.at, canStop: true });
  };
  const offs = [
    pi.events.on("background:list", () => {
      for (const id of tasks.keys()) announce(id);
    }),
    pi.events.on("background:stop", (d) => {
      const r = d as { id?: string; requestId?: string };
      if (!r.id?.startsWith("bgtest:")) return;
      const t = tasks.get(r.id);
      if (!t) return pi.events.emit(`background:stop:reply:${r.requestId}`, { success: false, ended: true, error: "no such task" });
      t.child.kill("SIGTERM");
      pi.events.emit(`background:stop:reply:${r.requestId}`, { success: true });
    }),
  ];
  pi.registerTool({
    name: "start_background",
    label: "Start background",
    description: "Starts `sleep <seconds>` beside the session (PiRC's tests)",
    parameters: { type: "object", properties: { seconds: { type: "number" } }, required: ["seconds"] } as never,
    async execute(_id, input) {
      const params = input as { seconds: number };
      const id = `bgtest:${++n}`;
      const child = spawn("sleep", [String(params.seconds)], { stdio: "ignore" });
      tasks.set(id, { child, seconds: params.seconds, at: Date.now() });
      child.on("exit", () => {
        if (!tasks.delete(id)) return;
        pi.events.emit("background:ended", { id });
      });
      announce(id);
      return { content: [{ type: "text", text: `${id} started, pid ${child.pid}` }], details: undefined };
    },
  });
  // Nothing is posted after this: pi refuses it. Forgotten first, so their
  // exits post no end.
  pi.on("session_shutdown", async () => {
    for (const off of offs) off();
    const left = [...tasks.values()];
    tasks.clear();
    for (const t of left) t.child.kill("SIGTERM");
  });
}
