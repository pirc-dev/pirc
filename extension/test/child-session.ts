// A pi extension for the end-to-end tests: its tool child_session makes a
// session inside this pi's process and binds every extension pi finds onto
// it, PiRC's included, as pi-subagents does for each subagent it runs
// (its agent-runner.ts); then shuts it down as pi-subagents does when the
// subagent ends. PiRC loaded there must leave the session it serves alone.
import { createAgentSession, SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
  pi.registerTool({
    name: "child_session",
    label: "Child session",
    description: "Runs a session beside this one in the same process, then ends it (PiRC's tests)",
    parameters: { type: "object", properties: {} } as never,
    async execute(_id, _input, _signal, _update, ctx) {
      const { session } = await createAgentSession({ cwd: ctx.cwd, sessionManager: SessionManager.inMemory(), ...(ctx.model && { model: ctx.model }) });
      await session.bindExtensions({});
      const runner = (session as unknown as { extensionRunner?: { emit(e: object): Promise<unknown> } }).extensionRunner;
      await runner?.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      return { content: [{ type: "text", text: "a child session ran and ended" }], details: undefined };
    },
  });
}
