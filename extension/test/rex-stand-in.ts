// A stand-in for Rex's command, for the calls PiRC makes: it keeps
// sessions, tabs and blocks, answers in Rex's JSON, and refuses a call
// that could reach another server (autostart left on) or names another.
import type { Run } from "../src/rex.ts";

interface Block {
  id: string;
  label: string;
  pid?: number;
  exit?: number;
  cwd?: string;
  command?: string[];
  env?: Record<string, string>;
  shell?: string;
}
interface Window {
  id: string;
  label: string;
  blocks: Block[];
}
interface Session {
  id: string;
  label: string;
  windows: Window[];
}

export class RexStandIn {
  readonly sessions: Session[] = [];
  readonly calls: string[][] = [];
  // Off: as no server answering there.
  up = true;
  // What a new block's program does: runs (a pid), or exits at once.
  exitsWith: number | undefined;
  private n = 0;

  constructor(readonly endpoint = "unix:///run/rex-test/server.sock") {}

  private id(kind: string): string {
    return `${kind}:0000-${String(++this.n).padStart(4, "0")}`;
  }

  /** A session with one tab and one block running pid, as Rex makes it. */
  session(label: string, window = "shell", pid?: number): { session: Session; block: Block } {
    const block: Block = { id: this.id("block"), label: "shell", pid };
    const session: Session = { id: this.id("session"), label, windows: [{ id: this.id("window"), label: window, blocks: [block] }] };
    this.sessions.push(session);
    return { session, block };
  }

  private findBlock(target: string): { s: Session; w: Window; b: Block } | undefined {
    for (const s of this.sessions) for (const w of s.windows) for (const b of w.blocks) if (b.id === target) return { s, w, b };
    return undefined;
  }

  private findSession(target: string): Session | undefined {
    return this.sessions.find((s) => s.id === target) ?? this.findBlock(target)?.s;
  }

  private open(o: { cwd?: string; command: string[]; env: Record<string, string>; shell?: string }): Block {
    const b: Block = { id: this.id("block"), label: "shell", cwd: o.cwd, command: o.command, env: o.env, shell: o.shell };
    if (this.exitsWith === undefined) b.pid = 90000 + this.n;
    else b.exit = this.exitsWith;
    return b;
  }

  readonly run: Run = async (cmd, all) => {
    this.calls.push([cmd, ...all]);
    const args = [...all];
    if (args.shift() !== "--autostart=false") throw new Error("stand-in: a call with autostart on");
    if (args[0] === "-S") {
      args.shift();
      if (args.shift() !== this.endpoint) throw new Error("Error: no Rex server is running there, and autostart is disabled");
    }
    if (!this.up) throw new Error("Error: no Rex server is running, and autostart is disabled");
    const dash = args.indexOf("--");
    const command = dash >= 0 ? args.slice(dash + 1) : [];
    const opts = dash >= 0 ? args.slice(0, dash) : args;
    const flag = (name: string) => {
      const i = opts.indexOf(name);
      return i >= 0 ? opts[i + 1] : undefined;
    };
    const envs = () => {
      const out: Record<string, string> = {};
      opts.forEach((o, i) => {
        if (o === "--env") {
          const [k, ...v] = opts[i + 1]!.split("=");
          out[k!] = v.join("=");
        }
      });
      return out;
    };
    const what = opts.slice(0, 2).join(" ");
    if (opts[0] === "whoami") return JSON.stringify({ endpoint: this.endpoint });
    if (opts[0] === "ls") return JSON.stringify({ sessions: this.sessions.map((s) => ({ session_id: s.id, label: s.label })) });
    if (what === "session inspect") {
      const s = this.findSession(opts[2]!);
      if (!s) throw new Error(`Error: session target "${opts[2]}" not found`);
      return JSON.stringify({ session_id: s.id, label: s.label, windows: s.windows.map((w) => ({ window_id: w.id, label: w.label, layers: [{ blocks: w.blocks.map((b) => ({ block_id: b.id, label: b.label })) }] })) });
    }
    if (what === "block call") {
      const f = this.findBlock(flag("-b")!);
      if (!f) throw new Error(`Error: block target "${flag("-b")}" not found`);
      return JSON.stringify({ last_exit: f.b.exit === undefined ? null : { exit_code: f.b.exit }, ...(f.b.pid ? { child: { pid: f.b.pid } } : {}) });
    }
    if (what === "window new") {
      const s = this.findSession(flag("-s")!);
      if (!s) throw new Error(`Error: session target "${flag("-s")}" not found`);
      const b = this.open({ cwd: flag("-c"), command, env: envs(), shell: opts.find((o) => o.startsWith("--shell"))?.split("=")[1] });
      const w: Window = { id: this.id("window"), label: `Window ${this.n}`, blocks: [b] };
      s.windows.push(w);
      return JSON.stringify({ window_id: w.id, block_ids: [b.id] });
    }
    if (what === "window rename") {
      if (dash < 0) throw new Error("stand-in: a label not after --");
      const [id, label] = command;
      const w = this.sessions.flatMap((s) => s.windows).find((x) => x.id === id);
      if (!w) throw new Error(`Error: window target "${id}" not found`);
      w.label = label!;
      return "";
    }
    if (opts[0] === "new") {
      const label = opts[1]!;
      const b = this.open({ cwd: flag("-c"), command, env: envs(), shell: opts.find((o) => o.startsWith("--shell"))?.split("=")[1] });
      const window = opts.find((o) => o.startsWith("--window="))?.slice("--window=".length) ?? "Window";
      const s: Session = { id: this.id("session"), label, windows: [{ id: this.id("window"), label: window, blocks: [b] }] };
      this.sessions.push(s);
      return JSON.stringify({ session_id: s.id, initial_windows: [{ window_id: s.windows[0]!.id, block_ids: [b.id] }] });
    }
    throw new Error(`stand-in: rex ${all.join(" ")} is not known here`);
  };

  /** The run for rexHere: Rex's calls, and ps giving this chain of processes (child first). */
  withPs(chain: number[]): Run {
    return async (cmd, args, env) => {
      if (cmd === "ps") return chain.map((p, i) => `${p} ${chain[i + 1] ?? 1}`).join("\n") + "\n1 0\n";
      return this.run(cmd, args, env);
    };
  }

  block(id: string): Block | undefined {
    return this.findBlock(id)?.b;
  }
}
