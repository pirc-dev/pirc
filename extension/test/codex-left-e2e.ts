// End to end, by hand (not in sh/check.sh: it takes about three minutes):
// a real Codex terminal, in a tmux server of the test's own, on a real
// `codex app-server` with its own CODEX_HOME and HOME and a stand-in model;
// PiRC's bridge for the terminal's session; then the terminal quits with
// /quit. The bridge must end once Codex closes the session (about a minute
// after the last client lets go), and must not while another client still
// holds the session.
//
//   node --experimental-transform-types --no-warnings extension/test/codex-left-e2e.ts [<bridge.mjs>]
//
// Builds the bridge from this tree unless one is given. Needs codex (0.180
// or later) and tmux on PATH. Leaves nothing running.
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import WebSocket from "ws";

const ROOT = resolve(import.meta.dirname, "../..");
const TOP = mkdtempSync(join(tmpdir(), "pirc-codex-left-"));
const bridgeFile = process.argv[2] ? resolve(process.argv[2]) : (execFileSync("bash", [join(ROOT, "codex/build.sh"), "e2e", join(TOP, "bridge")], { cwd: ROOT, stdio: "inherit" }), join(TOP, "bridge", "bridge.mjs"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The stand-in model: every answer is "READY".
const sse = (o: { type: string; [k: string]: unknown }) => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const model = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url?.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ models: [], data: [] }));
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse({ type: "response.created", response: { id: "r1" } }));
    res.write(sse({ type: "response.output_item.done", item: { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "READY" }] } }));
    res.end(sse({ type: "response.completed", response: { id: "r1", usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } }));
  });
});
await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
const port = (model.address() as { port: number }).port;

async function run(name: string, keep: boolean): Promise<number | undefined> {
  const H = join(TOP, name);
  const home = join(H, "codex");
  const sock = join(home, "app-server-control", "app-server-control.sock");
  const work = join(H, "work");
  mkdirSync(join(home, "app-server-control"), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(join(home, "config.toml"), [
    'model = "stand-in"', 'model_provider = "standin"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', "check_for_update_on_startup = false", "",
    "[model_providers.standin]", 'name = "stand-in"', `base_url = "http://127.0.0.1:${port}/v1"`, 'wire_api = "responses"', "request_max_retries = 0", "stream_max_retries = 0", "",
    `[projects."${work}"]`, 'trust_level = "trusted"', "",
  ].join("\n"));
  const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: home, HOME: H, PIRC_CONFIG: join(H, "pirc", "host.json"), PLUGIN_DATA: join(H, "plugin") };
  for (const k of ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "REX_SERVER", "REX_BLOCK", "REX_SESSION", "PIRC_LAUNCH", "HERDR_ENV", "HERDR_PANE_ID", "HERDR_SOCKET_PATH"]) delete env[k];
  const tmux = ["-L", `pirc-codex-left-${process.pid}-${name}`, "-f", "/dev/null"];
  const tm = (...a: string[]) => execFileSync("tmux", [...tmux, ...a], { env, encoding: "utf8" });
  const mine: ChildProcess[] = [];
  let other: WebSocket | undefined;
  try {
    const server = spawn("codex", ["app-server", "--listen", `unix://${sock}`], { env, stdio: ["ignore", openSync(join(H, "server.log"), "w"), openSync(join(H, "server.err"), "w")] });
    mine.push(server);
    for (let i = 0; i < 100 && !existsSync(sock); i++) await sleep(100);
    assert.ok(existsSync(sock), "codex app-server listens");

    tm("new-session", "-d", "-s", "codex", "-x", "160", "-y", "45", "-c", work, ...["CODEX_HOME", "HOME", "PIRC_CONFIG"].flatMap((k) => ["-e", `${k}=${env[k]}`]), "codex", "Reply only READY.");
    const terminal = Number(tm("display-message", "-p", "-t", "=codex:", "#{pane_pid}").trim());
    let thread = "";
    const walk = (p: string): string[] => (existsSync(p) ? readdirSync(p, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(p, e.name)) : [join(p, e.name)])) : []);
    for (let i = 0; i < 300 && !thread; i++, await sleep(200)) thread = /([0-9a-f-]{36})\.jsonl$/.exec(walk(join(home, "sessions")).find((f) => f.endsWith(".jsonl")) ?? "")?.[1] ?? "";
    assert.ok(thread, "the terminal's session is saved");

    const bridge = spawn(process.execPath, [bridgeFile, thread], { env, cwd: work, stdio: ["ignore", openSync(join(H, "bridge.out"), "w"), openSync(join(H, "bridge.err"), "w")] });
    mine.push(bridge);
    let ended: number | undefined;
    bridge.on("exit", () => (ended = Date.now()));
    await sleep(6000);
    assert.equal(ended, undefined, "the bridge follows the session while its terminal runs");

    if (keep) {
      other = new WebSocket(`ws+unix://${sock}:/`);
      await new Promise((r) => other!.on("open", r));
      let n = 0;
      const ask = (method: string, params: object) => new Promise<unknown>((res) => {
        const id = ++n;
        other!.on("message", (d) => {
          const m = JSON.parse(d.toString());
          if (m.id === id) res(m.result ?? m.error);
        });
        other!.send(JSON.stringify({ id, method, params }));
      });
      await ask("initialize", { clientInfo: { name: "other", title: "other", version: "0" }, capabilities: { experimentalApi: true } });
      other.send(JSON.stringify({ method: "initialized" }));
      await ask("thread/resume", { threadId: thread });
    }

    tm("send-keys", "-t", "=codex:", "/quit");
    await sleep(400);
    tm("send-keys", "-t", "=codex:", "Enter");
    for (let i = 0; i < 50 && alive(terminal); i++) await sleep(200);
    assert.ok(!alive(terminal), "the terminal quit");
    const quit = Date.now();
    for (let i = 0; i < 260 && ended === undefined; i++) await sleep(500);
    return ended === undefined ? undefined : (ended - quit) / 1000;
  } finally {
    other?.close();
    for (const p of mine.reverse()) {
      if (p.exitCode !== null || p.signalCode !== null || !p.pid) continue;
      const gone = new Promise((r) => p.once("exit", r));
      process.kill(p.pid, "SIGTERM");
      await Promise.race([gone, sleep(5000)]);
    }
    // The server ends with its only pane; one still up is stopped, by its
    // own socket.
    let up = false;
    try {
      tm("list-sessions");
      up = true;
    } catch {
      // None running.
    }
    if (up) tm("kill-server");
  }
}

try {
  const quitting = await run("quit", false);
  console.log(`terminal quit, nothing else holds the session: the bridge ${quitting === undefined ? "still runs" : `ended ${quitting.toFixed(1)}s later`}`);
  assert.ok(quitting !== undefined && quitting < 100, "the bridge ends once Codex closes the session its terminal left");
  const kept = await run("kept", true);
  console.log(`terminal quit, another client holds the session: the bridge ${kept === undefined ? "still runs" : `ended ${kept.toFixed(1)}s later`}`);
  assert.equal(kept, undefined, "the bridge stays while another client holds the session");
  console.log("ok");
} finally {
  model.close();
  rmSync(TOP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
