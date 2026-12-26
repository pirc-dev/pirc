// A scripted OpenAI-compatible chat model for the end-to-end test: pi talks
// to it through a models.json entry, so the test needs no real provider.
//
// The reply depends on the last user message:
//   "hello"  some streamed text
//   "tool"   a bash tool call, then text once the result comes back
//   "run failing"   a bash tool call that exits with 3
//   "make an edit"  an edit tool call, changing "old line" in notes.txt
//   "slow"   text streamed slowly, for aborting
//   "long reply"  a long Markdown reply (prose, lists, code, a table) streamed
//            fast, a few words at a time, for what streaming costs a page
//   "medium" text streamed over about a second, for prompts sent mid-run
//   "wait"   two seconds before the text, as a slow model takes
//   "table"  a five-column markdown table, for narrow screens
//   "markdown"  a reply with headings, emphasis, code, a list and a link
//   "ask me"  an ask_user_question call of two questions (the tool of
//            rpiv-ask-user-question, or ask-user-stand-in.ts)
//   "plan me" anywhere the person said it (pi-plan-mode wraps the prompt)
//            a plan_mode_question call of two questions
//   "approve <word>"  a bash call of `echo approve-<word>`, which the test
//            extension ask-questions.ts asks about before it runs
//   "call <tool> <JSON>"  a call of any tool with those arguments, for
//            another extension's tool (the message is only that)
// and a summary for pi's compaction request, whatever it quotes; after
// three seconds when the conversation says "takes time".
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type Msg = { role: string; content?: unknown };

function lastUser(messages: Msg[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") return typeof m.content === "string" ? m.content : JSON.stringify(m.content);
    if (m.role === "tool") return "<tool result>";
  }
  return "";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Every request's messages, in order, so that a test can see what the
// model was sent in each step.
export type ModelCall = Msg[];

export async function startFakeModel(): Promise<{ url: string; server: Server; requests: ModelCall[] }> {
  let calls = 0;
  const requests: ModelCall[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body || "{}") as { messages?: Msg[] };
    requests.push(request.messages ?? []);
    const said = lastUser(request.messages ?? []);
    // pi's compaction requests have its summariser's system prompt.
    const system = request.messages?.find((m) => m.role === "system")?.content;
    const summarising = JSON.stringify(system ?? "").includes("summarization assistant");
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta: object, finish: string | null = null) =>
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake-1", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const end = () => {
      res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 0, model: "fake-1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    };
    let aborted = false;
    req.on("close", () => (aborted = true));
    if (summarising) {
      if (said.includes("takes time")) for (let i = 0; i < 30 && !aborted; i++) await sleep(100);
      send({ content: "Summary of the session so far." });
      send({}, "stop");
      return end();
    }
    const all = request.messages ?? [];
    const people = all.filter((m) => m.role === "user").map((m) => JSON.stringify(m.content)).join("\n");
    if (people.includes("plan me")) {
      // pi-plan-mode's steps: its questions, the plan in its draft, the
      // plan complete; after that (the plan taken up), a reply.
      const tools = all.flatMap((m) => ((m as { tool_calls?: { function: { name: string } }[] }).tool_calls ?? []).map((c) => c.function.name));
      const after = all.at(-1)?.role === "tool" ? tools.at(-1) : undefined;
      const tool = (name: string, args: object) => {
        send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name, arguments: "" } }] });
        send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
        send({}, "tool_calls");
        return end();
      };
      const draft = /[^\s"'`]*pi-plan-mode\/drafts\/[^\s"'`]+\.md/.exec(JSON.stringify(all))?.[0];
      if (!tools.includes("plan_mode_question")) {
        return tool("plan_mode_question", {
          questions: [
            { id: "storage", header: "Storage", question: "Where are todos kept?", options: [{ label: "A file", description: "one JSON file" }, { label: "SQLite", description: "a small database" }] },
            { id: "ui", header: "UI", question: "Which interface?", options: [{ label: "CLI", description: "commands" }, { label: "TUI", description: "a full screen" }] },
          ],
        });
      }
      const plan = "# Todo app\n\n1. Keep todos in SQLite.\n2. A web page to add and tick them.";
      if (after === "plan_mode_question") return draft ? tool("write", { path: draft, content: plan }) : tool("plan_mode_complete", { plan });
      if (after === "write") return tool("plan_mode_complete", {});
      send({ content: "implementing the plan" });
      send({}, "stop");
      return end();
    }
    if (said === "<tool result>") {
      for (const t of ["done", " with the tool"]) {
        send({ content: t });
        await sleep(20);
      }
      send({}, "stop");
      return end();
    }
    // "link to <path> [and <path>]": a reply that links to each file, as
    // agents write one: "the merge notes" for MERGE-..., else "the <name>".
    const linked = /link to ([^\s"\\]+)(?: and ([^\s"\\]+))?/.exec(said);
    if (linked) {
      const label = (p: string) => (/MERGE-/.test(p) ? "the merge notes" : `the ${p.split("/").pop()!.replace(/\.[^.]*$/, "")}`);
      send({ content: `I wrote ${[linked[1]!, linked[2]].filter((x): x is string => !!x).map((p) => `[${label(p)}](${p})`).join(" and ")}.` });
      send({}, "stop");
      return end();
    }
    if (said.includes("markdown")) {
      const md = [
        "## The relay's two keys",
        "",
        "Each phone has a **main key** and a *read-only* key, kept in `KeyStore.kt`:",
        "",
        "1. the main key signs every request;",
        "2. the read-only key fetches the session list when a push wakes the phone.",
        "",
        "- Removing the phone removes both.",
        "- See [the design](https://example.com/design) for why.",
        "",
        "```sh",
        "pirc-relay list",
        "```",
      ].join("\n");
      for (const t of md.match(/[\s\S]{1,40}/g)!) {
        send({ content: t });
        await sleep(20);
      }
      send({}, "stop");
      return end();
    }
    if (said.includes("table")) {
      const md = [
        "Here is how the three options compare:",
        "",
        "| Option | Approach | Latency (p95) | Monthly cost | Notes |",
        "|---|---|---|---:|---|",
        "| A | Keep the relay where it is and add a second region | 120 ms | £14 | Simplest; no code change, but a second VM to look after |",
        "| B | `web/core/client.ts` reconnects through a WebSocket proxy | 85 ms | £0 | Needs the proxy to keep idle connections open for at least 10 minutes |",
        "| C | Move everything to Cloudflare Workers with Durable Objects | 40 ms | £5 | Largest rewrite; ties the product to one vendor |",
        "",
        "I would start with **B**.",
      ].join("\n");
      for (const t of md.match(/[\s\S]{1,40}/g)!) {
        send({ content: t });
        await sleep(20);
      }
      send({}, "stop");
      return end();
    }
    // Each call its own ID, as a real model gives them: a client keys
    // tool cards by it.
    const call = (name: string, args: object) => {
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name, arguments: "" } }] });
      send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(args) } }] });
      send({}, "tool_calls");
      return end();
    };
    // The message's own text: pi may send it as content parts.
    let plain = said;
    try {
      if (said.startsWith("[")) plain = (JSON.parse(said) as { text?: string }[]).map((c) => c.text ?? "").join("");
    } catch {}
    const any = /^call (\w+) (\{.*\})$/s.exec(plain.trim());
    if (any) return call(any[1], JSON.parse(any[2]));
    if (said.includes("run failing")) return call("bash", { command: "echo about to fail; exit 3" });
    const approve = /\bapprove (\w+)/.exec(said);
    if (approve) return call("bash", { command: `echo approve-${approve[1]}` });
    if (said.includes("ask me")) {
      return call("ask_user_question", {
        questions: [
          { header: "Caching", question: "Which caching strategy for the API client?", options: [{ label: "In memory", description: "fast, lost on restart" }, { label: "Redis", description: "shared, one more service" }] },
          { header: "Tests", question: "Which tests should cover it?", multiSelect: true, options: [{ label: "Unit", description: "the cache alone" }, { label: "Integration", description: "with the API" }] },
        ],
      });
    }
    if (said.includes("make an edit")) return call("edit", { path: "notes.txt", edits: [{ oldText: "old line", newText: "new line" }] });
    if (said.includes("tool")) {
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${++calls}`, type: "function", function: { name: "bash", arguments: "" } }] });
      send({ tool_calls: [{ index: 0, function: { arguments: '{"command":"echo pirc-tool-output"}' } }] });
      send({}, "tool_calls");
      return end();
    }
    if (said.includes("medium")) {
      for (let i = 0; i < 10 && !aborted; i++) {
        send({ content: `step${i} ` });
        await sleep(100);
      }
      send({}, "stop");
      return end();
    }
    if (said.includes("long reply")) {
      const words = longReply().split(/(?<= )/);
      for (let i = 0; i < words.length && !aborted; i += 4) {
        send({ content: words.slice(i, i + 4).join("") });
        await sleep(15);
      }
      send({}, "stop");
      return end();
    }
    if (said.includes("slow")) {
      for (let i = 0; i < 200 && !aborted; i++) {
        send({ content: `word${i} ` });
        await sleep(100);
      }
      send({}, "stop");
      return end();
    }
    if (said.includes("wait")) for (let i = 0; i < 20 && !aborted; i++) await sleep(100);
    for (const t of ["Hi", " there,", " from", " the fake", " model."]) {
      send({ content: t });
      await sleep(20);
    }
    send({}, "stop");
    end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, server, requests };
}

// About 4,000 words of the Markdown a coding agent writes: sections of
// prose, a list, a code block, and a table now and then.
function longReply(): string {
  const parts: string[] = [];
  for (let i = 0; i < 24; i++) {
    parts.push(`## Part ${i + 1}\n\nThe relay holds each connection while its peer answers pings, and a peer that stops answering is dropped after the next interval. Section ${i + 1} looks at what that means for a phone that sleeps, a laptop whose lid closes, and a server that restarts during a deploy.\n`);
    parts.push(`- The first case keeps its key and logs in again.\n- The second waits for its socket to time out, then announces its sessions anew.\n- The third replays what it missed from the stream's buffer.\n`);
    parts.push("```ts\n" + `function reconnect${i}(socket: WebSocket, backoff: Backoff): void {\n  socket.on("close", (code) => {\n    if (code === 4409) return;\n    setTimeout(() => open(backoff.next()), backoff.delay());\n  });\n}\n` + "```\n");
    if (i % 4 === 3) parts.push(`| Case | Before | After |\n| --- | --- | --- |\n| sleep | 90 s | 1 s |\n| lid | 45 s | 2 s |\n| deploy | lost | replayed |\n`);
    parts.push(`That settles part ${i + 1}: the **shorter** path wins in every case we measured, and the \`retry\` budget stays the same.\n`);
  }
  return parts.join("\n");
}
