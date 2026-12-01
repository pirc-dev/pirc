// A stand-in for rpiv-ask-user-question's ask_user_question tool, for the
// end-to-end tests and the demo: the same events (its events.ts), a
// questionnaire drawn with ctx.ui.custom(), answered there (Enter takes
// each question's first option) or from another extension, the first
// answer winning; the result is the answers as JSON.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Questions = { header: string; question: string; multiSelect?: boolean; options: { label: string; description: string }[] }[];
type Result = { answers?: unknown[]; globalNote?: string; cancelled?: boolean };

export default function (pi: ExtensionAPI): void {
  const open = new Map<string, { questions: Questions; settle(r: Result): boolean }>();
  pi.events.on("rpiv:ask-user:answer", (d) => {
    const p = d as { toolCallId?: string; requestId?: string; answers?: { questionIndex: number; optionIndexes?: number[]; text?: string; notes?: string }[]; globalNote?: string; cancel?: boolean };
    const q = p.toolCallId ? open.get(p.toolCallId) : undefined;
    const verdict = (ok: boolean, code?: string) => pi.events.emit("rpiv:ask-user:answer-result", { ok, requestId: p.requestId, toolCallId: p.toolCallId, ...(code ? { code, reason: code } : {}) });
    if (!q) return verdict(false, "not_found");
    if (!p.cancel && (p.answers?.length ?? 0) !== q.questions.length) return verdict(false, "invalid_answer");
    const answers = p.cancel ? [] : p.answers!.map((a) => ({ question: q.questions[a.questionIndex]!.header, picked: (a.optionIndexes ?? []).map((i) => q.questions[a.questionIndex]!.options[i]!.label), text: a.text, notes: a.notes }));
    verdict(q.settle({ answers, globalNote: p.globalNote, cancelled: p.cancel === true }), undefined);
  });
  pi.registerTool({
    name: "ask_user_question",
    label: "Ask",
    description: "Asks the person questions with options (PiRC's tests)",
    parameters: { type: "object", properties: { questions: { type: "array", items: {} } }, required: ["questions"] } as never,
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      const questions = (params as { questions: Questions }).questions;
      let done: ((r: Result) => void) | undefined;
      let result: Result | undefined;
      const answered = new Promise<Result>((resolve) => {
        open.set(toolCallId, {
          questions,
          settle: (r) => {
            if (result) return false;
            result = r;
            resolve(r);
            done?.(r);
            return true;
          },
        });
      });
      pi.events.emit("rpiv:ask-user:prompt", { toolCallId, questions: questions.map((q) => ({ ...q, multiSelect: q.multiSelect === true, options: q.options.map((o) => ({ ...o, hasPreview: false })) })) });
      pi.events.emit("rpiv:ask-user:blocked", { active: true, toolCallId });
      try {
        const shown = ctx.ui.custom<Result>((_tui, _theme, _kb, close) => {
          done = close;
          if (result) close(result);
          return {
            invalidate() {},
            render: () => questions.map((q) => `${q.header}: ${q.question} (${q.options.map((o) => o.label).join(" / ")})`),
            handleInput: (data: string) => {
              if (data === "\r") open.get(toolCallId)!.settle({ answers: questions.map((q) => ({ question: q.header, picked: [q.options[0]!.label] })) });
            },
          };
        });
        const r = await Promise.race([answered, shown]);
        return { content: [{ type: "text", text: JSON.stringify(r) }], details: r };
      } finally {
        open.delete(toolCallId);
        pi.events.emit("rpiv:ask-user:blocked", { active: false, toolCallId });
      }
    },
  });
}
