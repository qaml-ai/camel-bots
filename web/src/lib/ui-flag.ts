/**
 * Which UI to show: the Discord-style one (docs/discord-ui.md), which is the default, or the classic one, which stays
 * reachable for now. `?ui=classic` switches to the classic UI and `?ui=discord` back; the choice is remembered per
 * browser, so the switch only has to be in the address once.
 */
export type Ui = "classic" | "discord";

const KEY = "camel-bots:ui";

type UiStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function readUi(search: string, storage: UiStorage | null): Ui {
  const asked = new URLSearchParams(search).get("ui");
  if (asked === "discord" || asked === "classic") {
    try {
      // Only the way out is remembered: the default needs nothing (an older "discord" is the default too).
      if (asked === "classic") storage?.setItem(KEY, asked);
      else storage?.removeItem(KEY);
    } catch {
      // Not remembered this time.
    }
    return asked;
  }
  try {
    return storage?.getItem(KEY) === "classic" ? "classic" : "discord";
  } catch {
    return "discord";
  }
}

/** The UI for this page load. Reading `localStorage` itself throws when the browser blocks storage. */
export function currentUi(): Ui {
  let storage: UiStorage | null = null;
  try {
    storage = window.localStorage;
  } catch {
    // The switch still works for this page.
  }
  return readUi(window.location.search, storage);
}

let thisPage: Ui | undefined;

/** The UI for this page load, read once: links drop `?ui=` from the address, and blocked storage can't remember it. */
export function pageUi(): Ui {
  return (thisPage ??= currentUi());
}
