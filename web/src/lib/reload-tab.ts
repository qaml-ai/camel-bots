/**
 * Loading the tab again, for a page's Reload when it can't draw itself (render.tsx). The Discord Activity's frame is
 * Discord's, and a reload there would lose its handshake, so the Activity starts its session again instead
 * (web/src/activity, setTabReload). Everywhere else it is the browser's reload.
 */
let reload: () => void = () => window.location.reload();

export const reloadTab = () => reload();

export function setTabReload(next: () => void) {
  reload = next;
}
