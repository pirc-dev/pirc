// A session's settings as its agent has them (core/model.ts, SettingView),
// for a computer that speaks the session model: in the box, one chip each
// on a computer and one button for all on a phone, in the agent's words
// (Claude Code's model, effort and mode; pi's model and thinking). Only the
// session's own: a saved default for new sessions is the agent's, which
// PiRC does not change from here. One the agent takes only at the computer
// is shown, not offered; one whose values PiRC could not read whole says so.
import { useEffect, useRef, useState } from "react";

import type { SettingView } from "../../core/model.ts";
import type { ModelChoice } from "../../core/results.ts";
import type { ModelView, SessionView } from "../../core/view.ts";
import { Icon } from "./icons.tsx";
import { afterLayers, useLayer } from "./layer.ts";
import { live } from "./live.ts";
import { SHEET_CHIP, TwoLines } from "./Composer.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import { Sheet, SheetGroup, SheetRow } from "./Sheet.tsx";

/** The settings the box offers: the session's, of a value from a list or on and off. */
export function boxSettings(s: SessionView): SettingView[] {
  return (s.sessionModel?.settings ?? []).filter((x) => x.scope === 1 && (x.kind === 2 || (x.kind === 1 && x.values.length > 0)));
}

// The values a setting offers now: an effort only those the current
// model takes.
function valuesOf(x: SettingView, all: SettingView[]) {
  const model = all.find((y) => y.category === 1)?.current;
  return x.values.filter((v) => !v.forModels.length || !model || v.forModels.includes(model));
}

const labelOf = (x: SettingView) => (x.kind === 2 ? (x.current === "true" ? "on" : "off") : (x.values.find((v) => v.id === x.current)?.label ?? x.current));
// The group of the current value: a model's provider.
const groupOf = (x: SettingView) => (x.kind === 1 ? (x.values.find((v) => v.id === x.current)?.group ?? "") : "");

type Value = SettingView["values"][number];
// Values in their groups (a model's provider), each group where its first
// value is; one group without a name when none has one.
function grouped(values: Value[]): [string, Value[]][] {
  const out = new Map<string, Value[]>();
  for (const v of values) out.set(v.group, [...(out.get(v.group) ?? []), v]);
  return [...out];
}

// The model setting's values as the model picker lists them, by provider
// (the value's group), and the value each stands for.
const isModel = (x: SettingView) => x.category === 1 && x.kind === 1;
const modelKey = (m: ModelView) => `${m.provider}/${m.id}`;
// A value's reasoning, context and images come from the agent's model list
// (`known`, by "provider/id"), when it has answered.
function asModels(x: SettingView, values: Value[], known: Map<string, ModelChoice>): { models: ModelChoice[]; value: Map<string, string>; current?: ModelView } {
  const value = new Map<string, string>();
  let current: ModelView | undefined;
  const models = values.map((v) => {
    // An ID that starts with its provider (pi's "provider/id") is shown
    // without it, as the provider is beside it.
    const id = v.group && v.id.startsWith(`${v.group}/`) ? v.id.slice(v.group.length + 1) : v.id;
    const model = { provider: v.group, id, name: v.label };
    value.set(modelKey(model), v.id);
    if (v.id === x.current) current = model;
    const k = known.get(modelKey(model));
    return { model, reasoning: k?.reasoning ?? false, contextWindow: k?.contextWindow ?? 0, images: k?.images ?? false };
  });
  return { models, value, current };
}

// The model picker over a model setting's values; `after` runs once one
// is picked, before it is set.
function SettingModelPicker(p: { session: SessionView; setting: SettingView; all: SettingView[]; close: () => void; said: (t: string | undefined) => void }) {
  const [known, setKnown] = useState(new Map<string, ModelChoice>());
  useEffect(() => {
    let open = true;
    // Quietly: the list works without them.
    void live.command(p.session.id, "models", {}).then((r) => {
      if (open && r.ok && r.result.kind === "models") setKnown(new Map(r.result.models.map((c) => [modelKey(c.model), c])));
    }, () => {});
    return () => {
      open = false;
    };
  }, [p.session.id]);
  const { models, value, current } = asModels(p.setting, valuesOf(p.setting, p.all), known);
  return (
    <ModelPicker
      models={models}
      current={current}
      close={p.close}
      pick={(m) => {
        p.close();
        const v = value.get(modelKey(m));
        if (v !== undefined) set(p.session, p.setting, v, p.said);
      }}
    />
  );
}

const ON_OFF: Value[] = [{ id: "true", label: "on", description: "", group: "", forModels: [] }, { id: "false", label: "off", description: "", group: "", forModels: [] }];

// Sets it; `said` hears why when the agent refused it.
function set(s: SessionView, x: SettingView, value: string, said: (t: string | undefined) => void) {
  if (value === x.current) return;
  said(undefined);
  void live.model(s.id, { setSetting: { id: x.id, value } }).then(
    (r) => !r.ok && said(`${x.name}: ${r.message}`),
    (e: Error) => said(`${x.name}: ${e.message}`),
  );
}

function Problem(p: { text?: string }) {
  return p.text ? <p className="order-5 w-full px-1.5 text-[12.5px] text-block" role="alert">{p.text}</p> : null;
}

const unknownNote = (x: SettingView) => (x.known ? "" : "PiRC could not read all of them");

/** On a computer: a chip for each setting, each opening a menu of its values. */
export function SettingChips(p: { session: SessionView; className: string }) {
  const all = boxSettings(p.session);
  const [problem, said] = useState<string>();
  return <>{all.map((x) => <Chip key={x.id} session={p.session} setting={x} all={all} className={p.className} said={said} />)}<Problem text={problem} /></>;
}

function Chip(p: { session: SessionView; setting: SettingView; all: SettingView[]; className: string; said: (t: string | undefined) => void }) {
  return isModel(p.setting) ? <ModelChip {...p} /> : <MenuChip {...p} />;
}

// The model: the model picker, searched, as on a computer without the
// session model.
function ModelChip(p: { session: SessionView; setting: SettingView; all: SettingView[]; className: string; said: (t: string | undefined) => void }) {
  const [open, setOpen] = useState(false);
  const layer = useLayer(open, () => setOpen(false));
  const x = p.setting;
  const group = groupOf(x);
  return (
    <>
      <button
        className={`${p.className} order-3 max-w-[18rem] disabled:opacity-60`}
        aria-haspopup="dialog"
        aria-label={`${x.name}: ${labelOf(x)}${group ? `, ${group}` : ""}${x.atComputer ? ", only at the computer" : ". Change it"}`}
        disabled={x.atComputer}
        title={x.atComputer ? `${x.name}: only at the computer` : undefined}
        onClick={() => {
          layer.show();
          setOpen(true);
        }}
      >
        <span className={group ? "max-w-[12rem] flex-none truncate" : "truncate"}>{labelOf(x)}</span>
        {group && <span className="min-w-0 truncate text-ink3">· {group}</span>}
        {!x.atComputer && <svg viewBox="0 0 10 10" className="size-2.5 flex-none fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>}
      </button>
      {open && <SettingModelPicker session={p.session} setting={x} all={p.all} close={layer.close} said={p.said} />}
    </>
  );
}

function MenuChip(p: { session: SessionView; setting: SettingView; all: SettingView[]; className: string; said: (t: string | undefined) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const x = p.setting;
  const values = x.kind === 2 ? ON_OFF : valuesOf(x, p.all);
  useEffect(() => {
    if (!open) return;
    box.current?.querySelector<HTMLButtonElement>("[aria-checked=true]")?.focus();
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      box.current?.querySelector<HTMLButtonElement>("[aria-haspopup]")?.focus();
    };
    document.addEventListener("pointerdown", away);
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("pointerdown", away);
      document.removeEventListener("keydown", key, true);
    };
  }, [open]);
  // A model is named alone, with its provider; anything else with its name.
  const said = x.category === 1 ? labelOf(x) : `${x.name}: ${labelOf(x)}`;
  const group = groupOf(x);
  return (
    <div ref={box} className="relative order-3 min-w-0">
      {open && (
        <div className="absolute bottom-full left-0 z-20 mb-1.5 max-h-[50vh] w-60 overflow-y-auto rounded-xl bg-card p-1 shadow-[0_8px_30px_rgb(20_20_40/0.18)] ring-[0.5px] ring-rule" role="menu" aria-label={x.name}>
          {grouped(values).map(([g, vs]) => [
            g && <p key={`group ${g}`} role="presentation" className="px-2.5 pt-2 pb-0.5 text-[11px] tracking-[0.04em] text-ink3 uppercase">{g}</p>,
            ...vs.map((v) => (
            <button
              key={v.id}
              role="menuitemradio"
              aria-checked={x.current === v.id}
              className="flex min-h-8 w-full items-center gap-2 rounded-lg px-2.5 py-1 text-left text-[13px] text-ink hover:bg-wash focus-visible:bg-wash focus-visible:outline-none"
              onClick={() => {
                setOpen(false);
                set(p.session, x, v.id, p.said);
              }}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate">{v.label}</span>
                {v.description && <span className="block truncate text-[11.5px] text-ink3">{v.description}</span>}
              </span>
              {x.current === v.id && <span className="text-ink2" aria-hidden="true">✓</span>}
            </button>
            )),
          ])}
          {unknownNote(x) && <p className="px-2.5 py-1.5 text-[11.5px] text-ink3">{unknownNote(x)}</p>}
        </div>
      )}
      <button
        className={`${p.className} max-w-[18rem] disabled:opacity-60`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={x.atComputer}
        title={x.atComputer ? `${x.name}: only at the computer` : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className={group ? "max-w-[12rem] flex-none truncate" : "truncate"}>{said}</span>
        {group && <span className="min-w-0 truncate text-ink3">· {group}</span>}
        {!x.atComputer && <svg viewBox="0 0 10 10" className="size-2.5 flex-none fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>}
      </button>
    </div>
  );
}

/** On a phone: one button saying them all, opening a sheet with each. */
export function SettingsSheetChip(p: { session: SessionView }) {
  const [open, setOpen] = useState(false);
  const [problem, said] = useState<string>();
  const sheet = useLayer(open, () => setOpen(false));
  // The model picker, over every model, opened from the sheet.
  const [picking, setPicking] = useState(false);
  const picker = useLayer(picking, () => setPicking(false));
  const all = boxSettings(p.session);
  // The model on top; under it, its provider and the others.
  const model = all.find((x) => x.category === 1);
  const rest = [model && groupOf(model), ...all.filter((x) => x !== model).map(labelOf)].filter(Boolean).join(" · ");
  return (
    <>
      <button
        className={SHEET_CHIP}
        aria-haspopup="dialog"
        aria-label={`${all.map((x) => `${x.name}: ${labelOf(x)}${groupOf(x) ? `, ${groupOf(x)}` : ""}`).join(", ")}. Change them`}
        onClick={() => {
          sheet.show();
          setOpen(true);
        }}
      >
        {model ? <TwoLines top={labelOf(model)} under={rest} /> : <span className="truncate">{all.map(labelOf).join(" · ")}</span>}
        <svg viewBox="0 0 10 10" className="size-2.5 flex-none fill-none stroke-current stroke-[1.4]" aria-hidden="true"><path d="M2 4l3 3 3-3" /></svg>
      </button>
      {open && (
        <Sheet title="Session settings" done="Done" close={sheet.close}>
          <SettingsGroups session={p.session} after={sheet.close} said={said} allModels={() => {
            sheet.close();
            // Once the sheet's step back has landed: one pushed before it
            // would be taken back with it.
            afterLayers(() => {
              picker.show();
              setPicking(true);
            });
          }} />
        </Sheet>
      )}
      {picking && model && <SettingModelPicker session={p.session} setting={model} all={all} close={picker.close} said={said} />}
      <Problem text={problem} />
    </>
  );
}

/** Each setting with its values to pick from, in a sheet; `after` runs once one is picked. */
export function SettingsGroups(p: { session: SessionView; after: () => void; said: (t: string | undefined) => void; allModels?: () => void }) {
  const all = boxSettings(p.session);
  return (
    <>
      {all.map((x) => (
        <div key={x.id}>
          <p className="pt-3 pb-1.5 text-[13px] font-semibold text-ink3 px-6">{x.name}{x.atComputer ? " · only at the computer" : ""}</p>
          {/* The model: the one now, and every one in the model picker. */}
          {isModel(x) && p.allModels ? (
            <SheetGroup>
              <SheetRow label={labelOf(x)} sub={groupOf(x) || undefined} checked disabled={x.atComputer} onClick={p.after} />
              {!x.atComputer && <SheetRow label="All models" value={<Icon name="chevron" />} onClick={p.allModels} />}
            </SheetGroup>
          ) : <>
          {grouped(x.kind === 2 ? ON_OFF : valuesOf(x, all)).map(([g, vs]) => (
          <div key={g}>
          {g && <p className="px-6 pt-1 pb-1 text-[12px] tracking-[0.03em] text-ink3 uppercase">{g}</p>}
          <SheetGroup>
            {vs.map((v) => (
              <SheetRow
                key={v.id}
                label={v.label}
                sub={v.description || undefined}
                checked={x.current === v.id}
                disabled={x.atComputer}
                onClick={() => {
                  p.after();
                  set(p.session, x, v.id, p.said);
                }}
              />
            ))}
          </SheetGroup>
          </div>
          ))}
          </>}
          {unknownNote(x) && <p className="px-5 pt-1 text-[12px] text-ink3">{unknownNote(x)}</p>}
        </div>
      ))}
    </>
  );
}
