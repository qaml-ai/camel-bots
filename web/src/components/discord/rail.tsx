import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { settingsLink } from "@/pages/settings/settings-page";
import { Link, useMatchRoute } from "@tanstack/react-router";
import { CircleHelp, Gift, Plus, RotateCw, Zap, ZapOff } from "lucide-react";
import { lazy, Suspense, useRef, useState, type ReactElement, type ReactNode } from "react";
import { openPaywall, usePaywall } from "@/lib/paywall";

import type { Bot, CreditsToday, Me } from "@/api";
import { useAppGuilds, useBots, useCreditsToday } from "@/api/queries";
import { keyboardOnly, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { railBot, type RailBot } from "@/lib/rail";
import type { StatusDot } from "@/lib/status";
import { botsUsage, poolUsage, showUsageRing, type Usage } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { AccountMenu } from "./account-menu";
import { BotPicture } from "./bot-picture";
import { CamelMark } from "./camel-mark";
import { BotUsageCard, BotsUsageCard, UsageCard, useStateName } from "./usage-card";
import { ringSize, UsageRing } from "./usage-ring";
import { useGetHelp } from "./use-get-help";
import { useI18n } from "@/i18n";

// Its code loads when it first opens.
const PaywallDialog = lazy(() => import("./paywall-dialog").then(module => ({ default: module.PaywallDialog })));

// An icon's page is open at exactly its address, whatever the query string says (?installed=1): for
// its link's own aria-current, and for its pill.
const exact = { exact: true, includeSearch: false } as const;
const onPage = { includeSearch: false } as const;

// A round icon that rounds off into a square on hover and while its page is open, as in Discord's server list.
const icon =
  "grid size-11 place-items-center overflow-hidden rounded-full bg-muted text-foreground transition-[border-radius,background-color,color] duration-150 group-hover/item:rounded-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/**
 * An icon low on free AI, on credits or out: its picture smaller inside one ring, all of it in the 44px
 * icon's place and at most 3px either side (the gap between icons is 8px), so the column never moves. Its link is the
 * whole ringed shape, so the keyboard's ring goes around the ring, not over it.
 */
const RING = { avatar: 32, gap: 1.5, thickness: 3, radius: 10 };
const ringedIcon = "grid size-8 place-items-center overflow-hidden rounded-full bg-muted text-foreground transition-[border-radius,background-color,color] duration-150 group-hover/item:rounded-[11px]";
const ringedLink = "grid place-items-center rounded-full group-hover/item:rounded-[17px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
/** The rail shows a ring at a quarter of free AI or less, on credits, or out. */
const ringed = showUsageRing;
const ringBox = (usage: Usage) => {
  const size = ringSize(RING, usage.state);
  return { width: size, height: size, margin: (44 - size) / 2 };
};

/**
 * The one side nav (docs/discord-ui.md): camel-builder at the top, your bots, + for a new bot, and at the bottom Get
 * help above your avatar (the account menu). Only the middle scrolls.
 */
export function Rail({ me, className }: { me: Me; className?: string }) {
  const { t } = useI18n();
  const bots = useBots();
  // Today's free AI and credits, for each icon's ring and hover card (only while paid credits are on).
  const today = useCreditsToday(!!me.credits, true).data;
  const match = useMatchRoute();
  const home = !!match({ to: "/", ...onPage });
  const making = !!match({ to: "/new", ...onPage });
  // Get help starts on the bot whose page is open.
  const onBot = match({ to: "/bots/$botId", ...onPage });
  return (
    <nav aria-label={t("camel-builder and your bots")} className={cn("flex w-[72px] flex-none flex-col bg-background", className)}>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto py-3 [scrollbar-width:none]">
        <BuilderItem today={today} active={home} />
        <div aria-hidden className="h-0.5 w-8 flex-none rounded-full bg-input" />
        {bots.isPending ? <div aria-hidden className="size-11 flex-none animate-pulse rounded-full bg-muted" /> : null}
        {bots.isError ? (
          <RailItem tip="Your bots didn't load" sub="Click to try again" active={false}>
            <button type="button" aria-label={t("Your bots didn't load. Try again")} onClick={() => void bots.refetch()} className={cn(icon, "text-warning group-hover/item:bg-secondary")}>
              <RotateCw aria-hidden className={cn("size-5", bots.isFetching && "animate-spin")} />
            </button>
          </RailItem>
        ) : null}
        {bots.data?.length ? <BotsItem bots={bots.data} today={today} /> : null}
        {bots.data?.map((bot) => <BotItem key={bot.id} bot={bot} today={today} active={!!match({ to: "/bots/$botId", params: { botId: bot.id }, ...onPage })} />)}
        <RailItem tip="Make a new bot" active={making}>
          <Link
            to="/new"
            activeOptions={exact}
            aria-label={t("Make a new bot")}
            className={cn(icon, making ? "rounded-[14px] bg-success text-white" : "text-success group-hover/item:bg-success group-hover/item:text-white")}
          >
            <Plus className="size-[22px]" />
          </Link>
        </RailItem>
      </div>
      <div className="flex flex-none flex-col items-center gap-2 pt-2.5 pb-3.5">
        {me.referrals === true || me.rewards === true ? (
          <RailItem tip="Get free credits" sub="Invite friends, get people using your bots" active={!!match({ to: "/free-credits", ...onPage })}>
            <Link to="/free-credits" aria-label={t("Get free credits")} className={cn(icon, "text-brand group-hover/item:bg-brand group-hover/item:text-white")}>
              <Gift aria-hidden className="size-[22px]" />
            </Link>
          </RailItem>
        ) : null}
        <GetHelp botId={onBot ? onBot.botId : null} />
        <AccountMenu me={me} />
      </div>
      <PaywallHost />
    </nav>
  );
}

/** The paywall, beside the rail: also Settings' (over the page, the rail under it). Its code loads when it first opens. */
function PaywallHost() {
  const { trigger } = usePaywall();
  const [opened, setOpened] = useState(false);
  if (trigger && !opened) setOpened(true);
  return opened ? <Suspense fallback={null}><PaywallDialog /></Suspense> : null;
}

/** Get help: a ? that turns blurple on hover, opening the modal about the bot whose page is open (if any). */
function GetHelp({ botId }: { botId: string | null }) {
  const { t } = useI18n();
  const help = useGetHelp(botId);
  return (
    <>
      <RailItem tip="Get help" active={false}>
        <button
          {...help.trigger}
          type="button"
          aria-label={t("Get help")}
          className={cn(icon, "text-muted-foreground group-hover/item:bg-brand group-hover/item:text-white", help.open && "rounded-[14px] bg-brand text-white")}
        >
          <CircleHelp aria-hidden className="size-[22px]" />
        </button>
      </RailItem>
      {help.dialog}
    </>
  );
}

/** camel-builder: a square ring, as its icon is square on its page and on hover. */
function BuilderItem({ today, active }: { today: CreditsToday | undefined; active: boolean }) {
  const { t, locale } = useI18n();
  const stateName = useStateName();
  const usage = poolUsage(today, "builder", Date.now(), locale);
  const link = useRef<HTMLAnchorElement>(null);
  const label = t("camel-builder, make and change your bots");
  const card = usage ? <UsageCard name="camel-builder" sub="Make and change your bots" usage={usage} onBuy={() => openPaywall("menu", link.current)} /> : undefined;
  const colors = active ? "rounded-[14px] bg-white text-black" : "text-white group-hover/item:bg-white group-hover/item:text-black";
  return (
    <RailItem tip="camel-builder" sub="Make and change your bots" active={active} card={card}>
      {ringed(usage) ? (
        <Link ref={link} to="/" activeOptions={exact} aria-label={`${label}. ${stateName(usage.state)}`} className={cn(ringedLink, active && "rounded-[17px]")} style={ringBox(usage)}>
          <UsageRing usage={usage} avatar={RING.avatar} gap={RING.gap} thickness={RING.thickness} radius={RING.radius} shape={active ? "square" : "morph"} pill>
            <span className={cn(ringedIcon, active ? "rounded-[11px] bg-white text-black" : colors)}>
              <CamelMark className="size-[22px]" />
            </span>
          </UsageRing>
        </Link>
      ) : (
        <Link ref={link} to="/" activeOptions={exact} aria-label={label} className={cn(icon, colors)}>
          <CamelMark className="size-7" />
        </Link>
      )}
    </RailItem>
  );
}

function BotsItem({ bots, today }: { bots: readonly Bot[]; today: CreditsToday | undefined }) {
  const { t, locale } = useI18n();
  const [sheet, setSheet] = useState(false);
  const link = useRef<HTMLAnchorElement>(null);
  const usage = botsUsage(today, Date.now(), locale);
  const buy = () => { setSheet(false); openPaywall("menu", link.current); };
  const card = usage && today ? <BotsUsageCard today={today} bots={bots} usage={usage} onBuy={buy} /> : undefined;
  const color = usage?.state === "out" ? "text-dc-red-soft" : usage?.state === "credits" ? "text-gold" : ringed(usage) ? "text-dc-blurple-text" : "text-dc-text";
  return <>
    <RailItem tip={t("Your bots' AI")} active={false} card={sheet ? undefined : card}>
      <Link ref={link} {...settingsLink("credits")} aria-label={t("Your bots' AI")} data-slot="bots-bolt" className={cn("grid size-11 place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring", color)}
        onClick={event => { if (window.matchMedia("(max-width: 767px)").matches && card) { event.preventDefault(); setSheet(true); } }}>
        {ringed(usage) ? <UsageRing usage={usage} avatar={32} gap={1.5} thickness={3} pill><span className="grid size-8 place-items-center rounded-full bg-muted"><Zap className="size-[18px]" strokeWidth={2.2} /></span></UsageRing>
          : <span className="grid size-11 place-items-center rounded-full bg-muted"><Zap className="size-[22px]" /></span>}
      </Link>
    </RailItem>
    <Sheet open={sheet} onOpenChange={setSheet}>
      <SheetContent side="bottom" showCloseButton={false} aria-describedby={undefined} className="max-h-[90dvh] gap-3 overflow-y-auto rounded-t-2xl border-input bg-popover px-4 pt-2 pb-[max(22px,env(safe-area-inset-bottom))]">
        <span aria-hidden className="mb-0.5 h-1 w-9 flex-none self-center rounded bg-[#4e5058]" />
        <SheetTitle className="sr-only">{t("Your bots' AI")}</SheetTitle>
        {usage && today ? <BotsUsageCard today={today} bots={bots} usage={usage} onBuy={buy} sheet onSeeAll={() => setSheet(false)} /> : null}
      </SheetContent>
    </Sheet>
  </>;
}

function BotItem({ bot: full, today, active }: { bot: Bot; today: CreditsToday | undefined; active: boolean }) {
  const { t } = useI18n();
  const asks = full.app?.status === "ready" && full.status !== "paused" && full.status !== "draft" && full.bindings.length > 0;
  const servers = useAppGuilds(asks ? full.app!.id : null).data?.map((guild) => guild.id);
  const bot: RailBot = railBot(full, servers);
  const usage = botsUsage(today);
  const out = usage?.state === "out" && full.status !== "draft" && today?.bots.some(row => row.bot === full.id && row.usesAi);
  // A transfer of its ownership, waiting (pages/discord/bot/transfer.tsx): for the editor it's for, Discord's red
  // badge, as for a mention; for its owner, a line in its tooltip.
  const transfer = full.sharing?.transfer;
  const person = transfer?.person.name ?? t("Discord user");
  const asked = transfer?.direction === "incoming";
  const note = !transfer || full.banned ? undefined : asked ? t("{person} wants to make you its owner", { person }) : t("Waiting for {person} to become its owner", { person });
  const card = today ? <BotUsageCard bot={full} sub={bot.status} note={note} today={today} /> : undefined;
  const label = [bot.label, out ? t("Out of credits") : null, note].filter(Boolean).join(". ");
  return <RailItem tip={bot.name} sub={bot.status} note={note} active={active} dot={bot.dot} card={card} badge={out} mention={asked && !full.banned}>
    <Link to="/bots/$botId" params={{ botId: bot.id }} activeOptions={exact} aria-label={label} className={cn(icon, active && "rounded-[14px]")}>
      <BotPicture picture={bot.picture} emoji={bot.emoji} color={bot.color} className="size-full rounded-none bg-transparent" />
    </Link>
  </RailItem>;
}

/**
 * One rail icon: the pill on its left edge (short on hover, tall while its page is open), its tooltip and status dot.
 * `card`: today's usage in place of the tooltip's name and status (UsageCard, which has them at its top); the pointer
 * can move onto it, for its Buy credits.
 */
function RailItem({ tip, sub, note, active, dot, card, badge, mention, children }: {
  tip: string; sub?: string; note?: string | undefined; active: boolean; dot?: StatusDot | null; card?: ReactNode; badge?: boolean; mention?: boolean; children: ReactElement;
}) {
  return (
    <div data-slot="rail-item" className="group/item relative flex w-[72px] flex-none justify-center">
      <span
        data-slot="rail-pill"
        aria-hidden
        className={cn(
          "absolute top-1/2 left-0 w-1 -translate-y-1/2 rounded-r-[4px] bg-dc-strong transition-all duration-150",
          active ? "h-10 scale-100" : "h-2 scale-0 group-hover/item:h-5 group-hover/item:scale-100",
        )}
      />
      <Tooltip delayDuration={0} disableHoverableContent={!card}>
        <TooltipTrigger asChild onFocus={keyboardOnly}>
          {/* The trigger is this wrapper, not the link, so the tooltip doesn't describe the link: its label already
              says the same, and screen readers would say it twice. */}
          <span className="inline-flex rounded-full">{children}</span>
        </TooltipTrigger>
        {card ? (
          <TooltipContent
            side="right"
            sideOffset={18}
            arrow={false}
            collisionPadding={8}
            className="w-[min(344px,calc(100vw-96px))] rounded-lg border border-input bg-popover px-3.5 py-3 text-sm font-normal text-pretty text-dc-text shadow-[0_8px_24px_rgb(0_0_0/0.5)]"
          >
            {card}
          </TooltipContent>
        ) : (
          <TooltipContent
            side="right"
            sideOffset={18}
            arrow={false}
            className="flex flex-col rounded-md border border-input bg-popover px-3 py-[7px] text-sm font-semibold whitespace-nowrap text-dc-strong shadow-[0_8px_24px_rgb(0_0_0/0.5)]"
          >
            {tip}
            {sub ? <span className="text-xs font-normal text-muted-foreground">{sub}</span> : null}
            {note ? <span className="text-xs font-normal text-dc-text">{note}</span> : null}
          </TooltipContent>
        )}
      </Tooltip>
      {/* Discord's mention badge: a red pill with the count, at the icon's bottom right, cut out of the rail. In place of
          the status dot, which the tooltip still says. */}
      {mention ? <span data-slot="mention-badge" aria-hidden className="pointer-events-none absolute right-[7px] -bottom-1 grid h-[22px] min-w-[22px] place-items-center rounded-full border-[3px] border-background bg-dc-red-text px-1 text-xs leading-none font-bold text-white tabular-nums">1</span> : null}
      {badge ? <span data-slot="ai-off-badge" aria-hidden className="pointer-events-none absolute -top-[3px] right-[9px] grid size-[18px] place-items-center rounded-full border-2 border-background bg-[#2b2d31] text-dc-red-soft"><ZapOff className="size-2.5" strokeWidth={2.6} /></span> : null}
      {dot && !mention ? (
        <span
          data-slot="status-dot"
          data-dot={dot}
          aria-hidden
          className={cn("pointer-events-none absolute right-2.5 -bottom-[3px] size-3.5 rounded-full border-[3px] border-background", dot === "green" ? "bg-success" : "bg-warning")}
        />
      ) : null}
    </div>
  );
}
