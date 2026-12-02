// The first pages' frame, shared by signing in and the hosted web client's
// join: the mark, a title, a sentence, and the action.
import { useLayoutEffect } from "react";

import { pinLook } from "./look.ts";

// One centred column: the mark, a title, a sentence and the action under
// them, with what went wrong just above it; on a phone the action sits low
// enough for a thumb. Always in Native, the default, as most who see these
// pages have chosen no look yet, so that PiRC looks the same before
// signing in whatever a browser kept.
export function Screen(p: { title: string; lead?: React.ReactNode; error?: string; children: React.ReactNode }) {
  useLayoutEffect(() => pinLook("native"), []);
  return (
    <div className="flex h-app flex-col items-center bg-paper px-7 pt-[max(3rem,env(safe-area-inset-top))] pb-[max(4rem,calc(env(safe-area-inset-bottom)+2rem))] sm:justify-center">
      <div className="flex w-full max-w-sm flex-1 flex-col items-center justify-center gap-3.5 text-center sm:flex-none">
        <Mark />
        <h1 className="mt-2 font-ui text-[30px] leading-[1.1] font-bold tracking-[-0.01em] text-balance">{p.title}</h1>
        {p.lead && <p className="max-w-[30ch] font-ui text-base leading-[1.55] text-ink2">{p.lead}</p>}
      </div>
      <div className="flex w-full max-w-sm flex-col gap-3.5 sm:mt-10">
        {p.error && <p className="flex gap-2 rounded-xl bg-block-wash px-3 py-2.5 text-[14.5px] leading-snug text-block" role="alert"><span className="font-mono font-semibold">×</span>{p.error}</p>}
        {p.children}
      </div>
    </div>
  );
}

// PiRC's mark, the app's icon, in every look.
export function Mark() {
  return <img src="/icon-192.png" alt="PiRC" className="size-[92px] rounded-[22px] shadow-[0_10px_30px_rgb(0_0_0/0.18)]" />;
}

export const button = "flex h-13 w-full items-center justify-center rounded-[14px] bg-accent text-[17px] font-semibold text-on-accent disabled:opacity-40";
