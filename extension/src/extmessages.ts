// The messages other extensions put in the conversation (pi's sendMessage),
// as pi saves them (docs/design.md, section 8). pi tells extensions of one
// only when it goes through a run: one sent while pi is idle, the usual
// case for a background agent's result, is saved and shown with no event
// an extension sees. So PiRC wraps the session manager's
// appendCustomMessageEntry, which saves every one, as it wraps pi's ui
// object for dialogs (questions.ts).
//
// This relies on pi's internals (the session manager extensions get is
// pi's own, checked against pi 1.5.2): where wrapping fails, such messages
// reach clients only with History.

export interface SavedMessage {
  id: string;
  customType: string;
  content: string | ReadonlyArray<{ type: string; text?: string; data?: string; mimeType?: string }>;
  display: boolean;
  timestamp: string;
  details?: unknown;
}

type Append = (customType: string, content: SavedMessage["content"], display: boolean, details?: unknown) => string;
interface Manager {
  appendCustomMessageEntry: Append;
  getEntry?(id: string): unknown;
}

// pi's own method, and where to tell of each message: kept on the object,
// so that a newer load of the extension replaces the listener rather than
// wrapping a wrapper.
const STATE = Symbol.for("pirc.extmessages.state");
interface State {
  original: Append;
  listener: (m: SavedMessage) => void;
}

// Why wrapping failed, if it did.
export function watchMessages(manager: unknown, listener: (m: SavedMessage) => void): string {
  try {
    const sm = manager as Manager & { [STATE]?: State };
    const kept = sm[STATE];
    if (kept) {
      kept.listener = listener;
      return "";
    }
    const original = sm.appendCustomMessageEntry;
    if (typeof original !== "function") return "extensions' messages reach clients only with History: pi's session manager has no appendCustomMessageEntry";
    const state: State = { original, listener };
    Object.defineProperty(sm, STATE, { value: state, configurable: true });
    const wrapped: Append = function (this: Manager, customType, content, display, details) {
      const id = state.original.call(this, customType, content, display, details);
      try {
        if (display) state.listener({ id, customType, content, display, timestamp: new Date().toISOString(), details });
      } catch {
        // pi has saved it; clients get it with History.
      }
      return id;
    };
    sm.appendCustomMessageEntry = wrapped;
    if (sm.appendCustomMessageEntry !== wrapped) return "extensions' messages reach clients only with History: pi's session manager cannot be changed";
    return "";
  } catch (e) {
    return `extensions' messages reach clients only with History: ${(e as Error).message}`;
  }
}
