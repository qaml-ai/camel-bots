import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api, type Me } from "@/api";
import { keys } from "@/api/queries";
import type { Announcement, AnnouncementAction, WindowAnnouncement } from "@shared/announcements";

/** Closed in this tab: gone even if /api/me is read before the server hears. */
export const closedHere = new Set<string>();
/** Each action once per page. The server keeps each once per account. */
const told = new Set<string>();

export function tell(client: QueryClient, announcement: Announcement, action: AnnouncementAction) {
  const key = `${announcement}:${action}`;
  if (told.has(key)) return;
  told.add(key);
  void api.announcement(announcement, action).then(
    () => { if (action !== "shown") void client.invalidateQueries({ queryKey: keys.me }); },
    () => {},
  );
}

export function closeAnnouncement(client: QueryClient, announcement: Announcement, action: "tried" | "dismissed") {
  closedHere.add(announcement);
  tell(client, announcement, action);
  client.setQueryData<Me | null>(keys.me, me => me ? { ...me, announcements: me.announcements.filter(id => id !== announcement) } : me);
}

// The page load owns this, not the chat mount. A shown window stays open through /api/me updates and remounts.
let windowState: { decision: "pending" | "waiting" | "declined" | "shown"; shown: boolean; open: boolean; id: WindowAnnouncement | null } = { decision: "pending", shown: false, open: false, id: null };
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useAnnouncementWindow = () => useSyncExternalStore(subscribe, () => windowState);
export const announcementWindow = () => windowState;
export function setAnnouncementWindow(patch: Partial<typeof windowState>) {
  if (Object.entries(patch).every(([key, value]) => windowState[key as keyof typeof windowState] === value)) return;
  windowState = { ...windowState, ...patch };
  for (const listener of listeners) listener();
}

/** A stalled chunk or request must give the announcement bars their turn. */
async function withinTenSeconds<T>(work: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Announcement timed out")), 10_000);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The first settled chat owns the decision, even when ineligible or busy. No later mount or refetch retries it. */
export async function considerAnnouncementWindow(
  calm: () => boolean,
  prepare: () => Promise<unknown>,
  claim: () => Promise<{ recorded: boolean }>,
  id?: WindowAnnouncement,
) {
  if (windowState.decision !== "pending") return;
  setAnnouncementWindow({ decision: "waiting" });
  try {
    if (calm()) {
      await withinTenSeconds(prepare);
      if (calm()) {
        const result = await withinTenSeconds(claim);
        // The server counted this showing. Keep it even if the chat got busy or unmounted during the claim.
        if (result?.recorded === true) {
          setAnnouncementWindow({ decision: "shown", shown: true, open: true, ...(id ? { id } : {}) });
          return;
        }
      }
    }
  } catch {
    // A missing chunk, an old node or a lost answer must never open the window.
  }
  setAnnouncementWindow({ decision: "declined" });
}
