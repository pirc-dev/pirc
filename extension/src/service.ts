// The launcher's service with pircd on (docs/design.md, section 4, "The
// launcher"): with "launcher": true in host.json, launchd or systemd runs
// pircd from login, and it never idles out. One item per account folder,
// named with the same <id> as pircd's folders (dev.pirc.pircd.<id>,
// pirc-pircd-<id>.service), passing PIRC_CONFIG. Node is found through
// the saved PATH at each start (/usr/bin/env node), so an upgraded Node
// does not stop it. It is restarted only after a failure: pircd exits 75
// to be started again, 0 to stay down. Stopping it stops only pircd: a
// tmux server it started, with the agents in it, goes on.
//
// Pis install or remove the item to match the setting, start it when no
// pircd answers, and move a computer from the launcher before pircd (a pi
// kept in tmux by launcher.js run) to this.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { lockConfig, rewriteConfig, type LauncherService } from "./config.ts";
import { disable as disableOld, exec, readSettings as readOldSettings, serviceFile as oldServiceFile, type Exec } from "./launcher.ts";
import { pircdCommand } from "./pircd/link.ts";

export const label = (id: string) => `dev.pirc.pircd.${id}`;
export const unit = (id: string) => `pirc-pircd-${id}.service`;
// In pircd's environment when the service runs it.
export const SERVICE_ENV = "PIRC_PIRCD_SERVICE";
// pircd's exit asking its service manager to start it again.
export const EXIT_RESTART = 75;

/**
 * Whether pis may touch the service manager here: PIRC_SERVICE_MANAGER=none
 * says no (a container with none, a test), and pircd is then always
 * started by a pi, as with the launcher off.
 */
export function managed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PIRC_SERVICE_MANAGER !== "none";
}

export interface ServiceOptions {
  id: string;
  config: string;
  // The extension's root: pircd.js, or pircd-cli.ts from source.
  root: string;
  service: LauncherService;
  // pircd's log, where the service writes its output too.
  log: string;
  run?: Exec;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
  // Restart a running pircd: /pirc pircd restart, pointing it at this install.
  restart?: boolean;
}

type Where = Pick<ServiceOptions, "id" | "run" | "platform" | "home" | "uid">;

export function serviceFile(id: string, platform = process.platform, home = homedir()): string {
  return platform === "darwin" ? join(home, "Library", "LaunchAgents", `${label(id)}.plist`) : join(home, ".config", "systemd", "user", unit(id));
}

export function installed(id: string, platform = process.platform, home = homedir()): boolean {
  return existsSync(serviceFile(id, platform, home));
}

// What the service runs: pircd under the node the saved PATH finds.
export function serviceCommand(root: string): string[] {
  return ["/usr/bin/env", ...pircdCommand(root, "node")];
}

export function serviceEnv(o: Pick<ServiceOptions, "config" | "service">): Record<string, string> {
  const env: Record<string, string> = { PATH: o.service.path, PIRC_CONFIG: o.config, [SERVICE_ENV]: "1" };
  // pircd turned on by the variable rather than host.json, and where the
  // person's default tmux server is.
  for (const k of ["PIRC_PIRCD", "TMUX_TMPDIR"]) if (o.service.env[k]) env[k] = o.service.env[k];
  return env;
}

const xml = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function launchdPlist(id: string, command: string[], env: Record<string, string>, log: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label(id)}</string>
  <key>ProgramArguments</key>
  <array>
${command.map((a) => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key>\n    <string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>1</integer>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

// steps: systemd 254 and later, which retries ever more slowly.
export function systemdUnit(command: string[], env: Record<string, string>, steps: boolean): string {
  const q = (v: string) => `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
  return `[Unit]
Description=PiRC: pircd, this computer's endpoint, starting agents for your devices
StartLimitIntervalSec=0

[Service]
ExecStart=${command.map(q).join(" ")}
${Object.entries(env).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join("\n")}
Restart=on-failure
RestartSec=1
${steps ? "RestartSteps=10\nRestartMaxDelaySec=60\n" : ""}KillMode=process

[Install]
WantedBy=default.target
`;
}

async function systemdSteps(run: Exec): Promise<boolean> {
  try {
    const m = /systemd (\d+)/.exec(await run("systemctl", ["--version"]));
    return m !== null && Number(m[1]) >= 254;
  } catch {
    return false;
  }
}

/** Writes the item for this install and starts it; one already there is replaced. */
export async function install(o: ServiceOptions): Promise<void> {
  const run = o.run ?? exec;
  const platform = o.platform ?? process.platform;
  const file = serviceFile(o.id, platform, o.home);
  mkdirSync(dirname(file), { recursive: true });
  const command = serviceCommand(o.root);
  const env = serviceEnv(o);
  if (platform === "darwin") {
    const domain = `gui/${o.uid ?? process.getuid?.() ?? 0}`;
    await run("launchctl", ["bootout", `${domain}/${label(o.id)}`]).catch(() => "");
    writeFileSync(file, launchdPlist(o.id, command, env, o.log));
    await run("launchctl", ["bootstrap", domain, file]);
    return;
  }
  writeFileSync(file, systemdUnit(command, env, await systemdSteps(run)));
  await run("systemctl", ["--user", "daemon-reload"]);
  await run("systemctl", ["--user", "enable", unit(o.id)]);
  if (o.restart) await run("systemctl", ["--user", "restart", unit(o.id)]);
  else await start(o);
}

/** Stops and removes the item. pircd's stop tells the pis to start their own. */
export async function remove(o: Where): Promise<void> {
  const run = o.run ?? exec;
  const platform = o.platform ?? process.platform;
  const file = serviceFile(o.id, platform, o.home);
  // None there: asking the manager about it would leave a stub behind.
  if (!existsSync(file)) return;
  if (platform === "darwin") await run("launchctl", ["bootout", `gui/${o.uid ?? process.getuid?.() ?? 0}/${label(o.id)}`]).catch(() => "");
  else await run("systemctl", ["--user", "disable", "--now", unit(o.id)]).catch(() => "");
  rmSync(file, { force: true });
  if (platform !== "darwin") await run("systemctl", ["--user", "daemon-reload"]).catch(() => "");
}

/** Starts the service, also after it failed or was stopped; a running one is left as it is. */
export async function start(o: Where): Promise<void> {
  const run = o.run ?? exec;
  if ((o.platform ?? process.platform) === "darwin") {
    await run("launchctl", ["kickstart", `gui/${o.uid ?? process.getuid?.() ?? 0}/${label(o.id)}`]);
    return;
  }
  await run("systemctl", ["--user", "reset-failed", unit(o.id)]).catch(() => "");
  await run("systemctl", ["--user", "start", unit(o.id)]);
}

/** Whether the launcher from before pircd (launcher.js run) is installed. */
export function oldInstalled(platform = process.platform, home = homedir()): boolean {
  return existsSync(oldServiceFile(platform, home));
}

/**
 * Moves this computer from the launcher before pircd, when its settings
 * (launcher.json) sit beside this host.json: under host.json's lock, its
 * settings go into host.json with "launcher": true, pircd's item is
 * installed, and the old item is removed last, with the old launcher pi's
 * tmux window, so older apps never see two launchers. Says what it did,
 * or nothing when there was nothing to move.
 */
export async function migrate(o: Omit<ServiceOptions, "service">): Promise<string | undefined> {
  const platform = o.platform ?? process.platform;
  if (!oldInstalled(platform, o.home)) return undefined;
  const release = lockConfig(o.config);
  try {
    // Looked at again under the lock: another pi may have moved it.
    const old = readOldSettings(o.config);
    if (!old || !oldInstalled(platform, o.home)) return undefined;
    const service: LauncherService = { pi: old.pi, path: old.path, env: old.env, source: old.source, autoUpdate: old.autoUpdate, ...(old.updatedAt !== undefined ? { updatedAt: old.updatedAt } : {}) };
    rewriteConfig((f) => ({ ...f, launcher: true, launcherService: service }), o.config);
    await install({ ...o, service });
    // The old item last: it stops only its supervisor; the window goes too.
    await disableOld({ config: o.config, run: o.run, platform, home: o.home, uid: o.uid });
    return "pirc: the launcher now runs inside pircd; the old launcher's service and window were removed";
  } finally {
    release();
  }
}
