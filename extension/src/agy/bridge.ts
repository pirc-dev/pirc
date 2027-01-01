// The bridge between one Antigravity CLI (agy) conversation and PiRC
// (agy/plugin/README.md).
//
// The PiRC plugin for agy runs this from the CLI's hooks:
//
//   node hook.mjs                     a hook (hook.ts), which starts this
//   node bridge.mjs <conversation> <agy's pid> [<folder> [<replaced>]]
//                                     the bridge for one conversation; one
//                                     that took another's place in the CLI
//                                     (/clear, /resume, /fork) names it
//   node bridge.mjs --pending <agy's pid> [<folder>]
//                                     the bridge for a CLI not yet given its
//                                     first prompt, which pircd starts
//   node bridge.mjs --takeover <bridge's pid> <agy's pid> [<folder>]
//                                     the installed bridge taking the session
//                                     of one that predates it, which pircd
//                                     starts (pircd/agy-find.ts) with that
//                                     session's instance and ID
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
import { spawn } from "node:child_process";

import { DatabaseSync } from "node:sqlite";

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
import { agyCommands } from "./commands.ts";
import { heldConversation, ownConversation } from "./held.ts";
import { systemDeps, takeOver, TAKEOVER_ENV } from "./takeover.ts";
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
// Says that a bridge for this conversation is connected to pircd.
const upFile = (conv: string) => join(STATE, `${conv}.up`);

// The conversation that started this one as its subagent, from the CLI's summaries.
function parentOf(conv: string): string | undefined {
  try {
    const db = new DatabaseSync(join(AGY_HOME, "conversation_summaries.db"), { readOnly: true });
    try {
      const r = db.prepare("SELECT parent_conversation_id AS p FROM conversation_summaries WHERE conversation_id = ?").get(conv) as { p?: string } | undefined;
      return r?.p || undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

// How long a bridge taking a session over waits for pircd to have it.
const LINK_WAIT_MS = 60_000;
// How often a bridge waiting for its CLI's first conversation looks at what the CLI holds open.
const HELD_LOOK_MS = 15_000;

// A session taken over from a bridge running older code: its process, and
// the session's instance, ID and start on pircd.
interface Takeover {
  pid: number;
  instance: string;
  sessionId: string;
  startedAt: number;
}

async function bridge(given: string | undefined, agyPid: number, folder: string, replaces?: string, takeover?: Takeover): Promise<void> {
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
  // A subagent's conversation runs its hooks too: it is shown as a task of
  // its parent's session (model.ts), not as a session.
  if (given && !takeover && !(await ownConversation(given, agyPid, parentOf))) return;
  if (given && !takeover) {
    const c = claim(given);
    if (!c) return;
    held.push(c);
    // For a bridge that took the CLI before its first prompt and waits for
    // the conversation that prompt makes, and that this one has.
    if (existsSync(wait)) writeFileSync(conversationFile(agyPid), given, { mode: 0o600 });
  }
  // Says to pircd that a bridge is at this CLI.
  // One that takes a conversation from another bridge (a /clear) gets it
  // once that one lets go: tried again on each tick.
  let atCli = takeover ? undefined : claim(agyClaim(agyPid));
  if (atCli) held.push(atCli, () => rmSync(conversationFile(agyPid), { force: true }));
  else if (!given && !takeover) return;
  const takeCli = () => {
    if (atCli) return;
    atCli = claim(agyClaim(agyPid));
    if (atCli) held.push(atCli, () => rmSync(conversationFile(agyPid), { force: true }));
  };
  const waitForConversation = () => {
    rmSync(conversationFile(agyPid), { force: true });
    writeFileSync(wait, String(process.pid), { mode: 0o600 });
    held.push(() => rmSync(wait, { force: true }));
  };
  if (!given && !takeover) waitForConversation();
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
  // Resolved once pircd has this bridge's sessions (its snapshot sent).
  let linked: () => void = () => {};
  let added = false;
  const isLinked = new Promise<void>((r) => (linked = r));
  const s = standIn(
    {
      name: AGENT.name,
      version: VERSION,
      instanceId: takeover?.instance,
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
          if (added) linked();
          // For the bridge whose conversation this one took: pircd has it now.
          if (conv) writeFileSync(upFile(conv), String(process.pid), { mode: 0o600 });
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
  // Set once the conversation is followed (below): until then nothing is typed for it.
  let cli: { conv(): string; closed(): boolean; switched(): Promise<void> } | undefined;
  const agy = new AgySession({
    version: VERSION,
    emit: (b) => adapter.emitter(agy.model.sessionId)(b),
    terminal: pane && terminalOf(pane),
    noTerminal: "Antigravity runs in a terminal PiRC cannot type into: run it in Rex, tmux or herdr",
    saveFile: (sessionId, client, a) => (a.path ? files.takeFile(sessionId, client, a.name, a.mediaType, a.path) : files.saveWhole(sessionId, client, a.name, a.mediaType, a.inline)),
    keepDefault: (change) => keepDefault(join(AGY_HOME, "settings.json"), change),
    launchId: env[LAUNCH_ENV],
    replaces,
    marks,
    place: () => places.current,
    commands: () => agyCommands(),
    holdsCli: async () => {
      if (!cli) return true;
      if (cli.closed()) return false;
      const now = await heldConversation(agyPid).catch(() => undefined);
      if (!cli.conv() || !now || now === cli.conv()) return true;
      await cli.switched();
      return false;
    },
    // Looked for every 150 ms for six seconds, not only on the beat.
    switching: () =>
      void (async () => {
        for (let i = 0; i < 40 && cli && !cli.closed(); i++) {
          await new Promise((r) => setTimeout(r, 150));
          await cli?.switched();
        }
      })(),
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
  // The bridge before lets go once pircd has the session from this one:
  // its last words about it come from a link pircd no longer follows it on.
  // Then the CLI and its conversation are this one's.
  const handover = async (): Promise<void> => {
    if (!takeover) return;
    // pircd never had it from this one: the old bridge stays, and this goes.
    const timeout = new Promise<boolean>((r) => setTimeout(() => r(false), LINK_WAIT_MS).unref());
    if (!(await Promise.race([isLinked.then(() => true), timeout]))) {
      log(`pircd did not take the session from this bridge: bridge ${takeover.pid} keeps it`);
      process.exit(0);
    }
    await new Promise((r) => setTimeout(r, 1000));
    atCli = await takeOver(takeover.pid, agyPid, systemDeps(log));
    if (atCli) held.push(atCli, () => rmSync(conversationFile(agyPid), { force: true }));
  };
  if (!conv) {
    const sessionId = takeover?.sessionId || randomUUID();
    log(`a CLI with no conversation yet: ${opened ? `typed into its ${opened.kind} pane` : "followed only, its terminal is not Rex, tmux or herdr"}`);
    agy.start({ id: sessionId, folder, pending: true, startedAt: takeover?.startedAt }, [], m.now);
    adapter.add(agy.model);
    added = true;
    if (toPircd) linked();
    places.watch();
    s.start({ sessionId, cwd: folder, file: "", echo: false });
    if (takeover) {
      await handover();
      waitForConversation();
    }
    void m.fresh.then((list) => list && agy.setModels(list));
    const gone = () => {
      places.stop();
      agy.ended();
      adapter.remove(agy.model.sessionId);
      s.end();
      release();
    };
    let looked = 0;
    while (!conv) {
      if (!alive()) return gone();
      try {
        const c = readFileSync(conversationFile(agyPid), "utf8").trim();
        if (ID.test(c)) conv = c;
      } catch {
        // Not yet.
      }
      // The hook's word missed (its prompt came while no bridge waited):
      // the conversation the CLI holds open says it as well.
      if (!conv && Date.now() - looked > HELD_LOOK_MS) {
        looked = Date.now();
        const c = await heldConversation(agyPid).catch(() => undefined);
        if (c && (await ownConversation(c, agyPid, parentOf, 0))) conv = c;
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
    const sessionId = takeover?.sessionId || conv;
    agy.start({ id: sessionId, conversation: conv, folder, model: lastModel(), startedAt: takeover?.startedAt }, read(), m.now);
    adapter.add(agy.model);
    added = true;
    if (toPircd) linked();
    places.watch();
    s.start({ sessionId, cwd: folder, file: "", echo: false });
    void m.fresh.then((list) => list && agy.setModels(list));
    if (takeover) {
      await handover();
      const c = claim(conv);
      if (c) held.push(c);
      else log(`conversation ${conv}: another bridge holds it`);
      if (toPircd) writeFileSync(upFile(conv), String(process.pid), { mode: 0o600 });
    }
    held.push(() => rmSync(upFile(conv), { force: true }));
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
  const quit = (reason = 1, replacedBy = "") => {
    if (closed) return;
    closed = true;
    places.stop();
    agy.ended(reason, replacedBy);
    adapter.remove(agy.model.sessionId);
    // A moment for replies on their way after the end: a command refused
    // as gone once another conversation took this one's place (holdsCli).
    setTimeout(() => s.end(), 200).unref();
    store.close();
    for (const st of subStores.values()) st.close();
    release();
    setTimeout(() => process.exit(0), 500).unref();
  };
  stop = () => quit();
  let beat = 0;
  // Its subagents' conversations, each read as the session's own is, and
  // whether each still runs, as the CLI's summaries say.
  const subStores = new Map<string, Awaited<ReturnType<typeof openStore>>>();
  const opening = new Set<string>();
  const subagents = () => {
    const ids = agy.subagentIds();
    if (!ids.length) return;
    let running = new Map<string, boolean>();
    try {
      const db = new DatabaseSync(join(AGY_HOME, "conversation_summaries.db"), { readOnly: true });
      try {
        const rows = db.prepare(`SELECT conversation_id AS id, status, not_fully_idle AS busy FROM conversation_summaries WHERE conversation_id IN (${ids.map(() => "?").join(",")})`).all(...ids) as { id: string; status: string; busy: number }[];
        running = new Map(rows.map((r) => [r.id, r.status !== "CASCADE_RUN_STATUS_IDLE" || !!Number(r.busy)]));
      } finally {
        db.close();
      }
    } catch (e) {
      log(`the CLI's summaries: ${(e as Error).message}`);
    }
    for (const id of ids) {
      const path = join(AGY_HOME, "conversations", `${id}.db`);
      const st = subStores.get(id);
      if (!st && !opening.has(id) && existsSync(path)) {
        opening.add(id);
        void openStore(path).then(
          (x) => (closed ? x.close() : subStores.set(id, x)),
          (e: Error) => log(`subagent ${id}: ${e.message}`),
        ).finally(() => opening.delete(id));
        continue;
      }
      if (st) agy.subagentSteps(id, st.read());
      if (running.has(id)) agy.subagentRunning(id, running.get(id)!);
    }
  };
  // The conversation the CLI holds: another than this one once /clear,
  // /resume or /fork has put one in its place, which a bridge of its own
  // then follows.
  let asking: Promise<void> | undefined;
  const switched = (): Promise<void> => (asking ??= switchOnce().finally(() => (asking = undefined)));
  cli = { conv: () => conv, closed: () => closed, switched };
  const switchOnce = async () => {
    try {
      const now = await heldConversation(agyPid);
      if (closed || !now || now === conv) return;
      const reason = agy.endingAs(existsSync(join(AGY_HOME, "conversations", `${now}.db`)) && hasPrompt(join(AGY_HOME, "conversations", `${now}.db`)));
      log(`conversation ${conv}: the CLI now holds ${now}`);
      // The new conversation's bridge first, and this one ends once pircd
      // has that one's session, so that the end names a session there.
      rmSync(upFile(now), { force: true });
      if (alive()) spawn(process.execPath, [join(HERE, "bridge.mjs"), now, String(agyPid), folder, conv], { detached: true, stdio: "ignore", env, cwd: folder || undefined }).unref();
      for (let i = 0; i < 50 && !closed && !existsSync(upFile(now)); i++) await new Promise((r) => setTimeout(r, 100));
      quit(reason, now);
    } catch (e) {
      log(`which conversation the CLI holds: ${(e as Error).message}`);
    }
  };
  const tick = () => {
    if (closed) return;
    takeCli();
    try {
      const changed = read();
      if (changed.length) agy.steps(changed);
      const gone = store.takeGone();
      if (gone !== undefined) agy.rewoundTo(gone);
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
      ++beat;
      if (beat % 10 === 0) agy.usage(store.usage());
      if (beat % 10 === 5 && !asking) void switched();
      if (beat % 200 === 0) agy.listCommands();
      if (beat % 5 === 2) subagents();
      if (beat % 20 === 0 && !alive()) return quit();
    } catch (e) {
      log(`reading the conversation: ${(e as Error).message}`);
    }
    setTimeout(tick, agy.busy() ? 100 : 300);
  };
  tick();
}

// Whether a conversation's store holds a prompt: one resumed or forked
// does, one /clear made does not.
function hasPrompt(path: string): boolean {
  try {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return !!db.prepare("SELECT 1 FROM steps WHERE step_type = 14 LIMIT 1").get();
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

const arg = process.argv[2];
const replaced = process.argv[5];
if (arg === "--takeover" && Number(process.argv[3]) > 0 && Number(process.argv[4]) > 0 && process.env[TAKEOVER_ENV.instance] && process.env[TAKEOVER_ENV.session]) {
  const agyPid = Number(process.argv[4]);
  const conv = await heldConversation(agyPid).catch(() => undefined);
  await bridge(conv, agyPid, process.argv[5] || process.cwd(), undefined, {
    pid: Number(process.argv[3]),
    instance: process.env[TAKEOVER_ENV.instance]!,
    sessionId: process.env[TAKEOVER_ENV.session]!,
    startedAt: Number(process.env[TAKEOVER_ENV.started]) || 0,
  });
} else if (arg && (ID.test(arg) || arg === "--pending") && Number(process.argv[3]) > 0) await bridge(arg === "--pending" ? undefined : arg, Number(process.argv[3]), process.argv[4] || process.cwd(), replaced && ID.test(replaced) ? replaced : undefined);
else {
  console.error("usage: node bridge.mjs <conversation id> | --pending <agy's pid> [<folder> [<conversation it replaces>]] | --takeover <bridge's pid> <agy's pid> [<folder>]");
  process.exit(2);
}
