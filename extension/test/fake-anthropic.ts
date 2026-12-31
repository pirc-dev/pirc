// A fake Anthropic Messages API, enough for Claude Code to run a turn with
// no login and no model: the main loop's request (one offering Bash) is
// answered with a Bash call of `command`, and once its result comes back,
// with a short reply. Anything else Claude Code asks (a title, a summary)
// gets "ok".
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };

function events(model: string, blocks: Block[], stop: string): string {
  const ev: [string, object][] = [["message_start", { message: { id: `msg_fake${Date.now()}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } }]];
  blocks.forEach((b, i) => {
    if (b.type === "text") {
      ev.push(["content_block_start", { index: i, content_block: { type: "text", text: "" } }]);
      ev.push(["content_block_delta", { index: i, delta: { type: "text_delta", text: b.text } }]);
    } else {
      ev.push(["content_block_start", { index: i, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } }]);
      ev.push(["content_block_delta", { index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } }]);
    }
    ev.push(["content_block_stop", { index: i }]);
  });
  ev.push(["message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }]);
  ev.push(["message_stop", {}]);
  return ev.map(([type, data]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`).join("");
}

export async function fakeAnthropic(command: string): Promise<{ url: string; requests: string[]; bodies: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  // The main loop's request bodies: what the model was sent.
  const bodies: string[] = [];
  let calls = 0;
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let j: any = {};
      try {
        j = JSON.parse(body || "{}");
      } catch {
        // Not JSON: answered as any other.
      }
      const url = req.url ?? "";
      const main = Array.isArray(j.tools) && j.tools.some((t: any) => t?.name === "Bash");
      // Past the call: its result is in the conversation (whatever Claude
      // Code adds after it).
      const msgs: any[] = Array.isArray(j.messages) ? j.messages : [];
      const afterTool = msgs.some((m) => Array.isArray(m?.content) && m.content.some((c: any) => c?.type === "tool_result"));
      requests.push(`${req.method} ${url}${main ? " main" : ""}${afterTool ? " after-tool" : ""}`);
      if (main) bodies.push(body);
      const json = (code: number, v: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(v));
      };
      if (url.startsWith("/v1/messages/count_tokens")) return json(200, { input_tokens: 10 });
      if (!url.startsWith("/v1/messages")) return json(404, { type: "error", error: { type: "not_found_error", message: "not in the fake" } });
      const model = String(j.model || "claude-haiku-5-5");
      const reply = (blocks: Block[], stop: string) => {
        if (j.stream === false) return json(200, { id: "msg_fake", type: "message", role: "assistant", model, content: blocks, stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(events(model, blocks, stop));
      };
      if (main && !afterTool) return reply([{ type: "tool_use", id: `toolu_fake${++calls}`, name: "Bash", input: { command, description: "Make the marker" } }], "tool_use");
      return reply([{ type: "text", text: afterTool ? "Done." : "ok" }], "end_turn");
    });
  });
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", res));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests, bodies, close: () => new Promise((res) => server.close(() => res())) };
}
