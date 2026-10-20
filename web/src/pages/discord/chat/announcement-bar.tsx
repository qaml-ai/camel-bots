import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { Mic, X } from "lucide-react";
import { type MouseEvent, useEffect, useId, useState } from "react";
import { api, type Bot, type Me } from "@/api";
import { keys, useMe } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { ANNOUNCEMENT_COPY, boxBar, withPrompt } from "@/lib/announcement";
import type { LiveBarState } from "@/lib/live-bar";
import { cn } from "@/lib/utils";
import type { Announcement, AnnouncementAction } from "@shared/announcements";
import { chatUi, fillBox, focusComposer } from "./chat-store";
import { LiveBar, useLiveBar } from "./live-bar";

/** Closed in this tab (Try it, ×): gone at once, even should /api/me be asked again before the server has heard. */
const closedHere = new Set<string>();
/** What this page told the server already: each once a page (the server keeps each once anyway). */
const told = new Set<string>();
/** The bar came in once already: it doesn't again as the chat moves from bot to bot. */
let entered = false;

function tell(client: QueryClient, announcement: Announcement, action: AnnouncementAction) {
  const key = `${announcement}:${action}`;
  if (told.has(key)) return;
  told.add(key);
  void api.announcement(announcement, action).then(
    () => {
      if (action !== "shown") void client.invalidateQueries({ queryKey: keys.me });
    },
    () => {},
  );
}

/**
 * The bar above the chat's message box, one at a time (lib/announcement.ts boxBar): the LiveBar of the bot the chat is
 * about wins, being a must-do. An announcement waits for it, and until `settled`: the bots loaded and the chat read, so
 * which bot it's about is known (before, the first bot stands in, and another's LiveBar could take over a moment later).
 */
export function BoxBar({ bot, bots, settled }: { bot: Bot | null; bots: readonly Bot[]; settled: boolean }) {
  return bot ? <BotBars bot={bot} bots={bots} settled={settled} /> : <Bars bot={null} bots={bots} live={{ bar: null, settled }} />;
}

function BotBars({ bot, bots, settled }: { bot: Bot; bots: readonly Bot[]; settled: boolean }) {
  const live = useLiveBar(bot);
  return <Bars bot={bot} bots={bots} live={{ bar: live.bar, settled: settled && live.settled }} />;
}

function Bars({ bot, bots, live }: { bot: Bot | null; bots: readonly Bot[]; live: { bar: LiveBarState | null; settled: boolean } }) {
  const me = useMe().data;
  const bar = boxBar({ live, me, closed: closedHere, now: Date.now() });
  if (bar?.kind === "live") return bot ? <LiveBar key={bot.id} bot={bot} bar={bar.bar} /> : null;
  return bar ? <AnnouncementBar announcement={bar.announcement} bot={bot} bots={bots} /> : null;
}

/** Focus rings for the keyboard only, white on the gradient, with room around the button; at once (only colours fade). */
const RING = "transition-colors focus-visible:ring-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-white";

/** A sound wave, drawn once (no animation): bars of a voice around Try it, fading out before the text and the ×. */
const WAVE = [5, 9, 14, 8, 18, 26, 15, 22, 32, 20, 12, 24, 30, 16, 10, 19, 27, 14, 8, 12, 20, 11, 6, 9, 4];

/**
 * An announcement (lib/announcement.ts), above the message box: what's new in a headline and one line, Try it, which
 * puts a message ready to send in the box (it doesn't send it) and gives the box the focus, and ×. Either closes it for
 * good, on the server. It comes in once, gently (not with reduced motion), and nothing in it moves after.
 */
export function AnnouncementBar({ announcement, bot, bots }: { announcement: Announcement; bot: Bot | null; bots: readonly Bot[] }) {
  const id = useId();
  const client = useQueryClient();
  const copy = ANNOUNCEMENT_COPY[announcement];
  const [enter] = useState(() => !entered);
  useEffect(() => {
    entered = true;
    tell(client, announcement, "shown");
  }, [client, announcement]);
  const close = (action: "tried" | "dismissed") => {
    closedHere.add(announcement);
    tell(client, announcement, action);
    client.setQueryData<Me | null>(keys.me, (me) => (me ? { ...me, announcements: me.announcements.filter((other) => other !== announcement) } : me));
  };
  const tryIt = () => {
    close("tried");
    fillBox(withPrompt(chatUi().draft, copy.prompt(bot), bots));
  };
  const dismiss = (event: MouseEvent<HTMLButtonElement>) => {
    // From the keyboard, the focus goes on to the box; a tap on a phone doesn't open its keyboard.
    const keyboard = event.currentTarget.matches(":focus-visible");
    close("dismissed");
    if (keyboard) focusComposer();
  };

  // Narrow (a phone, or a laptop's chat beside the test channel), it's compact by its own width (@max-lg: under 512 px):
  // no mic or wave, and the line under the headline is left to screen readers.
  return (
    <section aria-labelledby={id} className={cn("@container mb-2", enter && "motion-safe:animate-in motion-safe:duration-300 motion-safe:ease-out motion-safe:fade-in motion-safe:slide-in-from-bottom-1")}>
      <div className="relative isolate flex items-center gap-3 overflow-hidden rounded-lg bg-[linear-gradient(100deg,#5865f2_0%,#6656ea_50%,#7e45d8_100%)] py-2.5 pr-2 pl-3 text-white shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)] @max-lg:gap-2 @max-lg:py-2 @max-lg:pr-1.5 @max-lg:pl-2.5">
        <svg aria-hidden viewBox="0 0 200 40" preserveAspectRatio="xMaxYMid meet" className="pointer-events-none absolute inset-y-0 right-0 -z-10 h-full w-[180px] text-white opacity-20 [mask-image:linear-gradient(to_right,transparent_10%,black_50%,black_70%,transparent_92%)] @max-lg:hidden">
          {WAVE.map((height, index) => (
            <rect key={index} x={index * 8} y={20 - height / 2} width={3} height={height} rx={1.5} fill="currentColor" />
          ))}
        </svg>
        <span aria-hidden className="grid size-10 flex-none place-items-center rounded-full bg-white/15 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.22)] @max-lg:hidden">
          <Mic className="size-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] leading-5 font-semibold text-white @max-lg:text-[13.5px] @max-lg:leading-[18px]">
            <span className="mr-2 inline-block rounded-full bg-white px-1.5 align-[1.5px] text-[10.5px] leading-4 font-bold tracking-[0.06em] text-[#4651d9] uppercase @max-lg:mr-1.5 @max-lg:px-1 @max-lg:text-[9.5px] @max-lg:leading-[14px]">New</span>
            <span id={id}>{copy.headline}</span>
          </h2>
          <p className="mt-0.5 text-[13px] leading-[18px] text-white/90 @max-lg:sr-only">{copy.line}</p>
        </div>
        <Button size="sm" onClick={tryIt} className={cn("h-8 bg-white px-3.5 font-semibold text-[#3f49cf] hover:bg-[#eceefe] @max-lg:px-2.5 @max-lg:text-[13px]", RING)}>
          {copy.button}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="Dismiss" title="Dismiss" onClick={dismiss} className={cn("text-white/80 hover:bg-white/15 hover:text-white dark:hover:bg-white/15", RING)}>
          <X />
        </Button>
      </div>
    </section>
  );
}
