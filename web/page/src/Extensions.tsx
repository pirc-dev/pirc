// What other pi extensions show (docs/design.md, section 8), as the apps
// show it (chat_screen.dart): a message one put in the conversation, such
// as a background agent's result, and the widgets and status texts they
// keep around pi's input, such as a todo list or "plan mode".
import Markdown from "react-markdown";

import type { ExtensionItem, ExtensionUiView } from "../../core/view.ts";
import { Thumbs } from "./Images.tsx";
import { useMarkdown } from "./Markdown.tsx";

// A message from an extension, in the chat: under the extension's name for
// its kind, its text as markdown, its images.
export function FromExtension(p: { item: ExtensionItem }) {
  const it = p.item;
  const markdown = useMarkdown();
  const kind = it.type || "extension";
  return (
    <div className="flex flex-col gap-2" role="group" aria-label={`From an extension, ${kind}`}>
      <span className="font-mono text-[12px] text-ink3">{kind}</span>
      {it.text.trim() && (
        <div data-find="" className="prose-chat">
          <Markdown {...markdown}>{it.text}</Markdown>
        </div>
      )}
      {it.images.length > 0 && <Thumbs images={it.images} />}
    </div>
  );
}

// Their widgets and status texts, above the message box as pi's terminal
// has them above its input: the widgets as the terminal's lines, in a box
// that scrolls past a few of them, the status texts on one line. Only what
// shows now; none of it is in the chat, nor said as it changes. Not while
// pi asks something, whose question takes the room (Composer.tsx).
export function ExtensionStrip(p: { ui: ExtensionUiView | undefined }) {
  const ui = p.ui;
  if (!ui) return null;
  const lines = ui.widgets.flatMap((w, i) => (i > 0 ? ["", ...w.lines] : w.lines));
  return (
    <div className="flex flex-col gap-1" role="group" aria-label="From other extensions">
      {lines.length > 0 && (
        <pre className="max-h-[min(150px,20vh)] overflow-auto rounded-[10px] bg-wash px-2.5 py-1.5 font-mono text-[11.5px] leading-[1.35] text-ink2 cockpit:rounded-md">{lines.join("\n")}</pre>
      )}
      {ui.statuses.length > 0 && (
        <p className="line-clamp-2 text-[12.5px] text-ink3 cockpit:font-mono cockpit:text-xs">{ui.statuses.map((x) => x.text).join("  ·  ")}</p>
      )}
    </div>
  );
}
