// The launcher's service and its switch (launcher.ts), shipped as
// launcher.js beside the extension:
//
//   node launcher.js run                      what the service runs
//   node launcher.js enable [--auto-update]   turns it on, from a shell
//   node launcher.js disable
//   node launcher.js status
//
// /pirc launcher on|off|status does the same from pi's terminal, which also
// knows pi's own command; from a shell, pi is taken from the PATH.
import { configPath } from "./config.ts";
import { installOf, packageRoot } from "./copies.ts";
import { runnable } from "./launch.ts";
import { disable, enable, enabled, ensureLauncher, exec, keptEnv, readSettings, SUPERVISE_MS, updateDue, writeSettings } from "./launcher.ts";

const USAGE = "usage: node launcher.js run | enable [--auto-update] | disable | status";

async function supervise(): Promise<never> {
  const config = configPath();
  for (;;) {
    const s = readSettings(config);
    if (!s) throw new Error(`not enabled: no ${config.replace(/host\.json$/, "launcher.json")}`);
    try {
      if (updateDue(s)) {
        // Only PiRC's own package; the launcher restarts itself on it.
        const env = { ...process.env, PATH: s.path };
        const pi = await runnable(s.pi, env);
        await exec(pi[0]!, [...pi.slice(1), "update", s.source], env);
        writeSettings(config, { ...s, updatedAt: Date.now() });
        console.log(`updated ${s.source}`);
      }
    } catch (e) {
      // Tried again tomorrow, not every 15 seconds.
      writeSettings(config, { ...s, updatedAt: Date.now() });
      console.error((e as Error).message);
    }
    try {
      if ((await ensureLauncher(s)) === "started") console.log("started the launcher");
    } catch (e) {
      console.error((e as Error).message);
    }
    await new Promise((r) => setTimeout(r, SUPERVISE_MS));
  }
}

async function main(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const config = configPath();
  switch (sub) {
    case "run":
      return void (await supervise());
    case "enable": {
      if (rest.some((a) => a !== "--auto-update")) throw new Error(USAGE);
      const root = packageRoot(import.meta.url);
      console.log(await enable({ config, root, settings: { pi: ["pi"], path: process.env.PATH ?? "/usr/bin:/bin", env: keptEnv(process.env), source: installOf(root), autoUpdate: rest.includes("--auto-update") } }));
      return;
    }
    case "disable":
      console.log(await disable({ config }));
      return;
    case "status":
      console.log(enabled(config) ? "on" : "off");
      return;
    default:
      throw new Error(USAGE);
  }
}

main(process.argv.slice(2)).catch((e: unknown) => {
  console.error(`pirc launcher: ${(e as Error).message}`);
  process.exit(1);
});
