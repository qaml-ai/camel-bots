/**
 * Picture-in-picture: Discord's layout mode when the client sends it, else any frame this short. The page alone then,
 * from its first card, with no frame around it (activity.css, `html[data-compact]`): no top bar, no tabs, no page title,
 * no Switch bot.
 */
export const COMPACT_QUERY = "(max-height: 320px)";

let pip = false;
let short: MediaQueryList | null = null;

const apply = () => document.documentElement.toggleAttribute("data-compact", pip || !!short?.matches);

/** Starts following the frame's height. */
export function watchCompact() {
  short = window.matchMedia(COMPACT_QUERY);
  short.addEventListener("change", apply);
  apply();
}

/** What Discord said of its layout (discord.ts, `onLayout`). */
export function setPip(next: boolean) {
  pip = next;
  apply();
}
