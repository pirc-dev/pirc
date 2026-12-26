// A fake pi and sink for Live, shared by the tests that drive it.
import { create } from "@bufbuild/protobuf";
import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { ExtensionUiSchema, type Answer, type SessionMessage } from "@pirc/protocol";
import type { AgentMessage } from "../src/convert.ts";
import type { Launcher } from "../src/launch.ts";
import { Questions } from "../src/questions.ts";
import type { Live, Sink } from "../src/live.ts";

export const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
export const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });
export const assistant = (text: string): AgentMessage =>
  ({ role: "assistant", content: [{ type: "text", text }], api: "x", provider: "p", model: "m", usage, stopReason: "stop", timestamp: 0 }) as AgentMessage;

// A pi that persists what the test tells it to, the way pi does: after the
// extension's message_end handler, keeping the message object.
export class FakePi {
  entries: SessionEntry[] = [];
  // Undefined for a session kept in memory only.
  sessionFile: string | undefined;
  sessionName: string | undefined;
  sent: { content: unknown; options: unknown }[] = [];
  idle = true;
  model: object | undefined = { provider: "p", id: "m" };
  commands: { name: string; source: string; description?: string }[] = [];
  aborted = 0;
  shutdowns = 0;
  thinking = "off";
  // The levels the model supports, as pi clamps to them.
  levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  models = [{ provider: "p", id: "m", name: "Model M", reasoning: true, contextWindow: 1000, input: ["text", "image"] }, { provider: "q", id: "n" }];
  // What setModel does: resolve to a boolean, or reject.
  setModelOutcome: boolean | Error = true;
  setModelCalls = 0;
  name: string | undefined;
  compactions: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }[] = [];
  contextUsage: { tokens: number | null; contextWindow: number; percent: number | null } | undefined = { tokens: 250, contextWindow: 1000, percent: 25 };
  // The folder pi runs in, and the sessions saved there and elsewhere,
  // newest change first, as pi's SessionManager.list and listAll give them.
  folder = tmpdir();
  saved: { path: string; id: string; cwd: string; name?: string; created: Date; modified: Date; messageCount: number; firstMessage: string }[] = [];
  private n = 0;

  constructor(readonly sessionId = "s1") {}

  persist(message: AgentMessage, timestamp = "2026-10-22T00:00:00.000Z"): string {
    const id = `e${++this.n}`;
    this.entries.push({ type: "message", id, parentId: null, timestamp, message } as SessionEntry);
    return id;
  }

  api(): ExtensionAPI {
    return {
      sendUserMessage: (content: unknown, options: unknown) => void this.sent.push({ content, options }),
      appendEntry: (customType: string, data: unknown) =>
        void this.entries.push({ type: "custom", id: `e${++this.n}`, parentId: null, timestamp: "2026-10-22T00:00:00.000Z", customType, data } as SessionEntry),
      getCommands: () => this.commands,
      getSessionName: () => this.name,
      setSessionName: (n: string) => void (this.name = n),
      getThinkingLevel: () => this.thinking,
      setThinkingLevel: (l: string) => {
        const order = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
        const i = order.indexOf(l);
        this.thinking = this.levels.includes(l) ? l : order.slice(i).find((x) => this.levels.includes(x)) ?? order.slice(0, i).reverse().find((x) => this.levels.includes(x)) ?? "off";
      },
      setModel: async (m: object) => {
        this.setModelCalls++;
        if (this.setModelOutcome instanceof Error) throw this.setModelOutcome;
        if (this.setModelOutcome) this.model = m;
        return this.setModelOutcome;
      },
    } as unknown as ExtensionAPI;
  }

  ctx(): ExtensionContext {
    const fake = this;
    // Static, as pi's SessionManager has them; the extension reaches them
    // through the instance's class.
    class SessionManager {
      static async list(cwd: string) {
        return fake.saved.filter((s) => s.cwd === cwd);
      }
      static async listAll() {
        return fake.saved;
      }
    }
    return {
      cwd: "/w",
      mode: "tui",
      get model() {
        return fake.model;
      },
      isIdle: () => this.idle,
      shutdown: () => void this.shutdowns++,
      abort: () => void this.aborted++,
      compact: (o: FakePi["compactions"][number]) => void this.compactions.push(o ?? {}),
      getContextUsage: () => this.contextUsage,
      modelRegistry: {
        getAvailable: () => this.models,
        find: (provider: string, id: string) => this.models.find((m) => m.provider === provider && m.id === id),
      },
      ui: { setStatus() {}, notify() {} },
      sessionManager: Object.assign(new SessionManager(), {
        getCwd: () => this.folder,
        getSessionDir: () => "/sessions",
        usesDefaultSessionDir: () => true,
        getSessionId: () => this.sessionId,
        getEntries: () => this.entries,
        getEntry: (id: string) => this.entries.find((e) => e.id === id),
        getLeafId: () => this.entries.at(-1)?.id ?? null,
        getSessionFile: () => this.sessionFile,
        getSessionName: () => this.sessionName,
        getBranch: (from?: string) => (from ? this.entries.slice(0, this.entries.findIndex((e) => e.id === from) + 1) : this.entries),
        // One branch: each entry the child of the one before.
        getTree: () => this.entries.reduceRight<object[]>((children, entry) => [{ entry, children }], []),
        getHeader: () => ({ timestamp: "2026-10-22T00:00:00.000Z" }),
      }),
    } as unknown as ExtensionContext;
  }
}

export class FakeSink implements Sink {
  out: SessionMessage[] = [];
  failures: string[] = [];
  max = 1 << 20;
  broadcast(_: Live, m: SessionMessage) {
    this.out.push(m);
  }
  reply() {}
  announce() {}
  where: { kind: string; group: string } | undefined;
  place() {
    return this.where as ReturnType<Sink["place"]>;
  }
  newer = "";
  updateAvailable() {
    return this.newer;
  }
  launched: Parameters<Launcher["launch"]>[0][] = [];
  launchFails: Error | undefined;
  launchId = "";
  startsAgents = false;
  canLaunch = true;
  async piCommand(): Promise<string[]> {
    return ["/node", "/pi.js"];
  }
  launcher(): Launcher | undefined {
    if (!this.canLaunch) return undefined;
    return {
      name: "tmux",
      launch: async (o) => {
        if (this.launchFails) throw this.launchFails;
        this.launched.push(o);
      },
    };
  }
  dialogs = new Questions(() => {});
  questions() {
    return this.dialogs.list();
  }
  questionEnded(id: string) {
    return this.dialogs.ended(id);
  }
  answer(a: Answer) {
    return this.dialogs.answer(a);
  }
  ui = create(ExtensionUiSchema, {});
  extensionUi() {
    return this.ui;
  }
  maxPayloadBytes() {
    return this.max;
  }
  fail(where: string, e: unknown) {
    this.failures.push(`${where}: ${(e as Error).message}`);
  }
  items() {
    return this.out.flatMap((m) => (m.body.case === "event" && m.body.value.body.case === "item" ? [m.body.value.body.value] : []));
  }
}

