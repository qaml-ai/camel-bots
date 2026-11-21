/**
 * Loading the tab again, for a page that can't draw itself (render.tsx): the browser's reload. The Discord Activity's
 * frame is Discord's, and reloading it there would lose the handshake, so the Activity says it can't
 * (`setTabReload(null)`): a page that needs a newer build then asks the person to close the Activity and open it again.
 */
let reload: (() => void) | null = () => window.location.reload();

export const reloadTab = () => reload?.();
/** False in the Discord Activity: no Reload can help there. */
export const tabCanReload = () => reload !== null;

export function setTabReload(next: (() => void) | null) {
  reload = next;
}
