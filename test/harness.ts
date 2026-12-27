// What the end-to-end tests share: a temporary directory, the Go relay, an
// interactive pi in tmux with the extension and a scripted model, and
// cleanup. Needs go, tmux and pi on PATH.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { startFakeModel, type ModelCall } from "../extension/test/fake-model.ts";

export const repo = resolve(import.meta.dirname, "..");

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function step(name: string): void {
  console.log(`· ${name}`);
}

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise((r) => s.close(r));
  return port;
}

export class Harness {
  readonly dir = realpathSync(mkdtempSync(join(tmpdir(), "pirc-e2e-")));
  private cleanups: (() => void)[] = [];
  private closed = false;

  // An error no test step caught (a stream's or a socket's) ends the
  // process without passing the test's own finally: clean up then too,
  // or the relay, pi and its tmux server are left running.
  constructor() {
    const bail = (e: unknown) => {
      console.error(e);
      void this.close().finally(() => process.exit(1));
    };
    process.once("uncaughtException", bail);
    process.once("unhandledRejection", bail);
  }

  onCleanup(fn: () => void): void {
    this.cleanups.push(fn);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const c of this.cleanups.reverse()) {
      // Every cleanup runs; one that fails says so rather than hide it.
      try {
        c();
      } catch (e) {
        console.error(`cleanup failed: ${(e as Error).message}`);
      }
    }
    if (process.env.PIRC_E2E_KEEP) console.log(`kept ${this.dir}`);
    else {
      await sleep(500); // pi and the relay exiting
      rmSync(this.dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}

export interface Relay {
  url: string;
  log: () => string;
  start(): void;
  kill(): Promise<void>;
  // Stops it and starts it again on another port, url changed with it.
  move(): Promise<void>;
  // Runs a relay command against its data directory.
  cmd(name: string, ...args: string[]): string;
}

export async function startRelay(h: Harness): Promise<Relay> {
  // A release's binary (sh/release.sh), else one built from the tree.
  let bin = process.env.PIRC_E2E_RELAY_BIN;
  if (!bin) {
    bin = join(h.dir, "pirc-relay");
    execFileSync("go", ["build", "-o", bin, "./cmd/pirc-relay"], { cwd: join(repo, "relay"), stdio: "inherit" });
  }
  const relayBin = bin;
  const data = join(h.dir, "relay");
  let port = await freePort();
  let proc: ChildProcess | undefined;
  let log = "";
  const listening = async (from: number) => {
    const deadline = Date.now() + 10_000;
    while (!log.slice(from).includes("msg=listening")) {
      if (proc!.exitCode !== null || Date.now() > deadline) throw new Error(`relay did not start:\n${log}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const relay: Relay = {
    url: `ws://127.0.0.1:${port}`,
    log: () => log,
    start() {
      proc = spawn(relayBin, ["serve", "--plaintext", "--listen", `127.0.0.1:${port}`, "--data-dir", data], { stdio: ["ignore", "ignore", "pipe"] });
      proc.stderr!.on("data", (b) => (log += b));
    },
    async kill() {
      if (!proc || proc.exitCode !== null) return;
      const p = proc;
      p.kill();
      await new Promise((r) => p.once("exit", r));
    },
    async move() {
      await relay.kill();
      port = await freePort();
      relay.url = `ws://127.0.0.1:${port}`;
      const from = log.length;
      relay.start();
      await listening(from);
    },
    // The data directory before the rest, which may end in "--" and a key
    // that begins with "-".
    cmd: (name, ...args) => execFileSync(relayBin, [name, "--data-dir", data, ...args], { encoding: "utf8" }).trim(),
  };
  relay.start();
  h.onCleanup(() => proc?.kill());
  // Its registry is made by then, which the commands need.
  await listening(0);
  return relay;
}

// The relay's hosted mode (relay/internal/hosted), built with its tag,
// taking test attestations: its origin is the URL devices sign.
// prebuilt: a relay binary built elsewhere, such as from an older commit.
// o.port and o.origin: a relay started again where one was (its data kept),
// or one that devices reach by another origin (a proxy in front of it).
export async function startHostedRelay(h: Harness, prebuilt?: string, o: { port?: number; origin?: string } = {}): Promise<{ origin: string; port: number; bin: string; log: () => string; kill(): Promise<void> }> {
  const bin = prebuilt ?? join(h.dir, "pirc-relay-hosted");
  if (!prebuilt) execFileSync("go", ["build", "-tags", "hosted", "-o", bin, "./cmd/pirc-relay"], { cwd: join(repo, "relay"), stdio: "inherit" });
  const port = o.port ?? (await freePort());
  const origin = o.origin ?? `ws://127.0.0.1:${port}`;
  let log = "";
  const proc = spawn(bin, ["serve-hosted", "--plaintext", "--listen", `127.0.0.1:${port}`, "--origin", origin, "--test-attestation", "--data-dir", join(h.dir, `hosted-relay-${port}`)], { stdio: ["ignore", "ignore", "pipe"] });
  proc.stderr!.on("data", (b) => (log += b));
  h.onCleanup(() => proc.kill());
  const deadline = Date.now() + 10_000;
  while (!log.includes("msg=listening")) {
    if (proc.exitCode !== null || Date.now() > deadline) throw new Error(`hosted relay did not start:\n${log}`);
    await sleep(20);
  }
  return {
    origin,
    port,
    bin,
    log: () => log,
    async kill() {
      if (proc.exitCode !== null) return;
      proc.kill();
      await new Promise((r) => proc.once("exit", r));
    },
  };
}

/** A real model for pi: provider/model, and the pi auth.json holding its provider's login. */
export interface RealModel {
  id: string;
  authFrom: string;
}

export interface Pi {
  // Its host.json.
  config: string;
  // The tmux session and window pi runs in, on the harness's own server;
  // or, with o.rex, the Rex session and tab, and pi's block.
  tmuxSession: string;
  tmuxWindow: string;
  rex?: { session: string; sessionId: string; window: string; block: string };
  work: string;
  logFile: string;
  keys(...k: string[]): void;
  screen(): string;
  // What the fake model was sent, one entry per request (fake-model.ts).
  modelRequests: ModelCall[];
}

// An interactive pi in tmux, with the extension, enrolled on the relay with
// hostToken, talking to a fake model.
// An empty hostToken starts a host that asks the relay's operator to
// approve it.
// extensions: more pi extensions to load beside PiRC's.
// relay: undefined for a host enrolled nowhere.
// o.extension: PiRC's extension to load, else PIRC_E2E_EXTENSION or the
// tree's; o.config: another pi's host.json, for a second install on the
// same machine.
export async function startPi(h: Harness, relay: Relay | undefined, hostToken: string, name = "pi", extensions: string[] = [], o: { extension?: string; config?: string; asPackage?: boolean; env?: Record<string, string>; rex?: RexServer; pircd?: boolean; model?: RealModel; mcp?: object } = {}): Promise<Pi> {
  const model = await startFakeModel();
  h.onCleanup(() => model.server.close());
  const agentDir = join(h.dir, `${name}-agent`);
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      fake: {
        baseUrl: model.url,
        api: "openai-completions",
        apiKey: "fake",
        models: [
          { id: "fake-1", input: ["text", "image"] },
          { id: "fake-2", name: "Fake Two", reasoning: true, contextWindow: 64000, input: ["text"] },
        ],
      },
    },
  }));
  // A real model: its provider's login copied from the person's pi, only
  // that one, into this pi's own folder.
  if (o.model) {
    const provider = o.model.id.split("/")[0]!;
    const auth = JSON.parse(readFileSync(o.model.authFrom, "utf8")) as Record<string, unknown>;
    if (!auth[provider]) throw new Error(`no login for ${provider} in ${o.model.authFrom}`);
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ [provider]: auth[provider] }), { mode: 0o600 });
  }
  // Anything older than the last reply can be compacted.
  // As a package, PiRC loads in every pi of this agent folder, as a person
  // has it installed: also in the pis it launches.
  const extension = o.extension || process.env.PIRC_E2E_EXTENSION || join(repo, "extension");
  // radiusIntroShown: pi 1.9 opens a sign-in dialog at its first start
  // otherwise, which takes the keys the tests type.
  // pi's MCP servers (its mcp.json), for a test of /mcp.
  if (o.mcp) writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(o.mcp));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1 }, radiusIntroShown: true, ...(o.asPackage && { packages: [extension], defaultProvider: "fake", defaultModel: "fake-1" }) }));
  const work = join(h.dir, `${name}-work`);
  mkdirSync(work);
  // An account folder and a key of its own, so that each pi is a host of
  // its own, with its own pircd (one per folder); o.pircd, its "pircd"
  // setting, else the default.
  const config = o.config ?? join(h.dir, `${name}-host`, "host.json");
  if (!o.config) {
    mkdirSync(dirname(config));
    writeFileSync(config, JSON.stringify({ ...(relay && { relay: relay.url }), label: `e2e-${name}`, keyFile: join(h.dir, `${name}-host.key`), ...(o.pircd !== undefined && { pircd: o.pircd }) }));
  }
  const logFile = join(h.dir, `${name}-extension.log`);
  const env = {
    // A Rex server of the test's own, if any: never the person's default.
    REX_SERVER: noRex(h.dir),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PIRC_CONFIG: config,
    PIRC_TOKEN: hostToken,
    PIRC_LOG: logFile,
    // pi runs on the node this test runs on, and starts pircd from source
    // with it, which takes --experimental-transform-types: another node
    // first on PATH (Node 26 refuses that flag) would leave pi without it.
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(":"),
    ...o.env,
  };
  const session = `pirc-e2e-${process.pid}-${name}`;
  // A release's staged package (sh/release.sh), else the source tree.
  const piArgs = [...(o.asPackage ? [] : ["-ne", "-e", extension]), ...extensions.flatMap((e) => ["-e", e]), "-ns", "-np", "-nc", "--model", o.model?.id ?? "fake/fake-1", "--session-dir", join(h.dir, `${name}-sessions`)];
  if (o.rex) return startInRex(h, o.rex, `pirc-test-${process.pid}-${name}`, `${name}-window`, work, { ...env, REX_SERVER: o.rex.address, ...o.env }, piArgs, { config, work, logFile, modelRequests: model.requests });
  // Each pi gets a tmux server of its own, by socket name: the tests often
  // run inside someone's tmux, where $TMUX would otherwise send every
  // command, cleanup included, to that server. -f /dev/null keeps their
  // configuration out of it, and the server, started from here, runs pi
  // with this process's PATH.
  const tmux = (...args: string[]) => ["-L", session, ...args];
  // The window is named after the pi, as a person names theirs: PiRC
  // reports the session and window pi runs in (docs/design.md, section 4).
  // Nor does the server get this process's Rex variables, which would
  // name the block of a Rex the tests run in.
  execFileSync("tmux", ["-f", "/dev/null", ...tmux("new-session", "-d", "-s", session, "-n", `${name}-window`, "-x", "160", "-y", "45", "-c", work, "env", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), "pi", ...piArgs)], { env: withoutRex(process.env) });
  // The server is gone already if pi quit (its only session ended): ask
  // first, and kill only one that is there, so that an error from
  // kill-server is never expected and never hidden. The socket name means
  // it can reach no other server. kill-server leaves the socket file
  // behind.
  h.onCleanup(() => {
    let running = true;
    try {
      execFileSync("tmux", tmux("has-session"), { stdio: "ignore" });
    } catch {
      running = false;
    }
    if (running) execFileSync("tmux", tmux("kill-server"));
    rmSync(join(process.env.TMUX_TMPDIR || "/tmp", `tmux-${process.getuid!()}`, session), { force: true });
  });
  return {
    config,
    tmuxSession: session,
    tmuxWindow: `${name}-window`,
    work,
    logFile,
    keys: (...k) => void execFileSync("tmux", tmux("send-keys", "-t", `=${session}:`, ...k)),
    screen: () => execFileSync("tmux", tmux("capture-pane", "-p", "-t", `=${session}:`), { encoding: "utf8" }),
    modelRequests: model.requests,
  };
}

/** An environment without Rex's variables, which name the Rex a test runs in. */
export function withoutRex(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of Object.keys(out)) if (k.startsWith("REX_")) delete out[k];
  return out;
}

/** A Rex server's address where none runs: Rex, so named, reaches no server of the person's. */
export function noRex(dir: string): string {
  return `unix://${dir}/no-rex.sock`;
}

/** A Rex server of a test's own, on its own socket, with no saved state. */
export interface RexServer {
  address: string;
  rex(...args: string[]): string;
}

// Rex as a test drives it: always its own server, never starting one.
export function rexServerAt(dir: string, h: Harness): RexServer {
  const address = `unix://${dir}/rex.sock`;
  const rex = (...args: string[]) => execFileSync("rex", ["--autostart=false", "-S", address, ...args], { encoding: "utf8", env: withoutRex(process.env), stdio: ["ignore", "pipe", "pipe"] });
  mkdirSync(join(dir, "state"), { recursive: true });
  writeFileSync(join(dir, "init.lua"), "return {}\n");
  // A server of its own, started from here, so that it runs pi with this
  // process's PATH; no config of the person's, nothing restored or saved.
  const server = spawn("rex", ["server", "run", "--listen", address, "--state-dir", join(dir, "state"), "--config", join(dir, "init.lua"), "--restore=false", "--log-level", "warn"], { env: withoutRex(process.env), stdio: ["ignore", "ignore", "inherit"], cwd: dir });
  h.onCleanup(async () => {
    if (server.exitCode !== null) return;
    rex("server", "stop");
    for (let i = 0; i < 50 && server.exitCode === null; i++) await sleep(100);
    if (server.exitCode === null) server.kill("SIGKILL");
  });
  return { address, rex };
}

/** Waits for a Rex server of the test's own to answer. */
export async function rexReady(r: RexServer): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      r.rex("whoami", "--json");
      return;
    } catch (e) {
      if (i > 50) throw e;
      await sleep(100);
    }
  }
}

// pi in a new Rex session of its own, its first tab named after it, run
// directly with the variables given.
function startInRex(h: Harness, r: RexServer, session: string, window: string, cwd: string, env: Record<string, string>, piArgs: string[], rest: Pick<Pi, "config" | "work" | "logFile" | "modelRequests">): Pi {
  const pi = execFileSync("sh", ["-c", "command -v pi"], { encoding: "utf8" }).trim();
  const made = JSON.parse(r.rex("new", session, `--window=${window}`, "--shell=none", "-c", cwd, ...Object.entries(env).flatMap(([k, v]) => ["--env", `${k}=${v}`]), "--json", "--", pi, ...piArgs)) as { session_id: string; initial_windows: { block_ids: string[] }[] };
  const block = made.initial_windows[0]!.block_ids[0]!;
  h.onCleanup(() => {
    if (JSON.parse(r.rex("ls", "--json")).sessions?.some((s: { session_id: string }) => s.session_id === made.session_id)) r.rex("kill", made.session_id);
  });
  // tmux's key names, as the tests give them.
  const key = (k: string) => (k === "Enter" ? "enter" : k === "Escape" ? "escape" : /^C-.$/.test(k) ? `ctrl+${k[2]!.toLowerCase()}` : undefined);
  return {
    ...rest,
    tmuxSession: "",
    tmuxWindow: "",
    rex: { session, sessionId: made.session_id, window, block },
    keys: (...k) => {
      for (const x of k) {
        const named = key(x);
        if (named) r.rex("send-key", "-b", block, named);
        else r.rex("send", "-b", block, x);
      }
    },
    screen: () => r.rex("capture", "-b", block, "--trim"),
  };
}
