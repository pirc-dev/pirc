// Choosing a session's model: every model the host offers, by provider,
// and a search box that ranks them fuzzily against name, provider and ID.
// A row of providers under it, each with how many models match, shows one
// provider's alone. Full screen on a phone, a dialog on anything wider.
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { rank } from "../../core/fuzzy.ts";
import type { ModelChoice } from "../../core/results.ts";
import type { ModelView } from "../../core/view.ts";
import { Icon } from "./icons.tsx";
import { useModal } from "./modal.ts";
import { Marked } from "./Marked.tsx";
import { useHold } from "./update.ts";
import { noFill } from "./fill.ts";

const key = (m: ModelView) => `${m.provider}/${m.id}`;

// What the search reads: the name, then provider/ID. A row shows the name,
// and under it the provider and the ID, so a match's positions highlight
// each.
const label = (m: ModelView) => m.name || m.id;
const searched = (m: ModelView) => `${label(m)} ${key(m)}`;

// Where a row's ID starts, by provider: after what all that provider's
// IDs start with, up to a "/" (Fireworks' all start "accounts/fireworks/"),
// so that a narrow row keeps the part that tells its models apart.
export function idPrefixes(models: ModelView[]): Map<string, number> {
  const ids = new Map<string, string[]>();
  for (const m of models) ids.set(m.provider, [...(ids.get(m.provider) ?? []), m.id]);
  const out = new Map<string, number>();
  for (const [provider, xs] of ids) {
    let common = xs[0];
    for (const x of xs) while (!x.startsWith(common)) common = common.slice(0, -1);
    out.set(provider, xs.length > 1 ? common.lastIndexOf("/") + 1 : 0);
  }
  return out;
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(1)}M`;
  return `${Math.round(n / 1000)}k`;
}

export function ModelPicker(p: {
  models: ModelChoice[] | undefined;
  current: ModelView | undefined;
  pick: (m: ModelView) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  // The provider shown alone; undefined for all of them.
  const [only, setOnly] = useState<string | undefined>();
  useHold(true);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // With nothing typed, by provider, each provider's in the host's order.
  const byProvider = useMemo(() => {
    const ms = p.models ?? [];
    const first = new Map<string, number>();
    ms.forEach((c, i) => first.has(c.model.provider) || first.set(c.model.provider, i));
    return ms.map((c, i) => ({ c, i })).sort((a, b) => first.get(a.c.model.provider)! - first.get(b.c.model.provider)! || a.i - b.i).map((x) => x.c);
  }, [p.models]);
  const matches = useMemo(() => rank(query, byProvider, (c) => searched(c.model)), [query, byProvider]);
  const results = useMemo(() => (only === undefined ? matches : matches.filter((r) => r.item.model.provider === only)), [matches, only]);
  const providers = useMemo(() => [...new Set(byProvider.map((c) => c.model.provider))], [byProvider]);
  const matching = useMemo(() => {
    const n = new Map<string, number>();
    for (const r of matches) n.set(r.item.model.provider, (n.get(r.item.model.provider) ?? 0) + 1);
    return n;
  }, [matches]);
  const prefixes = useMemo(() => idPrefixes(byProvider.map((c) => c.model)), [byProvider]);
  const all = byProvider.length;
  const mine = (o: string | undefined) => (o === undefined ? byProvider : byProvider.filter((c) => c.model.provider === o));
  const current = p.current && key(p.current);

  // The list scrolls by itself only for what the person does: once when
  // the models come, to the current one, so that the arrows move from it;
  // to the top for a new search, or back to the current one when it is
  // cleared; and to keep the row the arrows reach in view. A session's
  // updates, which hand the picker its models again, and the pointer's
  // hovering never move it.
  const reveal = useRef(false);
  const placed = useRef(false);
  const at = (q: string, o = only) => (q ? 0 : Math.max(mine(o).findIndex((c) => key(c.model) === current), 0));
  const show = (i: number) => list.current?.querySelector(`[data-index="${i}"]`)?.scrollIntoView({ block: "nearest" });
  useEffect(() => {
    if (placed.current || !p.models?.length) return;
    placed.current = true;
    const i = at(query);
    setActive(i);
    show(i);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.models]);
  // A search's rows are drawn before the list can scroll to them.
  const search = (q: string) => {
    setQuery(q);
    setActive(at(q));
    reveal.current = true;
  };
  const choose = (o: string | undefined) => {
    setOnly(o);
    setActive(at(query, o));
    reveal.current = true;
  };
  const dialog = useRef<HTMLDivElement>(null);
  useModal(dialog, { first: input });
  useLayoutEffect(() => {
    if (!reveal.current) return;
    reveal.current = false;
    show(active);
  });

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      if (!query) return;
      search("");
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const i = e.key === "ArrowDown" ? Math.min(active + 1, results.length - 1) : Math.max(active - 1, 0);
      setActive(i);
      show(i);
    }
    else if (e.key === "Enter" && results[active]) p.pick(results[active].item.model);
    else return;
    // Handled here: Escape that clears the search does not also close.
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div className="fixed inset-x-0 top-app z-50 flex h-app justify-center bg-scrim sm:items-start sm:pt-[10vh]" onClick={p.close}>
      <div
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Choose a model"
        className="flex h-full w-full flex-col bg-paper sm:h-auto sm:max-h-[75vh] sm:max-w-lg sm:rounded-[22px] sm:shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="grid grid-cols-[1fr_auto_1fr] items-center border-b border-rule pt-[env(safe-area-inset-top)] pr-5 pl-2">
          <button className="min-h-11 justify-self-start px-2 font-medium text-accent text-[17px]" onClick={p.close}>Cancel</button>
          <h2 className="font-read text-[17px] leading-[calc(1.75/1.125)] font-semibold">Model</h2>
        </div>
        <label className="flex flex-none items-center border-rule text-ink3 mt-2.5 mb-1 gap-2 focus-within:border-accent focus-within:text-ink3 focus-within:ring-accent-soft mx-4 h-[38px] rounded-[11px] border-0 bg-wash px-2.5 focus-within:ring-0">
          <Icon name="search" />
          <input {...noFill}
            ref={input}
            type="search"
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={onKey}
            placeholder={!p.models ? "Loading models…" : only === undefined ? `Search ${all} models` : `Search ${mine(only).length} ${only} models`}
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            role="combobox"
            aria-expanded="true"
            aria-controls="model-results"
            aria-activedescendant={results[active] ? `model-${active}` : undefined}
            className="min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-ink3 text-[17px] leading-normal"
          />
        </label>
        {providers.length > 1 && (
          <div role="group" aria-label="Providers" className="flex flex-none gap-1.5 overflow-x-auto px-4 pt-1.5 pb-1.5 [scrollbar-width:none]">
            {[undefined, ...providers].map((x) => {
              const n = x === undefined ? matches.length : (matching.get(x) ?? 0);
              const on = x === only;
              return (
                <button
                  key={x ?? ""}
                  type="button"
                  aria-pressed={on}
                  aria-label={`${x ?? "All"}, ${n}`}
                  onClick={() => choose(on ? undefined : x)}
                  className={`min-h-8 flex-none rounded-full px-3 text-[14px] whitespace-nowrap ${on ? "bg-ink text-paper" : "bg-wash text-ink"} ${n === 0 && !on ? "opacity-45" : ""}`}
                >
                  {x ?? "All"}<span className={`ml-1.5 tabular-nums ${on ? "opacity-75" : "text-ink2"}`}>{n}</span>
                </button>
              );
            })}
          </div>
        )}
        <ul ref={list} id="model-results" role="listbox" className="flex-1 overflow-y-auto overscroll-contain pb-[env(safe-area-inset-bottom)]">
          {p.models && results.length === 0 && <li className="px-5 py-6 font-read text-ink2">No {only === undefined ? "" : `${only} `}model matches “{query}”.</li>}
          {results.map(({ item: c, match }, i) => {
            const m = c.model;
            const positions = new Set(match.positions);
            const name = label(m);
            const provider = !query && only === undefined && m.provider !== results[i - 1]?.item.model.provider;
            const cut = prefixes.get(m.provider) ?? 0;
            const idAt = name.length + 1 + m.provider.length + 1;
            return (
              <Fragment key={key(m)}>
                {provider && <li role="presentation" className="pt-4.5 pb-1 uppercase px-4 text-[13px] font-normal tracking-[0.03em] text-ink2">{m.provider}</li>}
                <li
                  id={`model-${i}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  onClick={() => p.pick(m)}
                  onMouseMove={() => i !== active && setActive(i)}
                  className={`flex min-h-[50px] cursor-pointer items-baseline gap-2.5 border-t border-rule py-2.5 pr-4 pl-2.5 ${i === active ? "bg-wash" : ""}`}
                >
                  {/* The current model's check, before its name; every row keeps the place. */}
                  <span className="w-4 flex-none text-[15px] font-semibold text-accent" aria-hidden="true">{key(m) === current ? "✓" : ""}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-base"><Marked text={name} offset={0} positions={positions} />{key(m) === current && <span className="sr-only">, current</span>}</span>
                    <span className="block truncate text-[13px] text-ink2" title={`${m.provider}/${m.id}`}>
                      {m.provider && only === undefined && <span className="font-medium text-ink"><Marked text={m.provider} offset={name.length + 1} positions={positions} /> · </span>}
                      <span className="font-mono text-xs">{cut > 0 && "…/"}<Marked text={m.id.slice(cut)} offset={idAt + cut} positions={positions} /></span>
                      {(c.reasoning || c.images) && <span className="font-ui text-ink3"> · {[c.reasoning && "reasoning", c.images && "images"].filter(Boolean).join(" · ")}</span>}
                    </span>
                  </span>
                  {c.contextWindow > 0 && <span className="flex-none text-[13px] text-ink2 tabular-nums">{tokens(c.contextWindow)}</span>}
                </li>
              </Fragment>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
