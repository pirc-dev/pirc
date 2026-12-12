// The plugin sends a long history in parts: "history" lines, then the hello
// with the newest rows and how many lines came before it. Held here until
// the hello, which then carries them all.
const PARTS_MAX = 64;

export class HistoryParts {
  private parts: unknown[][] = [];

  /**
   * A plugin line, as the bridge should read it: undefined for a part, which
   * is held; a hello with the parts before it joined to its history; any
   * other line unchanged.
   */
  take(e: Record<string, any>): Record<string, any> | undefined {
    if (e.t === "history") {
      if (Array.isArray(e.rows) && this.parts.length < PARTS_MAX) this.parts.push(e.rows);
      else this.parts.push([]);
      return undefined;
    }
    if (e.t !== "hello") return e;
    const parts = this.parts;
    this.parts = [];
    const want = typeof e.parts === "number" ? e.parts : 0;
    const history = Array.isArray(e.history) ? e.history : [];
    if (want === 0 && !parts.length) return e;
    // A part lost or one too many: only the newest, said to be partial.
    if (want !== parts.length || parts.some((p) => !p.length)) return { ...e, history, historyPartial: true };
    return { ...e, history: [...parts.flat(), ...history] };
  }
}
