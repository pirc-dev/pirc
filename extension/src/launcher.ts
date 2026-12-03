// The launcher (docs/design.md, section 4): a pi that only starts agents,
// so that a machine with no pi running can still get one from a client.
// It is off unless the person turns it on at the machine (/pirc launcher on,
// or node launcher.js enable), which installs a launchd agent or a systemd
// user unit running `node launcher.js run`. That keeps a pi with
// --pirc-launcher in the window "launcher" of the tmux session "pirc", on
// the person's default tmux server, so that the agents it starts open
// beside it there and `tmux attach -t pirc` shows them. It installs no code
// by itself unless the person chose so: then it runs `pi update` for
// PiRC's package only, once a day.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { runnable, runsPi } from "./launch.ts";

// pi's flag for a pi that only starts agents.
export const LAUNCHER_FLAG = "pirc-launcher";
export const TMUX_SESSION = "pirc";
export const LAUNCHER_WINDOW = "launcher";
// How often the supervisor looks for the launcher's window, and how often
// a launcher looks for a newer extension installed under it.
export const SUPERVISE_MS = 15_000;
export const UPDATE_CHECK_MS = 60_000;
// How often a launcher asks npm for the newest release.
export const RELEASE_CHECK_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const LABEL = "dev.pirc.launcher";
const UNIT = "pirc-launcher.service";

// What enabling records, beside host.json, for the supervisor to run.
export interface LauncherSettings {
  // The command that runs pi: its runtime and entry point.
  pi: string[];
  // The PATH pi gets, as the person's shell had it: a service's is bare.
  path: string;
  // pi's and PiRC's settings as the pi that turned it on had them (PI_*,
  // PIRC_*: its agent folder, PiRC's config), for the service and the
  // launcher's pi; never a one-time token or a launch's ID.
  env: Record<string, string>;
  // PiRC's install as pi names it (npm:pirc-extension, git:...), for
  // pi update.
  source: string;
  autoUpdate: boolean;
  // When pi update last ran, in milliseconds since the epoch.
  updatedAt?: number;
}

export type Exec = (cmd: string, args: string[], env?: NodeJS.ProcessEnv) => Promise<string>;
export const exec: Exec = (cmd, args, env = process.env) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: 120_000, encoding: "utf8" }, (err, out, stderr) => (err ? reject(new Error(`${cmd} ${args[0] ?? ""}: ${(stderr || err.message).trim()}`)) : resolve(out)));
  });

export function settingsPath(config: string): string {
  return join(dirname(config), "launcher.json");
}

export function readSettings(config: string): LauncherSettings | undefined {
  try {
    return JSON.parse(readFileSync(settingsPath(config), "utf8")) as LauncherSettings;
  } catch {
    return undefined;
  }
}

export function writeSettings(config: string, s: LauncherSettings): void {
  mkdirSync(dirname(config), { recursive: true, mode: 0o700 });
  writeFileSync(settingsPath(config), `${JSON.stringify(s, null, 2)}\n`, { mode: 0o600 });
}

// The settings to keep from an environment (LauncherSettings.env).
export function keptEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && /^(PI|PIRC)_/.test(k) && !["PIRC_TOKEN", "PIRC_LAUNCH", "PI_CODING_AGENT"].includes(k)) out[k] = v;
  }
  return out;
}

// The pi the supervisor keeps: no saved session, only starting agents.
export function launcherArgs(s: Pick<LauncherSettings, "pi">): string[] {
  return [...s.pi, "--no-session", `--${LAUNCHER_FLAG}`];
}

// One look: the launcher's window is made if missing, in the tmux session
// "pirc", which is made if missing. Says what it did.
export async function ensureLauncher(s: LauncherSettings, run: Exec = exec, env: NodeJS.ProcessEnv = process.env, check = runsPi): Promise<"running" | "started"> {
  // A service has no $TMUX; this one must not reach any server but the
  // person's default one.
  const e: NodeJS.ProcessEnv = { ...env, ...s.env, PATH: s.path };
  delete e.TMUX;
  delete e.TMUX_PANE;
  const home = env.HOME || homedir();
  const target = `=${TMUX_SESSION}`;
  let windows: string[] | undefined;
  try {
    windows = (await run("tmux", ["list-windows", "-t", target, "-F", "#{window_name}"], e)).split("\n");
  } catch {
    windows = undefined;
  }
  if (windows?.includes(LAUNCHER_WINDOW)) return "running";
  // tmux starts a window with its server's environment, not this one's.
  // What the saved command runs may have been upgraded since (runnable).
  const command = [...Object.entries(s.env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), "--", ...launcherArgs({ pi: await runnable(s.pi, e, check) })];
  if (windows === undefined) await run("tmux", ["new-session", "-d", "-s", TMUX_SESSION, "-n", LAUNCHER_WINDOW, "-c", home, ...command], e);
  else await run("tmux", ["new-window", "-d", "-t", `${target}:`, "-n", LAUNCHER_WINDOW, "-c", home, ...command], e);
  return "started";
}

// Whether pi update is due for PiRC's package, by the person's choice.
export function updateDue(s: LauncherSettings, now = Date.now()): boolean {
  return s.autoUpdate && (s.updatedAt === undefined || now - s.updatedAt >= DAY_MS);
}

// The version of the extension installed at `root` now, if it says.
export function installedVersion(root: string): string | undefined {
  try {
    const v = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

// Whether a launcher running `loaded` should restart for what is installed:
// a release that pi update replaced. A build from source never does.
export function newerInstalled(loaded: string, installed: string | undefined): boolean {
  return loaded !== "dev" && installed !== undefined && installed !== loaded;
}

// Whether release `latest` is newer than `loaded`, by major, minor and
// patch, then a release over its own pre-releases. A build from source,
// or a version not of that shape, is never behind.
export function newerRelease(latest: string, loaded: string): boolean {
  const parse = (v: string) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(-[^+]*)?(\+.*)?$/.exec(v.trim());
    return m ? { n: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] !== undefined } : undefined;
  };
  const a = parse(latest);
  const b = parse(loaded);
  if (!a || !b || a.pre) return false;
  for (let i = 0; i < 3; i++) if (a.n[i] !== b.n[i]) return a.n[i]! > b.n[i]!;
  return b.pre;
}

// The newest release on npm, for an install from npm; undefined if it
// cannot be told. Nothing about the machine is sent.
export async function latestOnNpm(source: string, get: typeof fetch = fetch): Promise<string | undefined> {
  const m = /^npm:((?:@[^/]+\/)?[^@/]+)$/.exec(source);
  if (!m) return undefined;
  try {
    const r = await get(`https://registry.npmjs.org/${m[1]}/latest`, { signal: AbortSignal.timeout(15_000) });
    if (!r.ok) return undefined;
    const v = ((await r.json()) as { version?: unknown }).version;
    return typeof v === "string" ? v : undefined;
  } catch {
    return undefined;
  }
}

// The service files, for macOS and Linux. Stopping the service stops only
// the supervisor: a tmux server it started, with the agents in it, is the
// person's and goes on (systemd's KillMode=process; launchd's
// AbandonProcessGroup).
export function launchdPlist(command: string[], env: Record<string, string>, log: string): string {
  const x = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const args = command.map((a) => `    <string>${x(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${x(k)}</key>\n    <string>${x(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${x(log)}</string>
  <key>StandardErrorPath</key>
  <string>${x(log)}</string>
</dict>
</plist>
`;
}

export function systemdUnit(command: string[], env: Record<string, string>): string {
  const q = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
  return `[Unit]
Description=PiRC: starts pi agents for clients

[Service]
ExecStart=${command.map(q).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=10
KillMode=process

[Install]
WantedBy=default.target
`;
}

// Where the service file goes, by platform.
export function serviceFile(platform = process.platform, home = homedir()): string {
  return platform === "darwin" ? join(home, "Library", "LaunchAgents", `${LABEL}.plist`) : join(home, ".config", "systemd", "user", UNIT);
}

// The command the service runs: launcher.js beside the published bundle,
// or the source, run as the tests run it.
export function superviseCommand(root: string, node = process.execPath): string[] {
  const bundle = join(root, "launcher.js");
  if (existsSync(bundle)) return [node, bundle, "run"];
  return [node, "--experimental-transform-types", "--no-warnings", join(root, "launcher-cli.ts"), "run"];
}

// Installs and starts the service. Returns what to tell the person.
export async function enable(o: { config: string; settings: LauncherSettings; root: string; run?: Exec; platform?: NodeJS.Platform; home?: string; uid?: number }): Promise<string> {
  const run = o.run ?? exec;
  const platform = o.platform ?? process.platform;
  const home = o.home ?? homedir();
  writeSettings(o.config, o.settings);
  const command = superviseCommand(o.root);
  const file = serviceFile(platform, home);
  mkdirSync(dirname(file), { recursive: true });
  const updates = o.settings.autoUpdate ? "PiRC updates itself daily" : "you update it with pi update";
  if (platform === "darwin") {
    const domain = `gui/${o.uid ?? process.getuid?.() ?? 0}`;
    // A copy started before is replaced.
    await run("launchctl", ["bootout", `${domain}/${LABEL}`]).catch(() => "");
    writeFileSync(file, launchdPlist(command, { PATH: o.settings.path, ...o.settings.env }, join(home, "Library", "Logs", "pirc-launcher.log")));
    await run("launchctl", ["bootstrap", domain, file]);
    return `pirc: this computer now starts agents for your devices, in tmux session "${TMUX_SESSION}" (${updates}); /pirc launcher off stops it`;
  }
  writeFileSync(file, systemdUnit(command, { PATH: o.settings.path, ...o.settings.env }));
  await run("systemctl", ["--user", "daemon-reload"]);
  await run("systemctl", ["--user", "enable", UNIT]);
  // A copy started before is replaced.
  await run("systemctl", ["--user", "restart", UNIT]);
  return `pirc: this computer now starts agents for your devices, in tmux session "${TMUX_SESSION}" (${updates}); it runs while you are logged in, unless loginctl enable-linger is on; /pirc launcher off stops it`;
}

// Stops and removes the service, and the launcher's window. The agents it
// started go on in their windows.
export async function disable(o: { config: string; run?: Exec; platform?: NodeJS.Platform; home?: string; uid?: number }): Promise<string> {
  const run = o.run ?? exec;
  const platform = o.platform ?? process.platform;
  const file = serviceFile(platform, o.home ?? homedir());
  if (platform === "darwin") await run("launchctl", ["bootout", `gui/${o.uid ?? process.getuid?.() ?? 0}/${LABEL}`]).catch(() => "");
  else {
    await run("systemctl", ["--user", "disable", "--now", UNIT]).catch(() => "");
    rmSync(file, { force: true });
    await run("systemctl", ["--user", "daemon-reload"]).catch(() => "");
  }
  rmSync(file, { force: true });
  rmSync(settingsPath(o.config), { force: true });
  const e = { ...process.env };
  delete e.TMUX;
  delete e.TMUX_PANE;
  await run("tmux", ["kill-window", "-t", `=${TMUX_SESSION}:=${LAUNCHER_WINDOW}`], e).catch(() => "");
  return "pirc: this computer no longer starts agents for your devices; the agents it started go on";
}

export function enabled(config: string, platform = process.platform, home = homedir()): boolean {
  return existsSync(serviceFile(platform, home)) && readSettings(config) !== undefined;
}
