// A fake OpenAI Responses API, enough for Codex to run a turn with no login
// and no model: a prompt naming `trigger` is answered with a call of Codex's
// shell tool running `command`, and once its output comes back, with a short
// reply. Any other prompt gets "READY". `slow` holds each reply that long
// first, for a turn to be stopped while it waits.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const sse = (o: { type: string; [k: string]: unknown }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;

// The call, in the shape of whichever shell tool the request offers.
function shellCall(tools: any[], command: string, n: number) {
  const names = tools.map((t) => t?.name ?? t?.function?.name).filter(Boolean);
  const call = (name: string, args: object) => ({ type: "function_call", id: `fc_${n}`, call_id: `call_${n}`, name, arguments: JSON.stringify(args) });
  // Asked to run outside the sandbox, which is what Codex asks the person
  // about under approval_policy "on-request".
  if (names.includes("exec_command")) return call("exec_command", { cmd: command, sandbox_permissions: "require_escalated", justification: "Make the marker" });
  if (names.includes("shell_command")) return call("shell_command", { command });
  if (names.includes("shell")) return call("shell", { command: ["bash", "-lc", command] });
  return undefined;
}

export async function fakeOpenAI(o: { trigger: string; command: string; slow?: () => number }): Promise<{ url: string; requests: string[]; bodies: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  // What each request sent the model.
  const bodies: string[] = [];
  let n = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      const url = req.url ?? "";
      if (url.includes("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ models: [], data: [] }));
      }
      let j: any = {};
      try {
        j = JSON.parse(body || "{}");
      } catch {
        // Not JSON: answered as any other.
      }
      const input: any[] = Array.isArray(j.input) ? j.input : [];
      const afterCall = input.some((i) => i?.type === "function_call_output");
      const lastUser = [...input].reverse().find((i) => i?.role === "user");
      const text = JSON.stringify(lastUser?.content ?? "");
      const tools: any[] = Array.isArray(j.tools) ? j.tools : [];
      bodies.push(body);
      requests.push(`${req.method} ${url} tools=${tools.map((t) => t?.name ?? t?.type).join(",")}${afterCall ? " after-call" : ""}`);
      const wait = o.slow?.() ?? 0;
      if (wait) await new Promise((r) => setTimeout(r, wait));
      const id = `r${++n}`;
      const call = !afterCall && text.includes(o.trigger) ? shellCall(tools, o.command, n) : undefined;
      const item = call ?? { type: "message", role: "assistant", id: `m${n}`, content: [{ type: "output_text", text: afterCall ? "Done." : "READY" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(sse({ type: "response.created", response: { id } }));
      res.write(sse({ type: "response.output_item.done", item }));
      res.end(sse({ type: "response.completed", response: { id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, requests, bodies, close: () => new Promise((r) => server.close(() => r())) };
}
