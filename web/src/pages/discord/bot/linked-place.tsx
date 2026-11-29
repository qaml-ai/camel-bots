import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { BOT_PAGE_PLACES, isTabPlace, type BotPagePlace } from "@shared/bot-page-places";
import type { SafetyKind } from "@shared/safety-limits";
import { collaborates, type Bot } from "@/api/types";
import { useI18n } from "@/i18n";
import { flashRow, showRow } from "./invite-link";

const ownerPlaces = new Set<BotPagePlace>(["app", "one-screen", "profile", "share", "public-link", "secrets", "webhooks", "more", "add-editor"]);

/** Mirrors the Settings, Share and Editors tabs. A window an editor can inspect is also reachable by link. */
export function placeAccess(place: BotPagePlace, bot: Pick<Bot, "app" | "sharing" | "banned">) {
  if (bot.app && (place === "look" || place === "public-link")) return "absent";
  if (place === "one-screen" && !bot.app) return "absent";
  if (place === "profile" && bot.app?.status !== "ready") return "absent";
  if (bot.banned && (BOT_PAGE_PLACES[place].tab === "share" || place === "add-editor" || place === "transfer")) return "absent";
  const ownAppIdentity = bot.app && (place === "name" || place === "picture");
  return collaborates(bot) && (ownerPlaces.has(place) || ownAppIdentity) ? "owner" : "available";
}

/** These windows fetch their own data after the bot loads. Configuration may also build an unpublished draft. */
const loadingWindows = new Set<BotPagePlace>(["config", "look", "webhooks", "one-screen", "profile"]);

/** A tab takes focus once its trigger is shown. Other places fall back to their row at the deadline. */
export function placeWait(place: BotPagePlace, elapsed: number) {
  // Transfer waits for its sharing read, however long (a failed read opens it with Try again): no deadline.
  if (isTabPlace(place) || place === "transfer") return undefined;
  return Math.max(0, (loadingWindows.has(place) ? 8000 : 3000) - elapsed);
}

export type PlaceOptions = { server?: string; stop?: SafetyKind };

/** A target can become ready before a suspended timer fires. Both paths check the same deadline. */
export function pendingPlace(place: BotPagePlace | undefined, options: PlaceOptions, done: () => void, ready: boolean) {
  if (!ready || !place) return null;
  let pending: BotPagePlace | undefined = place;
  const started = performance.now();
  const remaining = () => placeWait(place, performance.now() - started);
  function finish(act?: () => void) {
    if (!pending) return;
    pending = undefined;
    act?.();
    done();
  }
  const expire = () => finish(() => showRow(place));
  return {
    get place() { return pending; },
    ...options, remaining, finish, expire,
    arrive(open: (options: PlaceOptions) => void) {
      if (remaining() === 0) expire();
      else finish(() => open(options));
    },
  };
}

export const LinkedPlace = createContext<ReturnType<typeof pendingPlace>>(null);

export function LinkedPlaceProvider({ place, server, stop, done, bot, children }: PlaceOptions & {
  place?: BotPagePlace; done: () => void; bot?: Bot; children: ReactNode;
}) {
  const { t } = useI18n();
  const ready = !!bot;
  const link = useMemo(() => pendingPlace(place, { server, stop }, done, ready), [place, server, stop, done, ready]);
  const access = place && bot ? placeAccess(place, bot) : undefined;
  useEffect(() => {
    if (!link?.place || !bot) return;
    const id = link.place;
    if (access === "owner") link.finish(() => toast(t("Only {name}'s owner can open {place}. Ask them to change it.", { name: bot.name, place: t(BOT_PAGE_PLACES[id].label) })));
    if (access === "absent") link.finish();
  }, [link, bot, access, t]);
  useEffect(() => {
    if (!link?.place) return;
    const wait = link.remaining();
    if (wait === undefined) return;
    const timer = window.setTimeout(link.expire, wait);
    return () => window.clearTimeout(timer);
  }, [link]);
  return <LinkedPlace.Provider value={access === "available" ? link : null}>{children}</LinkedPlace.Provider>;
}

export function useLinkedPlace(place: BotPagePlace | undefined, { ready = true, open }: {
  ready?: boolean; open: (options: PlaceOptions) => void;
}) {
  const link = useContext(LinkedPlace);
  useEffect(() => {
    if (place && link?.place === place && ready) link.arrive(open);
  }, [place, ready, open, link]);
}

/** The place id doubles as the row's stable id, including the existing Secrets row. */
export function useLinkedRow(place: BotPagePlace, ready = true) {
  useLinkedPlace(place, { ready, open: () => showRow(place) });
  return place;
}

/** The Editors tab's dialogs keep their usual manual focus. An address opens on the dialog itself. */
export function useLinkedDialog(place: BotPagePlace, button: RefObject<HTMLButtonElement | null>, ready: boolean, open: () => void) {
  const fromLink = useRef(false);
  useLinkedPlace(place, { ready, open: () => { fromLink.current = true; open(); } });
  return {
    onOpenAutoFocus(event: Event) {
      if (fromLink.current && event.currentTarget instanceof HTMLElement) {
        event.preventDefault();
        event.currentTarget.focus();
      }
    },
    onCloseAutoFocus(event: Event) {
      if (button.current) {
        event.preventDefault();
        button.current.focus();
        if (fromLink.current) flashRow(place);
      }
      fromLink.current = false;
    },
  };
}
