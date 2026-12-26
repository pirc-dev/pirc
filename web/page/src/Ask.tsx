// A question pi is asking in its terminal for an extension (core/view.ts,
// QuestionView), in the composer's place while it waits (docs/design.md,
// section 8): "pi asks", "Dismiss and stop turn", the question with its text kept as
// written (asked.ts), then the answer. A confirm's No and Yes and a
// select's options go with a note for pi, if one is written, which pi
// reads with what follows from the answer; an input's own text is the
// answer. "Dismiss and stop turn", in red and asked first, closes the question and stops the turn; with no
// turn running, "Dismiss" closes it alone, as Escape would. The terminal can
// still answer it; whichever answers first wins, and the composer comes
// back once it is gone. An editor or a custom dialog can be answered only
// in pi's terminal: it says so, with where pi runs, and Stop, which ends
// the turn but leaves the dialog open there. A questionnaire (the model's
// ask_user_question) is asked a question at a time, as its own dialog
// asks it: a step for each, by its label, marked once answered and chosen
// with a tap; the question, the options the model wrote with their lines,
// "Recommended" as a badge, one picked (which moves on to the next
// unanswered) or with multiSelect any, and room for the person's own
// words; Back and Next; on the last, a note for the whole and Send, which
// says what is still unanswered. As the apps' (question.dart).
import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import type { QuestionnaireReplyBody } from "../../core/api.ts";
import type { QuestionnaireItemView, QuestionView, SessionView } from "../../core/view.ts";
import type { OptionView, RequestView } from "../../core/model.ts";
import { live } from "./live.ts";
import { agentName } from "./agents.tsx";
import { parts, type Part } from "./asked.ts";
import type { Run } from "./chat.ts";
import { where } from "./names.ts";
import { typing, useKey, useKeys } from "./keys.ts";
import { layerOpen } from "./layer.ts";
import { useMarkdown } from "./Markdown.tsx";
import { Answers, Sheet } from "./Sheet.tsx";
import { noFill } from "./fill.ts";

// An answer is tinted with the accent: a grey fill is what a button that
// cannot be pressed has (Composer.tsx's Send), and an outline what the note
// field has, so either would read as something else. In Cards, whose
// buttons are tinted, its own light tint.
// One card for every question.
const pick = "edge min-h-12 w-full rounded-[13px] bg-wash px-4 text-[15px] text-ink hover:bg-wash2 disabled:opacity-40";
const choice = `${pick} font-semibold`;
const primary = "edge min-h-12 w-full px-4 font-semibold disabled:opacity-40 rounded-[13px] text-[15px] bg-brand text-on-brand";
const field = "w-full min-w-0 border border-rule px-3 py-2.5 text-ink outline-none placeholder:text-ink3 focus:border-accent touch:text-base! bg-card rounded-[13px] text-[15px] leading-normal";

export function Ask(p: { q: QuestionView; more: number; session: SessionView; run: Run }) {
  const agent = agentName(p.session);
  const q = p.q;
  // The request as the session model has it, when the computer speaks it:
  // its options in the agent's terms (model.ts).
  const req = p.session.sessionModel?.requests.find((r) => `${r.id}#${r.revision}` === q.id);
  const own = req && (req.kind.case === "permission" || req.kind.case === "planReview") ? req.kind : undefined;
  // A form today's protocol cannot carry (a secret, or text with other
  // questions): answered over the session model, whole.
  const form = req && !q.answerable && !req.atComputer && req.kind.case === "form" ? { req, questions: req.kind.questions } : undefined;
  const answerable = q.answerable || Boolean(form);
  const [note, setNote] = useState("");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // Dismiss and stop turn asked first: it ends pi's turn, which a tap near the
  // header could do by mistake.
  const [stopping, setStopping] = useState(false);
  // A questionnaire's: the options picked and the own words, by question.
  const [picked, setPicked] = useState<Record<number, number[]>>({});
  const [ownWords, setOwn] = useState<Record<number, string>>({});
  const items = q.kind === "questionnaire" ? q.items ?? [] : [];
  // The question shown, a step at a time.
  const [at, setAt] = useState(0);
  const answered = (i: number) => (picked[i]?.length ?? 0) > 0 || Boolean(ownWords[i]?.trim());
  // A question asked alone, taking one option: its one box is the person's
  // own words, or a note on the option picked, so picking and writing go
  // together; a second tap lets the option go.
  const lone = items.length === 1 && !items[0]!.multiSelect;
  const lonePick = lone ? picked[0]?.[0] : undefined;
  const pick = (i: number, option: number) => {
    const multi = items[i]?.multiSelect;
    if (lone) {
      setPicked((was) => ({ ...was, [i]: was[i]?.[0] === option ? [] : [option] }));
      return;
    }
    setPicked((was) => {
      const now = was[i] ?? [];
      return { ...was, [i]: multi ? (now.includes(option) ? now.filter((x) => x !== option) : [...now, option].sort((a, b) => a - b)) : [option] };
    });
    // A single choice is an option or the person's words, not both; picked,
    // it moves on to the next question not yet answered, as a form's
    // single choice does.
    if (!multi) {
      setOwn((was) => ({ ...was, [i]: "" }));
      const next = items.findIndex((_, j) => j > i && !answered(j));
      if (next >= 0) setTimeout(() => setAt((now) => (now === i ? next : now)), 220);
    }
  };
  const write = (i: number, words: string) => {
    setOwn((was) => ({ ...was, [i]: words }));
    if (words.trim() && !items[i]?.multiSelect && !lone) setPicked((was) => ({ ...was, [i]: [] }));
  };
  // One reply for each question, once each has an option or words.
  const replies: QuestionnaireReplyBody[] | undefined = lone
    ? lonePick !== undefined ? [{ options: [lonePick], text: "" }] : ownWords[0]?.trim() ? [{ options: [], text: ownWords[0].trim() }] : undefined
    : items.every((_, i) => (picked[i]?.length ?? 0) > 0 || ownWords[i]?.trim())
      ? items.map((_, i) => ({ options: picked[i] ?? [], text: ownWords[i]?.trim() ?? "" }))
      : undefined;
  // What goes with the answer as a note: the note's box, or a lone
  // question's box with an option picked.
  const noteNow = lone ? (lonePick !== undefined ? ownWords[0]?.trim() ?? "" : "") : note.trim();
  const answer = async (body: { option?: number; confirmed?: boolean; text?: string; questionnaire?: { replies: QuestionnaireReplyBody[] }; dismissed?: boolean }) => {
    setSending(true);
    try {
      const noted = noteNow && (body.option !== undefined || body.confirmed !== undefined || body.questionnaire) ? { note: noteNow } : {};
      await p.run("answer", { questionId: q.id, ...body, ...noted });
    } finally {
      setSending(false);
    }
  };
  // In the composer's place, it took the focus with it: the question has
  // it then, so that a screen reader reads it and the keys typed next are
  // not the page's (j, k, n: keys.ts).
  const self = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!document.activeElement || document.activeElement === document.body) self.current?.focus({ preventScroll: true });
  }, []);
  // Keys on a computer (keys.ts), as in a terminal: a select's number picks
  // that option; not while typing (the note goes with it, written first),
  // with a modifier, or under a sheet. A confirm has none: n is the next
  // session waiting.
  // A permission's or plan review's options a number picks: those shown.
  const keyed = own ? new Set(shownOptions(own).flatMap(({ n }) => (n === undefined ? [] : [n]))) : undefined;
  useKey(useKeys() && q.answerable && !sending, (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing || e.repeat || layerOpen() || typing(e.target)) return;
    const n = Number(e.key);
    if (q.kind === "select" && Number.isInteger(n) && n >= 1 && n <= Math.min(9, q.options?.length ?? 0) && (!keyed || keyed.has(n - 1))) {
      e.preventDefault();
      void answer({ option: n - 1 });
    }
    // A questionnaire's number picks an option of the question shown.
    if (items.length > 0 && Number.isInteger(n) && n >= 1 && n <= Math.min(9, items[at]?.options.length ?? 0)) {
      e.preventDefault();
      pick(at, n - 1);
    }
  });
  const [first = "", ...rest] = q.title.split("\n");
  const body = parts([rest.join("\n"), q.message ?? ""].filter((s) => s.trim()).join("\n\n"));
  const noteField = (
    <>
      <input {...noFill}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={own?.options.some((o) => o.takesReply && !o.atComputer) ? `What ${agent} should do instead, with a refusal` : `Add a note for ${agent}`}
        aria-label={`A note for ${agent}`}
        enterKeyHint="done"
        className={field}
      />
      {note.trim() && <p className="-mt-1 text-[12.5px] text-ink3">{agent} gets the note with your answer.</p>}
    </>
  );
  return (
    <section ref={self} tabIndex={-1} data-own-keys className="flex flex-col gap-2.5 outline-none rounded-[22px] bg-card p-4 pt-2 shadow-[0_8px_30px_rgb(20_20_40/0.14)] ring-[0.5px] ring-rule" aria-label={`${agent} asks`} role="group">
      {stopping && (
        <Sheet title="Stop the turn?" close={() => setStopping(false)}>
          <div className="flex flex-col gap-3.5 px-5">
            <p className="font-read leading-relaxed text-ink2 text-[15.5px]">
              The question is dismissed, unanswered, and {agent} stops what it is doing.
            </p>
            <Answers cancel={() => setStopping(false)} label="Dismiss and stop turn" danger go={() => {
              setStopping(false);
              if (form) void live.model(p.session.id, { answer: { requestId: form.req.id, revision: form.req.revision, dismiss: true } }).catch(() => {});
              else void answer({ dismissed: true });
            }} />
          </div>
        </Sheet>
      )}
      <div className="flex min-h-8 items-center gap-2">
        <span className="flex items-center gap-1.5 font-semibold tracking-[0.04em] uppercase flex-none text-[11px] whitespace-nowrap text-attn">
          <span className="size-[7px] rounded-full bg-current" aria-hidden="true" />
          {answerable ? `${agent} asks` : `${agent} asks in its terminal`}
        </span>
        {p.more > 0 && <span className="text-[12.5px] text-ink3 min-w-0 truncate">{p.more} more after this one</span>}
        {/* With no turn running (a command's dialog, such as /mcp's) there
            is nothing to stop: Dismiss alone, as the terminal's Escape. */}
        {answerable && (p.session.working ? (
          <button className="-my-1.5 ml-auto min-h-11 px-1 font-medium text-block hover:underline disabled:opacity-40 flex-none text-[13px] whitespace-nowrap" disabled={sending} aria-haspopup="dialog" onClick={() => setStopping(true)}>
            Dismiss and stop turn
          </button>
        ) : (
          <button className="-my-1.5 ml-auto min-h-11 px-1 font-medium text-ink2 hover:underline disabled:opacity-40 flex-none text-[13px] whitespace-nowrap" disabled={sending} onClick={() => form ? void live.model(p.session.id, { answer: { requestId: form.req.id, revision: form.req.revision, dismiss: true } }).catch(() => {}) : void answer({ dismissed: true })}>
            Dismiss
          </button>
        ))}
      </div>
      {/* A questionnaire's questions are its title, each in its step. */}
      {items.length === 0 && (
        <div className="flex max-h-[calc(var(--app-h,100dvh)*0.45)] flex-col gap-1.5 overflow-y-auto [overflow-wrap:anywhere]">
          <p className="font-semibold text-ink text-[17px] tracking-[-0.025em]">{first || (answerable ? `${agent} asks` : `A dialog in ${agent}'s terminal`)}</p>
          <Body parts={body} />
        </div>
      )}
      {form && <ModelForm session={p.session} req={form.req} questions={form.questions} />}
      {!answerable && (
        <>
          <div className="flex flex-col gap-0.5 text-[14px] text-ink2">
            <p>Only {agent}'s terminal can answer this. Once it does, the box to write in comes back here.</p>
            <p className="text-[12.5px] text-ink3 [overflow-wrap:anywhere]">{[where(p.session), p.session.cwd].filter(Boolean).join(" · ")}</p>
          </div>
          {/* Stop only while there is a turn to stop: a command's dialog
              (pi's /mcp) runs with none, and the session refuses abort. */}
          {(p.session.requests?.includes("abort") ?? p.session.working) && (
            <>
              <button className="edge inline-flex h-9 items-center gap-2 self-start px-3.5 text-sm font-semibold text-block ring-block ring-inset bg-block-wash ring-0 rounded-xl" onClick={() => void p.run("abort", {})}>
                <span className="size-[9px] rounded-[1.5px] bg-current" aria-hidden="true" />Stop turn
              </button>
              <p className="-mt-1 text-[12.5px] text-ink3">Stop turn ends {agent}'s turn; the dialog stays in the terminal until it is answered there.</p>
            </>
          )}
        </>
      )}
      {q.answerable && q.kind === "confirm" && (
        <>
          {noteField}
          <div className="grid grid-cols-2 gap-2">
            <button className={choice} disabled={sending} onClick={() => void answer({ confirmed: false })}>No</button>
            <button className={primary} disabled={sending} onClick={() => void answer({ confirmed: true })}>Yes</button>
          </div>
        </>
      )}
      {own && <Asked agent={agent} req={own} />}
      {q.answerable && q.kind === "select" && own && (
        <>
          <div className="flex max-h-[calc(var(--app-h,100dvh)*0.35)] flex-col gap-2 overflow-y-auto">
            {shownOptions(own).map(({ o, n }) => (
              <button
                key={o.id}
                className={`${pick} flex flex-col items-start py-2.5 text-left font-normal [overflow-wrap:anywhere]`}
                disabled={sending || n === undefined}
                onClick={() => n !== undefined && void answer({ option: n })}
                aria-keyshortcuts={n !== undefined && n < 9 ? String(n + 1) : undefined}
              >
                <span className="flex items-baseline">
                  {n !== undefined && <span className="mr-2.5 text-ink3 tabular-nums font-mono text-[13px] font-semibold">{n + 1}</span>}
                  <span className={o.kind >= 4 && o.kind <= 6 ? "text-block" : ""}>{o.label}</span>
                </span>
                {optionSub(o) && <span className={`text-[12.5px] font-normal text-ink3 ${n !== undefined ? "ml-[1.4rem]" : ""}`}>{optionSub(o)}</span>}
              </button>
            ))}
          </div>
          {own.case === "planReview" && own.takesReply ? (
            <form className="flex flex-col gap-2" onSubmit={(e) => {
              e.preventDefault();
              if (!sending && text.trim()) void answer({ text });
            }}>
              <input {...noFill} value={text} onChange={(e) => setText(e.target.value)} aria-label={`What ${agent} should change`} placeholder={`Tell ${agent} what to change`} enterKeyHint="send" className={field} />
              {text.trim() && <button className={primary} disabled={sending}>Send</button>}
            </form>
          ) : noteField}
        </>
      )}
      {q.answerable && q.kind === "select" && !own && (
        <>
          <div className="flex max-h-[calc(var(--app-h,100dvh)*0.35)] flex-col gap-2 overflow-y-auto">
            {(q.options ?? []).map((o, i) => (
              <button key={i} className={`${pick} flex items-center py-2.5 text-left font-normal [overflow-wrap:anywhere]`} disabled={sending} onClick={() => void answer({ option: i })} aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}>
                <span className="mr-2.5 text-ink3 tabular-nums font-mono text-[13px] font-semibold">{i + 1}</span>{o}
              </button>
            ))}
          </div>
          {noteField}
        </>
      )}
      {q.answerable && items.length > 0 && (
        // Within what shows above the keyboard, with it up all but 200 (the
        // eyebrow, the chat's bar and a strip of the chat): the question
        // asked alone at the top and Send at the foot stay in view, and
        // only what is between scrolls.
        <div className="flex max-h-[calc(var(--app-h,100dvh)*0.7)] min-h-0 flex-col gap-3 keyboard:max-h-[max(120px,calc(var(--app-h,100dvh)-200px))]">
          {items.length > 1 && (
            <ol className="-mt-1 flex gap-1.5 overflow-x-auto pb-0.5" aria-label="Questions">
              {items.map((item, i) => (
                <li key={i} className="flex-none">
                  <button
                    className={`edge inline-flex min-h-9 items-center gap-1.5 px-3 text-[13.5px] font-medium rounded-[10px] ${i === at ? "bg-accent text-on-accent" : "bg-wash text-ink2 hover:bg-wash2"}`}
                    aria-current={i === at ? "step" : undefined}
                    aria-label={`Question ${i + 1} of ${items.length}${item.header ? `, ${item.header}` : ""}${answered(i) ? ", answered" : ""}`}
                    onClick={() => setAt(i)}
                  >
                    {answered(i) ? <span aria-hidden="true">✓</span> : <span className="tabular-nums opacity-70" aria-hidden="true">{i + 1}</span>}
                    {item.header || `Question ${i + 1}`}
                  </button>
                </li>
              ))}
            </ol>
          )}
          {lone && (
            <div className="flex flex-none flex-col gap-0.5">
              <p id="questionnaire-0" className="line-clamp-5 font-semibold text-ink text-[17px] tracking-[-0.025em] keyboard:line-clamp-2">{items[0]!.question}</p>
              <p className="text-[12.5px] text-ink3">Pick one, or answer in your own words</p>
            </div>
          )}
          <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
            <Questionnaire key={at} n={at} item={items[at]} picked={picked[at] ?? []} own={ownWords[at] ?? ""} disabled={sending} pick={(o) => pick(at, o)} write={(w) => write(at, w)}
              head={!lone} />
            {at === items.length - 1 && !lone && noteField}
          </div>
          {/* A question asked alone: its box out of the scroll, above Send, so
              that what is being typed is in view with the keyboard up. */}
          {lone && (
            <input {...noFill}
              value={ownWords[0] ?? ""}
              onChange={(e) => write(0, e.target.value)}
              aria-label={lonePick !== undefined ? `A note for ${agent}` : `${items[0]!.header || items[0]!.question}: or your own words`}
              placeholder={lonePick !== undefined ? `Add a note for ${agent} (optional)` : "Or answer in your own words"}
              disabled={sending}
              className={`${field} flex-none`}
            />
          )}
          <div className="flex flex-none gap-2">
            {at > 0 && <button className={`${choice.replace("w-full ", "")} flex-none px-5`} onClick={() => setAt(at - 1)}>Back</button>}
            {at < items.length - 1
              ? <button className={answered(at) ? primary : choice} onClick={() => setAt(at + 1)}>Next</button>
              : <button className={`${primary} truncate`} disabled={sending || !replies} onClick={() => replies && void answer({ questionnaire: { replies } })}>{lone ? loneSend(items[0]!, lonePick, Boolean(ownWords[0]?.trim())) : "Send"}</button>}
          </div>
          {at === items.length - 1 && !replies && !lone && (
            <p className="-mt-1 flex-none text-[12.5px] text-ink3">{unanswered(items, answered)}</p>
          )}
        </div>
      )}
      {q.answerable && q.kind === "input" && (
        <form className="flex flex-col gap-2" onSubmit={(e) => {
          e.preventDefault();
          if (!sending) void answer({ text });
        }}>
          <input {...noFill}
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-label={first || "Answer"}
            placeholder={q.placeholder}
            // Often a name or a path, as the app's: no capital to undo.
            autoCapitalize="off"
            enterKeyHint="send"
            className={field}
          />
          <button className={primary} disabled={sending}>Send</button>
        </form>
      )}
    </section>
  );
}

// What the Send of a questionnaire waits for, in words.
function unanswered(items: QuestionnaireItemView[], answered: (i: number) => boolean): string {
  const left = items.map((it, i) => (answered(i) ? undefined : it.header || `question ${i + 1}`)).filter((x): x is string => Boolean(x));
  return left.length === 1 ? `Answer ${left[0]} to send.` : `Answer ${left.slice(0, -1).join(", ")} and ${left.at(-1)} to send.`;
}

// What the Send of a question asked alone sends, in words.
function loneSend(item: QuestionnaireItemView, picked: number | undefined, words: boolean): string {
  if (picked === undefined) return words ? "Send your answer" : "Pick one or write an answer";
  const label = item.options[picked]?.label.replace(RECOMMENDED, "") ?? "";
  return words ? `Send “${label}” with your note` : `Send “${label}”`;
}

// The model marks the option it would choose by its label: a badge here.
const RECOMMENDED = /\s*\((recommended)\)\s*$/i;

// One of a questionnaire's questions: its label, the question, its options
// with the model's line on each, marked when picked (round for one, square
// for any), and the person's own words. Without [head], the question and
// the box for one's own words are shown around it, in view as this scrolls.
function Questionnaire(p: { n: number; item: QuestionnaireItemView; picked: number[]; own: string; disabled: boolean; pick: (option: number) => void; write: (words: string) => void; head?: boolean }) {
  const it = p.item;
  const multi = Boolean(it.multiSelect);
  const id = `questionnaire-${p.n}`;
  return (
    <div className="flex flex-col gap-2">
      {p.head !== false && <p id={id} className="font-semibold text-ink text-[17px] tracking-[-0.025em]">{it.question}</p>}
      {p.head !== false && <p className="-mt-1.5 text-[12.5px] text-ink3">{multi ? "Pick any" : "Pick one"}</p>}
      <div className="flex flex-col gap-2" role={multi ? "group" : "radiogroup"} aria-labelledby={id}>
        {it.options.map((o, j) => {
          const on = p.picked.includes(j);
          return (
            <button
              key={j}
              role={multi ? "checkbox" : "radio"}
              aria-checked={on}
              disabled={p.disabled}
              onClick={() => p.pick(j)}
              className={`edge flex min-h-12 items-start gap-2.5 px-3 py-2.5 text-left disabled:opacity-40 rounded-[13px] ${on ? "bg-accent-soft" : "bg-wash hover:bg-wash2"}`}
            >
              <span className={`mt-0.5 grid size-[18px] flex-none place-items-center border-[1.5px] text-[11px] leading-none text-on-accent ${multi ? "rounded-[4px]" : "rounded-full"} ${on ? "border-accent bg-accent" : "border-ink3"}`} aria-hidden="true">{on ? "✓" : ""}</span>
              <span className="flex min-w-0 flex-col gap-0.5 [overflow-wrap:anywhere]">
                <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[15.5px] font-medium text-ink">
                  {o.label.replace(RECOMMENDED, "")}
                  {RECOMMENDED.test(o.label) && <span className="rounded-full bg-done-wash px-2 py-px text-[11.5px] font-semibold text-done">Recommended</span>}
                </span>
                {o.description && <span className="text-[13px] text-ink2">{o.description}</span>}
              </span>
            </button>
          );
        })}
      </div>
      {p.head !== false && <input {...noFill}
        value={p.own}
        onChange={(e) => p.write(e.target.value)}
        aria-label={`${it.header || it.question}: ${multi ? "your own words as well" : "or your own words"}`}
        placeholder={multi ? "Add your own words" : "Or answer in your own words"}
        disabled={p.disabled}
        className={field}
      />}
    </div>
  );
}

// The question's text in its parts: label and value pairs together, code
// as code, the rest as written.
function Body(p: { parts: Part[] }) {
  const out: React.ReactNode[] = [];
  for (let i = 0; i < p.parts.length; i++) {
    const x = p.parts[i];
    if (x.kind === "field") {
      const fields: { label: string; value: string }[] = [];
      while (i < p.parts.length && p.parts[i].kind === "field") fields.push(p.parts[i++] as { label: string; value: string });
      i--;
      out.push(
        <dl key={i} className="grid grid-cols-[auto_1fr] gap-x-2.5 gap-y-0.5 text-[14px]">
          {fields.map((f, j) => [<dt key={`t${j}`} className="text-ink3">{f.label}</dt>, <dd key={`d${j}`} className="min-w-0 text-ink">{f.value}</dd>])}
        </dl>,
      );
    } else if (x.kind === "label") {
      out.push(<p key={i} className="text-[13px] text-ink3">{x.label}</p>);
    } else if (x.kind === "code") {
      // Wrapped, a long word broken where it must: what is asked about
      // (the command an action runs) is read whole before Yes, never cut
      // off at the edge of a box that scrolls sideways.
      out.push(<pre key={i} className="rounded-[10px] bg-wash px-3 py-2 font-mono text-[12.5px] leading-[1.45] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{x.text}</pre>);
    } else {
      out.push(<p key={i} className="text-[14.5px] whitespace-pre-wrap text-ink2 [overflow-wrap:anywhere]">{x.text}</p>);
    }
  }
  return <>{out}</>;
}

// The options as the agent words them, each numbered as today's protocol
// counts them (those answered only at the computer are left out of the
// count, and shown, not offered).
// The options shown as buttons: a plan review that takes a reply has a
// field for it instead of the option that does.
function shownOptions(own: { case: string; options: OptionView[]; takesReply?: boolean }) {
  return numbered(own.options).filter(({ o }) => !(own.case === "planReview" && own.takesReply && o.takesReply));
}

function numbered(options: OptionView[]): { o: OptionView; n: number | undefined }[] {
  let n = 0;
  return options.map((o) => ({ o, n: o.atComputer ? undefined : n++ }));
}

// What an option says beside its label: only at the computer, the rule an
// "always" saves, what else it changes, its description.
function optionSub(o: OptionView): string {
  return [o.atComputer ? "Only at the computer" : "", o.rule ? `Saves the rule ${o.rule}` : "", o.effect, o.description].filter(Boolean).join(" · ");
}

// What a permission asks about, and the plan a review is of.
const SUBJECT: Record<number, string> = { 1: "Command", 2: "File", 3: "Host", 4: "Access", 5: "MCP tool" };
function Asked(p: { agent: string; req: Extract<RequestView["kind"], { case: "permission" | "planReview" }> }) {
  const markdown = useMarkdown();
  const r = p.req;
  if (r.case === "permission") {
    if (!r.target && !r.reason) return null;
    // Under the command, what the agent says it is for, as its terminal
    // shows it.
    return (
      <div className="flex flex-col gap-1">
        {r.target && <span className="text-[11.5px] font-semibold tracking-[0.04em] text-ink3 uppercase">{SUBJECT[r.subject] ?? "About"}</span>}
        {r.target && <pre className="max-h-[calc(var(--app-h,100dvh)*0.25)] overflow-auto rounded-[10px] bg-wash px-3 py-2 font-mono text-[13px] leading-snug whitespace-pre-wrap text-ink [overflow-wrap:anywhere]">{r.target}</pre>}
        {r.reason && <p className="font-read text-[14.5px] leading-snug text-ink2 [overflow-wrap:anywhere]">{r.reason}</p>}
        {r.folder && <span className="text-[12.5px] text-ink3 [overflow-wrap:anywhere]">in {r.folder}</span>}
      </div>
    );
  }
  if (!r.plan) return null;
  return (
    <div className="prose-chat max-h-[calc(var(--app-h,100dvh)*0.40)] overflow-y-auto rounded-[12px] bg-wash px-3.5 py-2.5" aria-label={`${p.agent}'s plan`}>
      <Markdown {...markdown}>{r.plan}</Markdown>
      {r.path && <p className="mt-1 text-[12px] text-ink3 [overflow-wrap:anywhere]">{r.path}</p>}
    </div>
  );
}

type FormQuestion = Extract<RequestView["kind"], { case: "form" }>["questions"][number];

// A form over the session model: each question in its kind, a secret one
// masked and never kept past sending; answered whole, its answer going
// only to the agent.
function ModelForm(p: { session: SessionView; req: RequestView; questions: FormQuestion[] }) {
  const [values, setValues] = useState<Record<string, string[]>>({});
  const [other, setOther] = useState<Record<string, string>>({});
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const val = (q: FormQuestion) => values[q.id] ?? [];
  const put = (q: FormQuestion, v: string[]) => setValues((was) => ({ ...was, [q.id]: v }));
  const done = (q: FormQuestion) => !q.required || val(q).some((x) => x.trim()) || Boolean(other[q.id]?.trim());
  const ready = p.questions.every(done);
  const send = async () => {
    setSending(true);
    setProblem(undefined);
    const fields = p.questions.map((q) => {
      const v = val(q);
      return q.kind >= 4 ? { questionId: q.id, optionIds: v, text: other[q.id] ?? "" } : { questionId: q.id, text: v[0] ?? "" };
    });
    const r = await live.model(p.session.id, { answer: { requestId: p.req.id, revision: p.req.revision, fields } }).catch((e: Error) => ({ ok: false as const, code: "", message: e.message }));
    // A secret is not kept once sent, answered or not.
    setValues((was) => Object.fromEntries(Object.entries(was).filter(([id]) => !p.questions.find((q) => q.id === id)?.secret)));
    setSending(false);
    if (!r.ok) setProblem(r.message);
  };
  return (
    <form className="flex max-h-[calc(var(--app-h,100dvh)*0.50)] flex-col gap-3 overflow-y-auto" onSubmit={(e) => {
      e.preventDefault();
      if (ready && !sending) void send();
    }}>
      {p.questions.map((q) => (
        <fieldset key={q.id} className="flex flex-col gap-1.5">
          <legend className="mb-1 text-[14px] font-semibold text-ink">{q.header || q.text}{q.required ? "" : <span className="font-normal text-ink3"> · optional</span>}</legend>
          {q.header && q.text && <p className="text-[13.5px] text-ink2">{q.text}</p>}
          {(q.kind === 1 || q.kind === 2) && (
            <input
              type={q.secret ? "password" : q.kind === 2 ? "number" : "text"}
              autoComplete={q.secret ? "off" : undefined}
              autoCapitalize="off"
              value={val(q)[0] ?? ""}
              onChange={(e) => put(q, [e.target.value])}
              aria-label={q.header || q.text}
              className={field}
            />
          )}
          {q.secret && <p className="text-[12px] text-ink3">Sent once to the agent, not kept on this device or shown again</p>}
          {q.kind === 3 && (
            <div className="grid grid-cols-2 gap-2">
              {/* As today's confirm is carried (derive.ts): "yes" or "no". */}
              {["no", "yes"].map((x) => (
                <button key={x} type="button" aria-pressed={val(q)[0] === x} className={`${choice} aria-pressed:ring-2 aria-pressed:ring-accent`} onClick={() => put(q, [x])}>{x === "yes" ? "Yes" : "No"}</button>
              ))}
            </div>
          )}
          {q.kind >= 4 && q.options.filter((o) => !o.atComputer).map((o) => {
            const on = val(q).includes(o.id);
            return (
              <button key={o.id} type="button" aria-pressed={on} className={`${choice} flex flex-col items-start justify-center py-2 text-left aria-pressed:ring-2 aria-pressed:ring-accent`}
                onClick={() => put(q, q.kind === 5 ? (on ? val(q).filter((x) => x !== o.id) : [...val(q), o.id]) : [o.id])}>
                <span>{o.label}</span>
                {o.description && <span className="text-[12.5px] font-normal text-ink2">{o.description}</span>}
              </button>
            );
          })}
          {q.kind >= 4 && q.other && <input {...noFill} value={other[q.id] ?? ""} onChange={(e) => setOther((was) => ({ ...was, [q.id]: e.target.value }))} placeholder="Something else" aria-label={`${q.header || q.text}: something else`} className={field} />}
        </fieldset>
      ))}
      {problem && <p className="text-[13.5px] text-block" role="alert">{problem}</p>}
      <button className={primary} disabled={!ready || sending}>Send</button>
    </form>
  );
}
