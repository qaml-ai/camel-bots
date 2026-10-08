/**
 * Which UI to show: the current one, or the Discord-style one (docs/discord-ui.md) that's being built behind this
 * switch until it replaces it. `?ui=discord` turns it on and `?ui=classic` turns it off; the choice is remembered per
 * browser, so the switch only has to be in the address once.
 */
export type Ui = "classic" | "discord";

const KEY = "camel-bots:ui";

type UiStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function readUi(search: string, storage: UiStorage | null): Ui {
  const asked = new URLSearchParams(search).get("ui");
  if (asked === "discord" || asked === "classic") {
    try {
      if (asked === "discord") storage?.setItem(KEY, asked);
      else storage?.removeItem(KEY);
    } catch {
      // Not remembered this time.
    }
    return asked;
  }
  try {
    return storage?.getItem(KEY) === "discord" ? "discord" : "classic";
  } catch {
    return "classic";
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
