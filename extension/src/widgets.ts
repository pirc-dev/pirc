// What other extensions show around pi's input (docs/design.md, section 8):
// their widgets (ctx.ui.setWidget), such as a todo list or the progress of
// running agents, and their status texts in pi's footer (setStatus). pi
// gives no extension a way to read another's, so PiRC wraps those two
// methods of pi's ui object, as it does the dialogs (questions.ts): pi
// still shows each, and clients get the text of all of them as they stand
// (session.proto, ExtensionUi). A widget an extension draws itself is drawn
// as pi would draw it on a terminal WIDGET_COLUMNS wide, looked at again
// every second while it is shown, since it redraws without telling.
import { create } from "@bufbuild/protobuf";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

import { ExtensionUiSchema, type ExtensionUi } from "@pirc/protocol";

export const WIDGET_COLUMNS = 60;
const WIDGETS_MAX = 10;
const LINES_MAX = 40;
const LINE_MAX = 300;
const STATUSES_MAX = 10;
const STATUS_MAX = 200;
// Changes are sent at most this often, and drawn widgets looked at.
export const SEND_MS = 500;
export const LOOK_MS = 1000;

// PiRC's own: its status says what clients already know, and its join
// widget holds a code for pi's terminal only.
const own = (key: string) => key === "pirc" || key.startsWith("pirc-") || key.startsWith("pirc:");

// pi-subagents' own widgets (0.27: "agents" above the editor, its
// FleetView "fleet" below) and its status ("subagents", "6 running
// agents"), while it is loaded, which its registry says: clients show what
// it runs as the session's children (pi/subagents.ts), so these are pi's
// terminal's alone.
export const SUBAGENTS_WIDGETS = ["agents", "fleet"];
export const SUBAGENTS_STATUS = "subagents";
const SUBAGENTS = Symbol.for("pi-subagents:manager");
const loaded = () => (globalThis as Record<symbol, unknown>)[SUBAGENTS] !== undefined;
const subagents = (key: string) => SUBAGENTS_WIDGETS.includes(key) && loaded();

interface Drawn {
  render(width: number): string[];
}
type Factory = (tui: unknown, theme: unknown) => Drawn;

interface Shown {
  lines?: string[];
  // A widget the extension draws: the component pi made of it, once made.
  factory?: Factory;
  component?: Drawn;
  below: boolean;
}

const ORIGINALS = Symbol.for("pirc.widgets.originals");
type Wrapped = "setWidget" | "setStatus";
type UI = ExtensionUIContext & { [ORIGINALS]?: Pick<ExtensionUIContext, Wrapped> };

// The terminal's escape sequences (colours, links, images) out, and each
// line cut to fit.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|_[^\x1b]*\x1b\\|P[^\x1b]*\x1b\\|[@-Z\\-_])/g;
export function plain(s: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const t = String(s ?? "").replace(ESCAPES, "").replace(/\t/g, " ").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").replace(/\s+$/, "");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export class Widgets {
  private widgets = new Map<string, Shown>();
  private statuses = new Map<string, string>();
  private last = "";
  private sentAt = -Infinity;
  private timer: NodeJS.Timeout | undefined;
  private looking: NodeJS.Timeout | undefined;
  // Why wrapping failed, if it did.
  problem = "";

  constructor(private readonly onChange: () => void) {}

  // Wraps pi's ui object, if not already this load's; again after a newer
  // load, or when pi makes a new one.
  install(ui: ExtensionUIContext, current: () => Widgets): void {
    try {
      const u = ui as UI;
      const orig = u[ORIGINALS] ?? { setWidget: u.setWidget, setStatus: u.setStatus };
      if (u[ORIGINALS] && (u.setStatus as { pirc?: Widgets }).pirc === this) return;
      Object.defineProperty(u, ORIGINALS, { value: orig, configurable: true });
      const setStatus = (key: string, text: string | undefined) => {
        orig.setStatus.call(ui, key, text);
        current().status(key, text);
      };
      (setStatus as { pirc?: Widgets }).pirc = this;
      u.setStatus = setStatus;
      u.setWidget = ((key: string, content: string[] | Factory | undefined, options?: { placement?: string }) => {
        const w = current();
        if (typeof content === "function") {
          const shown: Shown = { factory: content, below: options?.placement === "belowEditor" };
          const factory: Factory = (tui, theme) => {
            const c = content(tui, theme);
            shown.component = c;
            w.changed();
            return c;
          };
          // Told of once pi has made it, which it does at once in its
          // terminal.
          w.widget(key, shown, false);
          const r = orig.setWidget.call(ui, key, factory as never, options as never);
          w.changed();
          return r;
        }
        w.widget(key, content === undefined ? undefined : { lines: Array.isArray(content) ? content.map(String) : [], below: options?.placement === "belowEditor" });
        return orig.setWidget.call(ui, key, content as never, options as never);
      }) as ExtensionUIContext["setWidget"];
      if (u.setStatus !== setStatus) throw new Error("pi's ui object cannot be changed");
      this.problem = "";
    } catch (e) {
      this.problem = `extensions' widgets are not shown to clients: ${(e as Error).message}`;
    }
  }

  private widget(key: string, shown: Shown | undefined, tell = true): void {
    if (own(key)) return;
    if (subagents(key)) {
      if (this.widgets.delete(key) && tell) this.changed();
      return;
    }
    // pi shows a widget set again where it was first set.
    if (shown) this.widgets.set(key, shown);
    else this.widgets.delete(key);
    if (tell) this.changed();
  }

  private status(key: string, text: string | undefined): void {
    if (own(key)) return;
    if (key === SUBAGENTS_STATUS && loaded()) {
      if (this.statuses.delete(key)) this.changed();
      return;
    }
    if (text === undefined || text === "") this.statuses.delete(key);
    else this.statuses.set(key, String(text));
    this.changed();
  }

  // The state as clients get it.
  state(): ExtensionUi {
    const widgets = [...this.widgets.entries()].slice(0, WIDGETS_MAX).flatMap(([key, w]) => {
      let lines = w.lines;
      if (w.component) {
        try {
          lines = w.component.render(WIDGET_COLUMNS);
        } catch {
          lines = undefined;
        }
      }
      if (!lines) return [];
      const kept = lines.slice(0, LINES_MAX).map((l) => plain(l, LINE_MAX));
      while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
      return kept.length > 0 ? [{ key, lines: kept, belowEditor: w.below }] : [];
    });
    const statuses = [...this.statuses.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .slice(0, STATUSES_MAX)
      .map(([key, text]) => ({ key, text: plain(text.replace(/[\r\n\t]+/g, " "), STATUS_MAX) }))
      .filter((s) => s.text !== "");
    return create(ExtensionUiSchema, { widgets, statuses });
  }

  // Tells of the state if it differs from what was told, at most every
  // SEND_MS; and keeps looking at drawn widgets while there are any.
  changed(): void {
    if (this.timer) return;
    const wait = SEND_MS - (Date.now() - this.sentAt);
    const send = () => {
      this.timer = undefined;
      const s = this.state();
      const text = JSON.stringify(s.widgets.map((w) => [w.key, w.lines, w.belowEditor]).concat(s.statuses.map((x) => [x.key, x.text])));
      this.lookLater();
      if (text === this.last) return;
      this.last = text;
      this.sentAt = Date.now();
      try {
        this.onChange();
      } catch {
        // Clients get it with the next change or History.
      }
    };
    if (wait <= 0) send();
    else {
      this.timer = setTimeout(send, wait);
      this.timer.unref?.();
    }
  }

  private lookLater(): void {
    const drawn = [...this.widgets.values()].some((w) => w.component);
    if (!drawn) {
      clearTimeout(this.looking);
      this.looking = undefined;
      return;
    }
    if (this.looking) return;
    this.looking = setTimeout(() => {
      this.looking = undefined;
      this.changed();
    }, LOOK_MS);
    this.looking.unref?.();
  }

  // Nothing shown: a new session's extensions set theirs again.
  dispose(): void {
    clearTimeout(this.timer);
    clearTimeout(this.looking);
    this.timer = this.looking = undefined;
  }
}
