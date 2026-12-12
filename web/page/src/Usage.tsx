// A session's context and cost on screen: the meter of its context, as
// the list's rows show it beside the cost, and the chat header's "61%
// context · $1.84", which a tap explains in a sheet, the meter with it, so
// that what the list's meter means can be learnt there too.
import { useState } from "react";

import { useAgentName } from "./agents.tsx";
import { useLayer } from "./layer.ts";
import { Sheet } from "./Sheet.tsx";
import { contextPct, costText, pctText, spendText, tokensText, usageSaid, type UsageOf } from "./usage.ts";

// The context meter: grey, the working colour above 70% and the blocked
// colour above 90%; a little shows a sliver.
export function Meter(p: { usage: UsageOf; className?: string }) {
  const pct = contextPct(p.usage);
  const fill = pct === undefined ? "" : pct > 90 ? "bg-block" : pct > 70 ? "bg-work" : "bg-ink3";
  return (
    <span className={`relative h-1 overflow-hidden rounded-full bg-rule ${p.className ?? "w-4 self-center"}`} aria-hidden="true">
      {pct !== undefined && <span className={`absolute inset-y-0 left-0 ${fill}`} style={{ width: `${Math.min(100, Math.max(pct, pct > 0 ? 8 : 0))}%` }} />}
    </span>
  );
}

// The header's context and cost, a button that explains them.
export function Spend(p: { usage: UsageOf; className: string }) {
  const [open, setOpen] = useState(false);
  const layer = useLayer(open, () => setOpen(false));
  return (
    <>
      <button
        className={`relative flex flex-none items-baseline gap-1.5 text-ink3 tabular-nums underline-offset-2 hover:underline before:absolute before:-inset-x-1 before:-inset-y-3 before:content-[''] cockpit:font-mono ${p.className}`}
        aria-label={`${usageSaid(p.usage)}: what these mean`}
        aria-haspopup="dialog"
        onClick={() => {
          layer.show();
          setOpen(true);
        }}
      >
        {contextPct(p.usage) !== undefined && <Ring pct={contextPct(p.usage)!} />}
        {spendText(p.usage)}
      </button>
      {open && <Explained usage={p.usage} close={layer.close} />}
    </>
  );
}

// How full the context is, as a ring: its colour the work colour past 90%.
function Ring(p: { pct: number }) {
  const r = 5;
  const c = 2 * Math.PI * r;
  const full = Math.min(100, Math.max(p.pct, p.pct > 0 ? 3 : 0));
  return (
    <svg viewBox="0 0 14 14" className="size-3 flex-none self-center -rotate-90" aria-hidden="true">
      <circle cx="7" cy="7" r={r} className="fill-none stroke-wash2" strokeWidth="2" />
      <circle cx="7" cy="7" r={r} className={`fill-none ${p.pct > 90 ? "stroke-work" : "stroke-current"}`} strokeWidth="2" strokeDasharray={`${(full / 100) * c} ${c}`} strokeLinecap="round" />
    </svg>
  );
}

function Explained(p: { usage: UsageOf; close: () => void }) {
  const u = p.usage;
  const agent = useAgentName();
  const pct = pctText(u);
  const body = "font-read text-[15.5px] leading-relaxed text-ink2 cards:text-[14.5px] cockpit:text-[14px]";
  const head = "flex items-baseline gap-2 text-[15px] font-semibold text-ink tabular-nums cockpit:font-mono cockpit:text-sm";
  return (
    <Sheet title={u.cost === undefined ? "Context" : "Context and cost"} done="Done" close={p.close}>
      <div className="flex flex-col gap-5 px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] cards:px-4 native:px-5">
        <section className="flex flex-col gap-1.5">
          <h3 className={head}>
            {/* Alone, the sheet's title says it already. */}
            {u.cost !== undefined && <span className="flex-1">Context</span>}
            {pct && <Meter usage={u} className="w-10 self-center" />}
            <span>{pct ? `${pct} used` : "Not known yet"}</span>
          </h3>
          <p className={body}>
            {u.contextWindow === 0
              ? "How much of the model's context this conversation fills; there is no model to say."
              : u.contextTokens === undefined
              ? `How much of the model's context this conversation fills. It is known after ${agent}'s next reply.`
              : `This conversation fills ${tokensText(u.contextTokens)} of the model's ${tokensText(u.contextWindow)} tokens of context, all of which the model reads each turn.`}
            {" "}When it is nearly full, {agent} compacts it: it sums up the earlier part to make room.
          </p>
          <p className={`${body} text-ink3`}>{u.cost === undefined ? "In the list, the bar beside a session is this meter." : "In the list, the bar beside a session's cost is this meter."}</p>
        </section>
        {u.cost !== undefined && (
          <section className="flex flex-col gap-1.5">
            <h3 className={head}>
              <span className="flex-1">Cost</span>
              <span>{costText(u.cost)} so far</span>
            </h3>
            <p className={body}>What this session's model calls have cost, as {agent} counts them at the provider's prices. What you pay depends on your plan with the provider.</p>
          </section>
        )}
      </div>
    </Sheet>
  );
}
