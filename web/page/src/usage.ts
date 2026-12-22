// A session's context and cost in words, as the chat's header, its
// explanation and the list's rows give them: the context as how much of the
// model's window the conversation fills, the cost as pi counts it.

export interface UsageOf {
  // Absent when the agent counts none (a subscription's).
  cost?: number;
  // Absent until a reply says.
  contextTokens?: number;
  // 0 when there is no model.
  contextWindow: number;
}

// How full the context is, 0 to 100; undefined when not known.
export function contextPct(u: UsageOf): number | undefined {
  return u.contextWindow > 0 && u.contextTokens !== undefined ? (u.contextTokens / u.contextWindow) * 100 : undefined;
}

// "61%", or "<1%" for a little, which is not none.
export function pctText(u: UsageOf): string | undefined {
  const pct = contextPct(u);
  if (pct === undefined) return undefined;
  return pct < 1 && u.contextTokens! > 0 ? "<1%" : `${Math.round(pct)}%`;
}

export function costText(cost: number): string {
  return cost > 0 && cost < 0.005 ? "<$0.01" : `$${cost.toFixed(2)}`;
}

// The header's: "61% context · $1.84", or either alone.
// Short, beside the ring that says it is the context: "61% · $1.84".
export function spendText(u: UsageOf, short = false): string {
  const pct = pctText(u);
  return [pct && (short ? pct : `${pct} context`), u.cost !== undefined && costText(u.cost)].filter(Boolean).join(" · ");
}

// Said, and the list's row: "Context 61% used · $1.84 so far".
export function usageSaid(u: UsageOf): string {
  const pct = pctText(u);
  const context = u.contextWindow === 0 ? "Context unknown" : pct === undefined ? "Context unknown until the next reply" : `Context ${pct} used`;
  return u.cost === undefined ? context : `${context} · ${costText(u.cost)} so far`;
}

// Tokens, short: 950, 12k, 1.2M.
export function tokensText(n: number): string {
  if (n < 1000) return `${n}`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, "")}M`;
}
