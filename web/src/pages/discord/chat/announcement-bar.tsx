import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Gift, Video, Volume2, X } from "lucide-react";
import { type MouseEvent, useEffect, useId, useState } from "react";
import { api, type Bot, type Me } from "@/api";
import { keys, useMe, useBuilderBudget, useCreditsToday } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { ANNOUNCEMENT_COPY, boxBar, withPrompt, type AnnouncementCopy } from "@/lib/announcement";
import { messagesLeft, openPaywall, usageLevel, usePaywall, utcDay } from "@/lib/paywall";
import { creditsBar, useClosedBars } from "@/lib/usage";
import { CreditsUsageBar, UsageBar } from "./usage-bar";
import type { LiveBarState } from "@/lib/live-bar";
import { cn } from "@/lib/utils";
import type { Announcement, AnnouncementAction } from "@shared/announcements";
import { chatUi, fillBox, focusComposer } from "./chat-store";
import { LiveBar, useLiveBar } from "./live-bar";

import {T, useI18n} from "@/i18n";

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
  const budget = useBuilderBudget(!!me?.credits);
  const { outOn, lowClosedOn } = usePaywall();
  const usage = usageLevel({ budget: budget.data, budgetDay: budget.dataUpdatedAt ? utcDay(budget.dataUpdatedAt) : null, credits: me?.credits ?? null, outOn, lowClosedOn });
  // With credits held: whether they'll last, and camel-builder's free AI nearly used (closed for the day by ×).
  const today = useCreditsToday(!!me?.credits).data;
  const credits = creditsBar(today, useClosedBars(me?.id));
  const bar = boxBar({ live, me, usage, credits, closed: closedHere, now: Date.now() });
  if (bar?.kind === "live") return bot ? <LiveBar key={bot.id} bot={bot} bar={bar.bar} /> : null;
  if (bar?.kind === "usage") return <UsageBar level={bar.level} left={budget.data ? messagesLeft(budget.data) : 1} />;
  if (bar?.kind === "credits") return me && today ? <CreditsUsageBar level={bar.level} today={today} me={me} /> : null;
  return bar ? <AnnouncementBar announcement={bar.announcement} bot={bot} bots={bots} /> : null;
}

/** Button's focus ring (the keyboard's only, 2px out), white on the gradient. */
const RING = "focus-visible:outline-white";

/**
 * An announcement (lib/announcement.ts), above the message box: what's new in a headline and one line, Try it, which
 * puts a message ready to send in the box (it doesn't send it) and gives the box the focus, and ×. Either closes it for
 * good, on the server. It comes in once, gently (not with reduced motion), and nothing in it moves after.
 */
export function AnnouncementBar({ announcement, bot, bots }: { announcement: Announcement; bot: Bot | null; bots: readonly Bot[] }) {
  const { t } = useI18n();
  const id = useId();
  const client = useQueryClient();
  const navigate = useNavigate();
  const copy: AnnouncementCopy = ANNOUNCEMENT_COPY[announcement];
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
    if (copy.to) void navigate({ to: copy.to });
    else if (copy.opens) openPaywall(copy.opens);
    else if (copy.prompt) fillBox(withPrompt(chatUi().draft, t(copy.prompt(bot)), bots));
  };
  const dismiss = (event: MouseEvent<HTMLButtonElement>) => {
    // From the keyboard, the focus goes on to the box; a tap on a phone doesn't open its keyboard.
    const keyboard = event.currentTarget.matches(":focus-visible");
    close("dismissed");
    if (keyboard) focusComposer();
  };

  // Narrow (a phone, or a laptop's chat beside the test channel), it's compact by its own width (@max-lg: under 512 px):
  // no speaker, and the line under the headline is left to screen readers.
  return (
    <section aria-labelledby={id} className={cn("@container mb-2", enter && "motion-safe:animate-in motion-safe:duration-300 motion-safe:ease-out motion-safe:fade-in motion-safe:slide-in-from-bottom-1")}>
      <div className="flex items-center gap-3 rounded-lg bg-[linear-gradient(100deg,#5865f2_0%,#6656ea_50%,#7e45d8_100%)] py-2.5 pr-2 pl-3 text-white shadow-[inset_0_0_0_1px_rgb(255_255_255/0.12)] @max-lg:gap-2 @max-lg:py-2 @max-lg:pr-1.5 @max-lg:pl-2.5">
        {/* A speaker, Discord's voice-channel icon: bots that speak (the test channel's mic is for recording). */}
        <span aria-hidden className="grid size-10 flex-none place-items-center rounded-full bg-white/15 shadow-[inset_0_0_0_1px_rgb(255_255_255/0.22)] @max-lg:hidden">
          {copy.to ? <Video className="size-5" /> : copy.opens ? <Gift className="size-5" /> : <Volume2 className="size-5" />}
        </span>
        <div className="mr-2 min-w-0 flex-1 @max-lg:mr-0">
          <h2 className="text-[15px] leading-5 font-semibold text-pretty text-white @max-lg:text-[13.5px] @max-lg:leading-[18px]">
            <span className="mr-2 inline-block rounded-full bg-white px-1.5 align-[1.5px] text-[10.5px] leading-4 font-bold tracking-[0.06em] text-[#4651d9] uppercase @max-lg:mr-1.5 @max-lg:px-1 @max-lg:text-[9.5px] @max-lg:leading-[14px]">
              {/* Capitals sit high in their line, and the tracking leaves room after the W: down 1px, and that room taken
                  off. The smaller compact pill needs 0.75px, by a translate: Chrome moves text by `top` in whole pixels. */}
              <span className="relative top-px -mr-[0.06em] @max-lg:top-0 @max-lg:inline-block @max-lg:translate-y-[0.75px]"><T source={"New"} /></span>
            </span>
            <span id={id}>{t(copy.headline)}</span>
          </h2>
          {/* Balanced lines: no word or two left alone on the second. */}
          <p className="mt-0.5 text-[13px] leading-[18px] text-balance text-white @max-lg:sr-only">{t(copy.line)}</p>
        </div>
        <Button size="sm" onClick={tryIt} className={cn("h-8 bg-white px-3.5 font-semibold text-[#3f49cf] hover:bg-[#eceefe] @max-lg:px-2.5 @max-lg:text-[13px]", RING)}>
          {t(copy.button)}
        </Button>
        {/* Compact, a finger-sized target: 44 px square around the 32 px button, drawn by nothing, moving nothing. */}
        <Button variant="ghost" size="icon-sm" aria-label={t("Dismiss")} title={t("Dismiss")} onClick={dismiss} className={cn("relative text-white/80 hover:bg-white/15 hover:text-white @max-lg:after:absolute @max-lg:after:-inset-1.5 @max-lg:after:content-[''] dark:hover:bg-white/15", RING)}>
          <X />
        </Button>
      </div>
    </section>
  );
}
