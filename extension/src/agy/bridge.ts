// The bridge between one Antigravity CLI (agy) conversation and PiRC
// (agy/plugin/README.md).
//
// The PiRC plugin for agy runs this from the CLI's hooks:
//
//   node hook.mjs                     a hook (hook.ts), which starts this
//   node bridge.mjs <conversation> <agy's pid> [<folder>]
//                                     the bridge for one conversation
//   node bridge.mjs --pending <agy's pid> [<folder>]
//                                     the bridge for a CLI not yet given its
//                                     first prompt, which pircd starts
//
// The CLI offers another program no way into a conversation its terminal
// runs: the bridge reads what the conversation holds from the CLI's own
// store (steps.ts), and answers PiRC's clients by typing into the CLI's
// terminal (model.ts), when that runs in Rex, tmux or herdr; in any other
// terminal the conversation is followed only. The bridge ends with the CLI.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, fstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";

import { create } from "@bufbuild/protobuf";
import { ManifestSchema } from "@pirc/protocol/local";

import { standIn } from "../agent/standin.ts";
import { Uploads } from "../attachments.ts";
import { configPath, pircdSettings } from "../config.ts";
import { LAUNCH_ENV, onPath } from "../launch.ts";
import { runTool } from "../launching.ts";
import { ModelAdapter } from "../model/adapter.ts";
import { paneOf } from "../pane.ts";
import { detectPlace, PlaceTracker } from "../place.ts";
import type { PiFrameKind } from "../pircd/wire.ts";
import { MODEL_MINOR } from "../pircd/wire.ts";
import { AGENT, AgySession, type MarkStore, type Model } from "./model.ts";
import { keepDefault } from "./settings.ts";
import { openedOf, terminalOf } from "./terminal.ts";
import { launchCommand } from "./launch.ts";
import { agyPastSessions } from "./past.ts";
import { openStore } from "./store.ts";
import { agyClaim, claim, conversationFile, ID, STATE } from "./files.ts";

declare const PIRC_VERSION: string;
const VERSION = typeof PIRC_VERSION === "string" ? PIRC_VERSION : "dev";
const HERE = dirname(fileURLToPath(import.meta.url));
const AGY_HOME = process.env.ANTIGRAVITY_CLI_HOME || join(homedir(), ".gemini", "antigravity-cli");


// What the person set on each session (mute, pin, hide), a file per
// session beside host.json.
const MARKS = join(dirname(configPath()), "agy-sessions");
const marks: MarkStore = {
  read(id) {
    if (!ID.test(id)) return undefined;
    try {
      const m = JSON.parse(readFileSync(join(MARKS, `${id}.json`), "utf8"));
      return { muted: m.muted === true, pinned: typeof m.pinned === "number" && Number.isFinite(m.pinned) && m.pinned > 0 ? m.pinned : 0, hidden: m.hidden === true };
    } catch {
      return undefined;
    }
  },
  write(id, m) {
    if (!ID.test(id)) throw new Error(`not a conversation ID: ${id}`);
    mkdirSync(MARKS, { recursive: true, mode: 0o700 });
    const path = join(MARKS, `${id}.json`);
    writeFileSync(`${path}.tmp`, JSON.stringify(m) + "\n", { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  },
};

const files = new Uploads();
try {
  files.sweep();
} catch {
  // A directory that is not the user's own: saving a file says so.
}

// --- One conversation --------------------------------------------------------------

// The CLI's models (agy models), kept for a day.
function models(agy: string | undefined, log: (s: string) => void): { now: Model[]; fresh: Promise<Model[] | undefined> } {
  const cache = join(STATE, "models.json");
  let now: Model[] = [];
  let age = Infinity;
  try {
    now = JSON.parse(readFileSync(cache, "utf8")) as Model[];
    age = Date.now() - statSync(cache).mtimeMs;
  } catch {
    // None yet.
  }
  const fresh =
    !agy || age < 24 * 60 * 60 * 1000
      ? Promise.resolve(undefined)
      : runTool(agy, ["models"], process.env).then(
          (out) => {
            const list = out.split("\n").map((l) => l.split("\t")).filter((p) => p.length === 2 && /^[\w.-]+$/.test(p[0]!)).map(([id, name]) => ({ id: id!, name: name!.trim() }));
            if (!list.length) return undefined;
            writeFileSync(`${cache}.tmp`, JSON.stringify(list), { mode: 0o600 });
            renameSync(`${cache}.tmp`, cache);
            return list;
          },
          (e: Error) => {
            log(`agy models: ${e.message}`);
            return undefined;
          },
        );
  return { now, fresh };
}

// A bridge follows the conversation its hook named, or, started before the
// CLI's first prompt (--pending, by pircd), shows a session with none yet
// and follows the conversation that prompt makes.
async function bridge(given: string | undefined, agyPid: number, folder: string): Promise<void> {
  const held: (() => void)[] = [];
  const release = (): void => {
    for (const r of held.splice(0).reverse()) r();
  };
  // A signal (a stop, or the terminal closing: the bridge pircd's launch
  // starts is in the CLI's process group) lets go of what it holds.
  let stop = (): void => {
    release();
    process.exit(0);
  };
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, () => stop());
  const wait = join(STATE, `${agyClaim(agyPid)}.wait`);
  if (given) {
    const c = claim(given);
    if (!c) return;
    held.push(c);
    // For a bridge that took the CLI before its first prompt and waits for
    // the conversation that prompt makes, and that this one has.
    if (existsSync(wait)) writeFileSync(conversationFile(agyPid), given, { mode: 0o600 });
  }
  // Says to pircd that a bridge is at this CLI.
  const atCli = claim(agyClaim(agyPid));
  if (atCli) held.push(atCli, () => rmSync(conversationFile(agyPid), { force: true }));
  else if (!given) return;
  if (!given) {
    rmSync(conversationFile(agyPid), { force: true });
    writeFileSync(wait, String(process.pid), { mode: 0o600 });
    held.push(() => rmSync(wait, { force: true }));
  }
  const env = { ...process.env };
  const AGY = onPath("agy", env.PATH ?? "");

  let toPircd: ((f: PiFrameKind) => boolean) | undefined;
  const adapter = new ModelAdapter(
    { sendFrame: (f) => toPircd?.(f as PiFrameKind) ?? false },
    () => create(ManifestSchema, {
      agent: { ...AGENT, adapterVersion: VERSION },
      launchCommand: AGY ? launchCommand(AGY, process.execPath, join(HERE, "bridge.mjs")) : [],
      resumeArgs: ["--conversation", "{}"],
      minor: MODEL_MINOR,
    }),
    (line) => s.host.log(`Antigravity: ${line}`),
    // Every one but the conversation this bridge follows.
    (list) => agyPastSessions(list, AGY_HOME, (id) => id === conv),
  );
  const s = standIn(
    {
      name: AGENT.name,
      version: VERSION,
      requests: [],
      models: () => [],
      api: "google",
      prompt: async () => ({ ok: false, text: "Antigravity is shared on the session model only" }),
      abort: () => {},
      compact: async () => ({ ok: false, text: "" }),
      rename: () => {},
      setModel: async () => {},
      setThinking: () => {},
      status: (text) => s.log(text),
      pircd: join(HERE, "pircd.mjs"),
      offline: (joined) => (joined ? "PiRC: pircd is turned off" : "PiRC: this computer is not on a PiRC account"),
      model: {
        connected: (sendFrame, version) => {
          toPircd = sendFrame;
          adapter.onConnected(version);
        },
        lost: () => {
          toPircd = undefined;
          adapter.lost();
        },
        frame: (f) => adapter.onFrame(f),
      },
    },
    { provider: "google", id: "agy", name: AGENT.name, reasoning: true, contextWindow: 0, input: ["text"] },
  );
  const log = (line: string) => s.log(line);
  if (!pircdSettings(configPath()).model) {
    log("pircd does not take the session model here: Antigravity is not shared");
    release();
    return;
  }

  const alive = () => {
    try {
      process.kill(agyPid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const opened = await openedOf(env, agyPid).catch(() => undefined);
  const pane = opened && paneOf(opened, runTool);
  const m = models(AGY, log);
  const agy = new AgySession({
    version: VERSION,
    emit: (b) => adapter.emitter(agy.model.sessionId)(b),
    terminal: pane && terminalOf(pane),
    noTerminal: "Antigravity runs in a terminal PiRC cannot type into: run it in Rex, tmux or herdr",
    saveFile: (sessionId, client, a) => (a.path ? files.takeFile(sessionId, client, a.name, a.mediaType, a.path) : files.saveWhole(sessionId, client, a.name, a.mediaType, a.inline)),
    keepDefault: (change) => keepDefault(join(AGY_HOME, "settings.json"), change),
    launchId: env[LAUNCH_ENV],
    marks,
    place: () => places.current,
    log,
  });
  const places = new PlaceTracker(
    () => agy.placeChanged(),
    (e) => log(`where the terminal is: ${(e as Error).message ?? e}`),
    () => detectPlace(env, undefined, agyPid),
  );
  await places.refresh();

  // The conversation: the hook's, or the one the first prompt makes.
  let conv = given ?? "";
  if (!conv) {
    const sessionId = randomUUID();
    log(`a CLI with no conversation yet: ${opened ? `typed into its ${opened.kind} pane` : "followed only, its terminal is not Rex, tmux or herdr"}`);
    agy.start({ id: sessionId, folder, pending: true }, [], m.now);
    adapter.add(agy.model);
    places.watch();
    s.start({ sessionId, cwd: folder, file: "", echo: false });
    void m.fresh.then((list) => list && agy.setModels(list));
    const gone = () => {
      places.stop();
      agy.ended();
      adapter.remove(agy.model.sessionId);
      s.end();
      release();
    };
    while (!conv) {
      if (!alive()) return gone();
      try {
        const c = readFileSync(conversationFile(agyPid), "utf8").trim();
        if (ID.test(c)) conv = c;
      } catch {
        // Not yet.
      }
      if (!conv) {
        // The model the terminal shows, until a reply names one.
        void agy.tick();
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    const c = claim(conv);
    // A bridge the hook started first follows it.
    if (!c) return gone();
    held.push(c);
    rmSync(wait, { force: true });
  }
  const dbPath = join(AGY_HOME, "conversations", `${conv}.db`);
  while (!existsSync(dbPath)) {
    if (!alive()) return release();
    await new Promise((r) => setTimeout(r, 300));
  }
  const store = await openStore(dbPath);
  const read = () => store.read();

  // The transcript says which model wrote each reply.
  const transcript = join(AGY_HOME, "brain", conv, ".system_generated", "logs", "transcript_full.jsonl");
  let tAt = 0;
  let tBuf = "";
  const lastModel = (): string | undefined => {
    let fd: number;
    try {
      fd = openSync(transcript, "r");
    } catch {
      return undefined;
    }
    let model: string | undefined;
    try {
      const size = fstatSync(fd).size;
      if (size < tAt) tAt = 0;
      while (tAt < size) {
        const b = Buffer.alloc(Math.min(1 << 20, size - tAt));
        const n = readSync(fd, b, 0, b.length, tAt);
        if (!n) break;
        tAt += n;
        tBuf += b.subarray(0, n).toString("utf8");
      }
    } finally {
      closeSync(fd);
    }
    const lines = tBuf.split("\n");
    tBuf = lines.pop() ?? "";
    for (const l of lines) {
      try {
        const j = JSON.parse(l) as { type?: string; model?: string };
        if (j.type === "PLANNER_RESPONSE" && typeof j.model === "string") model = j.model;
      } catch {
        // A line cut short.
      }
    }
    return model;
  };

  if (given) {
    log(`conversation ${conv}: ${opened ? `typed into its ${opened.kind} pane` : "followed only, its terminal is not Rex, tmux or herdr"}`);
    agy.start({ id: conv, folder, model: lastModel() }, read(), m.now);
    adapter.add(agy.model);
    places.watch();
    s.start({ sessionId: conv, cwd: folder, file: "", echo: false });
    void m.fresh.then((list) => list && agy.setModels(list));
  } else {
    log(`conversation ${conv}: made by its first prompt`);
    agy.conversationIs(conv);
    const model = lastModel();
    if (model) agy.modelSeen(model);
    agy.steps(read());
  }

  const stops = join(STATE, `${conv}.stop`);
  let stopAt = 0;
  try {
    stopAt = statSync(stops).size;
  } catch {
    // None yet.
  }
  let closed = false;
  const quit = () => {
    if (closed) return;
    closed = true;
    places.stop();
    agy.ended();
    adapter.remove(agy.model.sessionId);
    s.end();
    store.close();
    release();
    setTimeout(() => process.exit(0), 500).unref();
  };
  stop = quit;
  let beat = 0;
  const tick = () => {
    if (closed) return;
    try {
      const changed = read();
      if (changed.length) agy.steps(changed);
      const model = lastModel();
      if (model) agy.modelSeen(model);
      let size = 0;
      try {
        size = statSync(stops).size;
      } catch {
        // None yet.
      }
      if (size > stopAt) {
        stopAt = size;
        agy.turnEnded();
      }
      void agy.tick();
      if (++beat % 20 === 0 && !alive()) return quit();
    } catch (e) {
      log(`reading the conversation: ${(e as Error).message}`);
    }
    setTimeout(tick, agy.busy() ? 100 : 300);
  };
  tick();
}

const arg = process.argv[2];
if (arg && (ID.test(arg) || arg === "--pending") && Number(process.argv[3]) > 0) await bridge(arg === "--pending" ? undefined : arg, Number(process.argv[3]), process.argv[4] || process.cwd());
else {
  console.error("usage: node bridge.mjs <conversation id> | --pending <agy's pid> [<folder>]");
  process.exit(2);
}
