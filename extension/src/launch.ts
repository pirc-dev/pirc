// Opening a new pi beside this one, for a client's Launch: a new Rex tab in
// pi's Rex session, a new herdr tab in its workspace, a new tmux window in
// its tmux session, or what another pi extension gives through the pirc:launcher event (docs/design.md, section
// 4). The new pi is started like this one, and told which request it
// answers (PIRC_LAUNCH), so that the client can open it.
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { herdrPane, herdrSession, run } from "./place.ts";
import { rexBin, rexHere, rexNewTab, rexStarted, type RexAt } from "./rex.ts";

// How long a multiplexer has to open the window.
const LAUNCH_MS = 5000;

// How long a new pi is watched after its window opens: one that has
// closed by then did not start, and the launch fails with that rather
// than the client waiting for it to connect.
export const STARTED_MS = 2000;

// The variable that tells a launched pi the request it answers.
export const LAUNCH_ENV = "PIRC_LAUNCH";

export const LAUNCHER_EVENT = "pirc:launcher";

// What opens a new pi. launch() resolves once it is opened, or rejects
// with why it could not be; the new pi needs only to run the command in
// the folder with the variables added. name is what to call its window,
// if anything ("" leaves it to the launcher).
export interface Launcher {
  // Announced: "rex", "tmux", "herdr", or what the extension calls it.
  name: string;
  // In words for the person (SessionAnnouncement.launcher_label and
  // launcher_description); the name, and a line from the place, if not
  // given.
  label?: string;
  description?: string;
  // Why it cannot launch now, in words for the person
  // (SessionAnnouncement.launcher_unavailable); it is then not offered.
  unavailable?: string;
  launch(o: { cwd: string; command: string[]; env: Record<string, string>; name: string }): Promise<void>;
}

// What another extension may emit on pirc:launcher: a launcher, false to
// turn launching off, or null to hand back to the built-in ones.
export function parseLauncher(data: unknown): Launcher | undefined | null {
  if (data === null) return null;
  if (data === false) return undefined;
  const l = data as Partial<Launcher> | undefined;
  if (typeof l?.name !== "string" || !l.name.trim() || typeof l.launch !== "function") {
    throw new Error("pirc:launcher takes { name, label?, description?, launch({ cwd, command, env, name }) }, false, or null");
  }
  const launch = l.launch.bind(l);
  const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, max) : undefined);
  return { name: l.name.trim().slice(0, 64), label: text(l.label, 64), description: text(l.description, 120), launch: async (o) => void (await launch(o)) };
}

// The command that runs this pi again: its runtime and entry point, else
// pi from the PATH.
export function piCommand(argv = process.argv, execPath = process.execPath): string[] {
  const entry = argv[1];
  return entry && existsSync(entry) ? [execPath, entry] : ["pi"];
}

// Whether a command runs pi: it answers pi --version. Anything that runs
// under it can have changed since this pi started: a package manager can
// upgrade the runtime, replacing what the old one needs while it is still
// on disk (Homebrew, with Node's libraries), or pi, which a runtime too old
// for it then refuses.
export function runsPi(command: string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) =>
    execFile(command[0]!, [...command.slice(1), "--version"], { env, timeout: LAUNCH_MS, encoding: "utf8" }, (err, _out, stderr) =>
      resolve(err ? (stderr.trim().split("\n")[0] || err.message).slice(0, 300) : undefined),
    ),
  );
}

// A program on the PATH, as the full path that finds it there: a link
// such as /opt/homebrew/bin/node, which follows upgrades, where a
// runtime's own path names one version.
export function onPath(name: string, path = ""): string | undefined {
  for (const dir of path.split(":")) {
    if (!dir.startsWith("/")) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

// The command to run pi with now, the first of these that runs pi:
// piCommand's, this runtime and entry point; the entry point under the
// runtime of that name on the PATH; the entry point alone, whose first
// line names its runtime; pi from the PATH. Each is a full path, as the
// new pi's terminal can have another PATH. Fails, saying why the first
// did not, when none does.
export async function runnable(command: string[], env: NodeJS.ProcessEnv = process.env, check = runsPi): Promise<string[]> {
  const [runtime, entry, ...rest] = command;
  const tries: string[][] = [command];
  if (runtime && entry && !rest.length) {
    const named = onPath(basename(runtime), env.PATH);
    if (named && named !== runtime) tries.push([named, entry]);
    tries.push([entry]);
  }
  const pi = onPath("pi", env.PATH);
  if (pi) tries.push([pi]);
  // Why the first failed: this pi's own command, the one that matters.
  let why: string | undefined;
  const seen = new Set<string>();
  for (const t of tries) {
    const key = t.join("\0");
    if (seen.has(key)) continue;
    seen.add(key);
    const problem = await check(t, env);
    if (problem === undefined) return t;
    why ??= problem;
  }
  throw new Error(`pi does not start here: ${why}`);
}

// The variables the new pi gets beyond its terminal's own: pi's and
// PiRC's settings as this pi has them (PI_*, PIRC_*), so that it uses the
// same agent folder and relay, but no one-time token, no launch of its own,
// and not the mark pi sets for what it runs (PI_CODING_AGENT, which pi sets
// on itself too); the Rex server it names (REX_SERVER), which a new tab in
// Rex replaces with its own; then the launch's.
export function launchEnv(env: NodeJS.ProcessEnv, launchId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || !(/^(PI|PIRC)_/.test(k) || k === "REX_SERVER") || k === "PIRC_TOKEN" || k === LAUNCH_ENV || k === "PI_CODING_AGENT") continue;
    out[k] = v;
  }
  out[LAUNCH_ENV] = launchId;
  return out;
}

// A folder as a client gives it: a leading ~ is the home directory. Why it
// cannot be launched in, if so.
export function launchFolder(cwd: string, home = homedir()): { path: string } | { problem: string } {
  const given = cwd.trim();
  if (!given) return { problem: "no folder given" };
  const path = given === "~" ? home : given.startsWith("~/") ? join(home, given.slice(2)) : given;
  if (!path.startsWith("/")) return { problem: `not a full path: ${given}` };
  try {
    if (!statSync(path).isDirectory()) return { problem: `not a folder: ${path}` };
  } catch {
    return { problem: `no such folder: ${path}` };
  }
  return { path };
}

// What a launcher's new agent opens as, in one line, from where this pi
// runs, when the launcher does not say.
export function launcherDescription(l: Launcher, place: { kind: string; group: string } | undefined): string {
  if (l.description) return l.description;
  if (place?.group && l.name === "rex") return `a tab in Rex session ${place.group}`;
  if (place?.group && l.name === "tmux") return `a window in tmux session ${place.group}`;
  if (place?.group && l.name === "herdr") return `a tab in herdr workspace ${place.group}`;
  return "";
}

// A window's name as a client gives it: one line, without control
// characters, and not too long for a status bar.
export function launchName(name: string): string {
  return name.replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 64);
}

// A new window after pi's, in pi's tmux session and server ($TMUX), left
// in the background so that the terminal stays where it is. new-window
// takes a window, not a pane, so pi's pane's window is asked for first.
// A name given turns tmux's automatic renaming off for that window; tmux
// expands formats in it, so a # is doubled to stay one. A pi that does not
// start closes its window (or leaves it dead, with remain-on-exit), which
// is looked for STARTED_MS later.
export function tmuxLauncher(env: NodeJS.ProcessEnv, exec = run, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Launcher | undefined {
  const pane = env.TMUX_PANE;
  if (!env.TMUX || !pane) return undefined;
  return {
    name: "tmux",
    label: "new tmux window",
    async launch({ cwd, command, env: extra, name }) {
      const window = (await exec("tmux", ["display-message", "-p", "-t", pane, "#{window_id}"], env)).trim();
      if (!window) throw new Error("tmux did not say which window pi is in");
      const vars = Object.entries(extra).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
      const named = name ? ["-n", name.replaceAll("#", "##")] : [];
      // The folder too is expanded as a format, where #(...) runs a command.
      const opened = (await exec("tmux", ["new-window", "-d", "-a", "-P", "-F", "#{pane_id}", "-t", window, ...named, "-c", cwd.replaceAll("#", "##"), ...vars, "--", ...command], env)).trim();
      if (!opened) return;
      await wait(STARTED_MS);
      // A pane that has gone answers for no pane: its own ID comes back
      // only while it is there.
      let dead: string;
      try {
        const [id, ...rest] = (await exec("tmux", ["display-message", "-p", "-t", opened, "#{pane_id} #{pane_dead} #{pane_dead_status}"], env)).trim().split(" ");
        dead = id === opened ? rest.join(" ") : "1";
      } catch {
        dead = "1";
      }
      if (dead.startsWith("1")) {
        const status = dead.split(" ")[1];
        throw new Error(`pi closed as soon as it started${status ? `, with status ${status}` : ""}; start pi by hand in that folder to see why`);
      }
    },
  };
}

// A new tab in pi's herdr workspace, not focused, labelled with the name
// if given (herdr's layout.apply).
export function herdrLauncher(env: NodeJS.ProcessEnv, connect = herdrSession): Launcher | undefined {
  const at = herdrPane(env);
  if (!at) return undefined;
  return {
    name: "herdr",
    label: "new herdr tab",
    async launch({ cwd, command, env: extra, name }) {
      const h = connect(at.socket);
      const timer = setTimeout(() => h.close(), LAUNCH_MS);
      try {
        const { pane } = (await h.ask("pane.current", { caller_pane_id: at.paneId })) as { pane?: { workspace_id?: string } };
        if (!pane?.workspace_id) throw new Error("herdr did not say which workspace pi is in");
        await h.ask("layout.apply", { workspace_id: pane.workspace_id, ...(name ? { tab_label: name } : {}), focus: false, root: { type: "pane", cwd, command, env: extra } });
      } finally {
        clearTimeout(timer);
        h.close();
      }
    },
  };
}

// The tools' runner for launching, with launching's time.
const runLaunch = (cmd: string, args: string[], env: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    execFile(cmd, args, { env, timeout: LAUNCH_MS, encoding: "utf8" }, (err, out, stderr) => (err ? reject(new Error((stderr || err.message).trim().split("\n")[0])) : resolve(out))),
  );

// A new tab in pi's Rex session, in the background, labelled with the
// name if given, once pi is found to run in its block (rex.ts, rexHere).
// The block is asked for again at each launch: the tab opens in the
// session that holds it then, by IDs.
export function rexLauncher(env: NodeJS.ProcessEnv, at: RexAt | undefined, exec = runLaunch, wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), here = rexHere): Launcher | undefined {
  if (!at) return undefined;
  return {
    name: "rex",
    label: "new Rex tab",
    async launch({ cwd, command, env: extra, name }) {
      const now = await here(env, exec);
      if (!now) throw new Error("pi's Rex block has gone");
      const rex = rexBin(env);
      if (!rex) throw new Error("Rex's command is not on pi's PATH");
      const block = await rexNewTab(exec, rex, env, now.server, now.block, { cwd, command, env: extra, name });
      await rexStarted(exec, rex, env, now.server, block, () => wait(STARTED_MS));
    },
  };
}

// Rex's first, when pi runs in it; then herdr's before tmux's, since herdr
// can run inside tmux and is then the nearer, as for the place.
export function builtInLauncher(env: NodeJS.ProcessEnv = process.env, rex?: RexAt): Launcher | undefined {
  return rexLauncher(env, rex) ?? herdrLauncher(env) ?? tmuxLauncher(env);
}

// The process's launcher: given by another extension, else built in.
export class LauncherChoice {
  private given: { launcher: Launcher | undefined } | undefined;

  // builtIn: the built-in one now, as where pi runs is found.
  constructor(
    private readonly onChange: () => void,
    private readonly builtIn: () => Launcher | undefined = () => builtInLauncher(),
  ) {}

  get current(): Launcher | undefined {
    return this.given ? this.given.launcher : this.builtIn();
  }

  // From the pirc:launcher event.
  give(data: unknown): void {
    const before = this.current?.name ?? "";
    const l = parseLauncher(data);
    this.given = l === null ? undefined : { launcher: l };
    if ((this.current?.name ?? "") !== before) this.onChange();
  }
}
