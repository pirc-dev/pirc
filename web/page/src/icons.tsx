// The few line icons the page uses, drawn in the text's colour.
const paths = {
  back: <path d="M15 5l-7 7 7 7" />,
  chevron: <path d="M9 6l6 6-6 6" />,
  plus: <path d="M12 5v14M5 12h14" />,
  down: <path d="M12 5v14M6 13l6 6 6-6" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  expand: <path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7" />,
  image: <><rect x="3.5" y="5" width="17" height="14" rx="2.5" /><circle cx="9" cy="10" r="1.6" /><path d="M4 17l5-4.5 3.5 3 3-2.5 4.5 4" /></>,
  clip: <path d="M20 11.5l-7.8 7.8a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8" />,
  file: <><path d="M14 3.5H7.5a2 2 0 00-2 2v13a2 2 0 002 2h9a2 2 0 002-2V8z" /><path d="M14 3.5V8h4.5" /></>,
  activity: <><circle cx="12" cy="12" r="8" /><circle cx="12" cy="12" r="3" fill="currentColor" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="M16 16l4 4" /></>,
  run: <path d="M4.5 6l5.5 6-5.5 6M12 18.5h7.5" />,
  edit: <path d="M15.5 4.5l4 4L8.5 19.5H4.5v-4z" />,
  web: <><circle cx="12" cy="12" r="8.5" /><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17" /></>,
  settings: <><path d="M18.59 9.96L21.02 10.17 21.02 13.83 18.59 14.04 18.1 15.22 19.67 17.08 17.08 19.67 15.22 18.1 14.04 18.59 13.83 21.02 10.17 21.02 9.96 18.59 8.78 18.1 6.92 19.67 4.33 17.08 5.9 15.22 5.41 14.04 2.98 13.83 2.98 10.17 5.41 9.96 5.9 8.78 4.33 6.92 6.92 4.33 8.78 5.9 9.96 5.41 10.17 2.98 13.83 2.98 14.04 5.41 15.22 5.9 17.08 4.33 19.67 6.92 18.1 8.78z" /><circle cx="12" cy="12" r="3" /></>,
  side: <><rect x="3.5" y="5" width="17" height="14" rx="2.5" /><path d="M9.5 5v14M5.8 8.5h1.6M5.8 11h1.6" /></>,
  muted: <><path d="M18 15.5V11a6 6 0 00-9.2-5.1M6.3 8.6A6 6 0 006 11v4.5L4.5 17h11.8M10 20h4M4 4l16 16" /></>,
  pin: <path d="M9 4h6M10 4v5.5L6.5 14h11L14 9.5V4M12 14v6" />,
  tool: <path d="M14.5 4a4.5 4.5 0 00-4.2 6.1l-5.6 5.6a2 2 0 002.8 2.8l5.6-5.6A4.5 4.5 0 0019.5 8.5l-2.6 2.6-2.6-.6-.6-2.6z" />,
  think: <path d="M9.5 18h5M10.5 21h3M12 3a6 6 0 00-3.6 10.8c.6.5 1 1.2 1 2v.2h5.2v-.2c0-.8.4-1.5 1-2A6 6 0 0012 3z" />,
  more: <><circle cx="5.5" cy="12" r="1.2" fill="currentColor" /><circle cx="12" cy="12" r="1.2" fill="currentColor" /><circle cx="18.5" cy="12" r="1.2" fill="currentColor" /></>,
};

export function Icon(p: { name: keyof typeof paths; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" className={`flex-none fill-none stroke-current stroke-[1.6] ${p.className ?? "size-[1em]"}`} strokeLinecap="round" strokeLinejoin="round">
      {paths[p.name]}
    </svg>
  );
}
