// The launcher's service (launcher.ts): the tmux window it keeps, the
// service files, updates by the person's choice only, and turning it on
// and off.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { disable, enable, enabled, ensureLauncher, installedVersion, keptEnv, latestOnNpm, launchdPlist, newerInstalled, newerRelease, readSettings, serviceFile, systemdUnit, updateDue, type Exec, type LauncherSettings } from "../src/launcher.ts";

const settings: LauncherSettings = { pi: ["/usr/bin/node", "/opt/pi/cli.js"], path: "/opt/bin:/usr/bin", env: { PIRC_CONFIG: "/c/host.json" }, source: "npm:pirc-extension", autoUpdate: false };

function recorder(answers: (cmd: string, args: string[]) => string | Error = () => "") {
  const calls: { cmd: string; args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const run: Exec = async (cmd, args, env) => {
    calls.push({ cmd, args, env });
    const a = answers(cmd, args);
    if (a instanceof Error) throw a;
    return a;
  };
  return { calls, run };
}

test("the launcher's window is made in the tmux session pirc, on the default server, only when missing", async () => {
  const none = recorder((_c, args) => (args[0] === "list-windows" ? new Error("can't find session") : ""));
  assert.equal(await ensureLauncher(settings, none.run, { HOME: "/home/a", TMUX: "/tmp/other,1,0", TMUX_PANE: "%3" }, async () => undefined), "started");
  const made = none.calls[1]!;
  assert.deepEqual(made.args, ["new-session", "-d", "-s", "pirc", "-n", "launcher", "-c", "/home/a", "-e", "PIRC_CONFIG=/c/host.json", "--", "/usr/bin/node", "/opt/pi/cli.js", "--no-session", "--pirc-launcher"]);
  assert.equal(made.env?.TMUX, undefined);
  assert.equal(made.env?.TMUX_PANE, undefined);
  assert.equal(made.env?.PATH, "/opt/bin:/usr/bin");

  const other = recorder((_c, args) => (args[0] === "list-windows" ? "web\nnotes\n" : ""));
  assert.equal(await ensureLauncher(settings, other.run, { HOME: "/home/a" }, async () => undefined), "started");
  assert.deepEqual(other.calls[1]!.args.slice(0, 5), ["new-window", "-d", "-t", "=pirc:", "-n"]);

  const there = recorder((_c, args) => (args[0] === "list-windows" ? "web\nlauncher\n" : ""));
  assert.equal(await ensureLauncher(settings, there.run, { HOME: "/home/a" }, async () => undefined), "running");
  assert.equal(there.calls.length, 1);

  // A saved command that no longer runs pi: the next that does, here
  // the entry point alone, looked at with the saved PATH.
  const stale = recorder((_c, args) => (args[0] === "list-windows" ? "web\n" : ""));
  const paths: (string | undefined)[] = [];
  const entryAlone = async (t: string[], e: NodeJS.ProcessEnv) => (paths.push(e.PATH), t.length === 1 && t[0] === "/opt/pi/cli.js" ? undefined : "dyld: Library not loaded");
  assert.equal(await ensureLauncher(settings, stale.run, { HOME: "/home/a" }, entryAlone), "started");
  assert.deepEqual(stale.calls[1]!.args.slice(-4), ["--", "/opt/pi/cli.js", "--no-session", "--pirc-launcher"]);
  assert.ok(paths.every((p) => p === "/opt/bin:/usr/bin"));
  // None does: not started, saying why.
  const none2 = recorder((_c, args) => (args[0] === "list-windows" ? "web\n" : ""));
  await assert.rejects(ensureLauncher(settings, none2.run, { HOME: "/home/a" }, async () => "dyld: Library not loaded"), /pi does not start here: dyld/);
  assert.equal(none2.calls.length, 1);
});

test("updates run only when the person chose them, once a day", () => {
  assert.equal(updateDue(settings), false);
  const on = { ...settings, autoUpdate: true };
  assert.equal(updateDue(on), true);
  assert.equal(updateDue({ ...on, updatedAt: 1000 }, 1000 + 60_000), false);
  assert.equal(updateDue({ ...on, updatedAt: 1000 }, 1000 + 24 * 3600_000), true);
});

test("a launcher restarts for a newer release installed under it, never for a build from source", () => {
  const dir = mkdtempSync(join(tmpdir(), "pirc-launcher-version-"));
  assert.equal(installedVersion(dir), undefined);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.4.1" }));
  assert.equal(installedVersion(dir), "0.4.1");
  assert.equal(newerInstalled("0.4.0", "0.4.1"), true);
  assert.equal(newerInstalled("0.4.1", "0.4.1"), false);
  assert.equal(newerInstalled("0.4.0", undefined), false);
  assert.equal(newerInstalled("dev", "0.4.1"), false);
});

test("the service files run the supervisor with the person's PATH, quoted", () => {
  assert.deepEqual(keptEnv({ PIRC_CONFIG: "/c", PIRC_TOKEN: "t", PIRC_LAUNCH: "l", PI_CODING_AGENT: "1", PI_CODING_AGENT_DIR: "/a", HOME: "/h" }), { PIRC_CONFIG: "/c", PI_CODING_AGENT_DIR: "/a" });
  const plist = launchdPlist(["/usr/bin/node", "/a b/launcher.js", "run"], { PATH: "/x&y:/usr/bin", PIRC_CONFIG: "/c" }, "/l.log");
  assert.match(plist, /<key>PIRC_CONFIG<\/key>\n    <string>\/c<\/string>/);
  assert.match(plist, /<string>\/a b\/launcher\.js<\/string>/);
  assert.match(plist, /<string>\/x&amp;y:\/usr\/bin<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>\n  <true\/>/);
  const unit = systemdUnit(["/usr/bin/node", "/a b/launcher.js", "run"], { PATH: "/bin:/50%" });
  assert.match(unit, /^ExecStart="\/usr\/bin\/node" "\/a b\/launcher\.js" "run"$/m);
  assert.match(unit, /^Environment="PATH=\/bin:\/50%%"$/m);
  assert.match(unit, /^Restart=always$/m);
  // Stopping it leaves the person's tmux server, and the agents, running.
  assert.match(unit, /^KillMode=process$/m);
  assert.match(plist, /<key>AbandonProcessGroup<\/key>\n  <true\/>/);
});

for (const platform of ["darwin", "linux"] as const) {
  test(`turning it on and off on ${platform}: the service, the settings and the window`, async () => {
    const home = mkdtempSync(join(tmpdir(), "pirc-launcher-home-"));
    const config = join(home, "pirc", "host.json");
    const on = recorder();
    const said = await enable({ config, settings: { ...settings, autoUpdate: true }, root: "/opt/pirc", run: on.run, platform, home, uid: 501 });
    assert.match(said, /updates itself daily/);
    assert.ok(existsSync(serviceFile(platform, home)));
    assert.equal(readSettings(config)?.autoUpdate, true);
    assert.equal(enabled(config, platform, home), true);
    const cmds = on.calls.map((c) => `${c.cmd} ${c.args.join(" ")}`);
    if (platform === "darwin") assert.ok(cmds.includes(`launchctl bootstrap gui/501 ${serviceFile(platform, home)}`));
    else assert.ok(cmds.includes("systemctl --user enable pirc-launcher.service") && cmds.includes("systemctl --user restart pirc-launcher.service"));
    assert.match(readFileSync(serviceFile(platform, home), "utf8"), /launcher-cli\.ts/);

    const off = recorder();
    assert.match(await disable({ config, run: off.run, platform, home, uid: 501 }), /no longer starts agents/);
    assert.equal(existsSync(serviceFile(platform, home)), false);
    assert.equal(readSettings(config), undefined);
    assert.equal(enabled(config, platform, home), false);
    const kill = off.calls.find((c) => c.cmd === "tmux")!;
    assert.deepEqual(kill.args, ["kill-window", "-t", "=pirc:=launcher"]);
    assert.equal(kill.env?.TMUX, undefined);
  });
}

test("a newer release is one past the running version, and npm is asked only for an npm install", async () => {
  assert.equal(newerRelease("0.4.1", "0.4.0"), true);
  assert.equal(newerRelease("0.4.0", "0.4.0"), false);
  assert.equal(newerRelease("0.3.14", "0.4.0-beta.1-dev+ac2f72a"), false);
  assert.equal(newerRelease("0.4.0", "0.4.0-beta.1"), true);
  assert.equal(newerRelease("0.5.0-beta.1", "0.4.0"), false);
  assert.equal(newerRelease("0.4.1", "dev"), false);
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    return new Response(JSON.stringify({ version: "0.4.1" }));
  }) as typeof fetch;
  assert.equal(await latestOnNpm("npm:pirc-extension", get), "0.4.1");
  assert.deepEqual(asked, ["https://registry.npmjs.org/pirc-extension/latest"]);
  assert.equal(await latestOnNpm("git:github.com/pirc-dev/pirc-extension", get), undefined);
  assert.equal(asked.length, 1);
  const down = (async () => new Response("", { status: 503 })) as typeof fetch;
  assert.equal(await latestOnNpm("npm:pirc-extension", down), undefined);
});
