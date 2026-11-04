import { useI18n as useMessageTranslation } from "@/i18n";
import { REFERRAL_COPY as referralCopy } from "@shared/referral-copy";
import { referralNotice } from "@/lib/referral-notice";
import { Link } from "@tanstack/react-router";
import { ChartColumn, Clock, Coins, Gift, LogOut, ReceiptText, Settings } from "lucide-react";
import { useRef, type ReactNode } from "react";
import type { Bot, CreditsToday, Me } from "@/api";
import { useBots, useCreditsToday, useReferrals } from "@/api/queries";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar, useSignOut } from "@/components/user-menu";
import { openPaywall } from "@/lib/paywall";
import { creditsLine, planLine } from "@/lib/credits";
import { faceOf } from "@/lib/rail";
import { resetsIn } from "@/lib/credit-ledger";
import { menuPools, usageOf, whole, type Usage, type UsageRow } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { focusSignInNext } from "@/pages/discord/signed-out";
import { settingsLink } from "@/pages/settings/settings-page";
import { BotPicture } from "./bot-picture";
import { CamelMark } from "./camel-mark";
import { UsageRing } from "./usage-ring";

import { T, useI18n } from "@/i18n";

// Your initial, at the size of its avatar (`text-[36px]` on it).
const initial = "text-[0.42em] font-bold text-white";

/**
 * Your avatar at the bottom of the rail: who you're signed in as; while paid credits are on, today's free AI (camel-
 * builder and the two bots that used the most, each with its ring) and your credits, then Buy credits (the paywall)
 * and Credits and usage (Settings' Credits); Get free credits, then Settings (everything else about the account: your
 * email, what camelBot DMs you about, the language), the team's dashboard for the team, and Sign out (POST
 * /auth/logout). It opens beside the rail, from the avatar up.
 */
export function AccountMenu({ me }: { me: Me }) {
  const { t: translateMessage } = useMessageTranslation();
  const { locale } = useI18n();
  const signOut = useSignOut();
  const referrals = useReferrals(me.referrals === true).data;
  const credits = me.credits;
  // Today's usage, once it's read: until then (or if it can't be), what they hold and their plan, as before.
  const today = useCreditsToday(!!credits).data;
  const bots = useBots(!!credits).data;
  const usage = credits && today && today.balance !== null && today.pools.some((row) => row.pool === "builder") ? today : null;
  const held = credits && !usage ? creditsLine(credits, locale) : null;
  const plan = credits && !usage ? planLine(credits, locale) : null;
  // Nothing left and something stopped: Buy credits moves into the credits card.
  const buyInCard = !!usage && usage.balance === 0 && usage.pools.some((row) => row.leftCredits <= 0);
  const avatar = useRef<HTMLButtonElement>(null);
  const buy = () => openPaywall("menu", avatar.current);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={avatar}
        aria-label={translateMessage("{value1}: your account", { value1: me.name })}
        className="rounded-full transition-shadow hover:ring-2 hover:ring-input focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:ring-2 data-[state=open]:ring-input"
      >
        <UserAvatar me={me} className="size-9 text-[36px]" initialClassName={initial} />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="right"
        align="end"
        sideOffset={14}
        className={cn("border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]", usage ? "w-[min(322px,calc(100vw-100px))]" : "max-w-[min(320px,calc(100vw-100px))] min-w-[240px]")}
      >
        <DropdownMenuLabel className="flex items-center gap-2.5 px-2 py-1.5 font-normal">
          <UserAvatar me={me} className="size-8 text-[32px]" initialClassName={initial} />
          <span className="grid min-w-0">
            <span className="truncate font-semibold text-dc-strong">{me.name}</span>
            {/* Which account this is: its email, when there's one. */}
            <span className="truncate text-xs text-muted-foreground">{me.email ? me.email.address : <T source={"Signed in with Discord"} />}</span>
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
        {credits ? (
          <>
            {usage ? <UsageBlock today={usage} bots={bots ?? []} buyInCard={buyInCard} onBuy={buy} /> : null}
            {held || plan ? (
              <DropdownMenuLabel className="grid py-1.5 pr-2 pl-[34px] font-normal">
                {held ? <span className="text-dc-strong">{held}</span> : null}
                {plan ? <span className="text-xs text-muted-foreground">{plan}</span> : null}
              </DropdownMenuLabel>
            ) : null}
            {usage ? <DropdownMenuSeparator className="mx-0.5 mt-1.5 mb-1 bg-input" /> : null}
            {buyInCard ? null : (
              <DropdownMenuItem onSelect={buy} className="gap-2.5">
                <Coins />
                <T source={"Buy credits"} />
              </DropdownMenuItem>
            )}
            <DropdownMenuItem asChild className="gap-2.5">
              <Link {...settingsLink("credits")}>
                <ReceiptText />
                <T source={"Credits and usage"} />
              </Link>
            </DropdownMenuItem>
          </>
        ) : null}
        {referrals?.enabled || me.rewards ? <DropdownMenuItem asChild className="gap-2.5"><Link to="/free-credits"><Gift />{referralCopy.menu}</Link></DropdownMenuItem> : null}
        {referrals?.invitedBy?.credits === "deferred" ? <DropdownMenuLabel className="whitespace-normal text-xs font-normal">{referralNotice(referrals.invitedBy)}</DropdownMenuLabel> : null}
        {credits || referrals?.enabled || me.rewards ? <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" /> : null}
        <DropdownMenuItem asChild className="gap-2.5">
          <Link {...settingsLink(undefined)}>
            <Settings />
            <T source={"Settings"} />
          </Link>
        </DropdownMenuItem>
        {/* The team's dashboard: only for the team (OPS_MCP_USERS), and nowhere else in the app. */}
        {me.ops ? (
          <DropdownMenuItem asChild className="gap-2.5">
            <Link to="/ops">
              <ChartColumn />
              <T source={"Team dashboard"} />
            </Link>
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          onSelect={() => {
            // The menu and the rail go away: the sign-in page takes focus, not <body>.
            focusSignInNext();
            void signOut();
          }}
          className="gap-2.5"
        >
          <LogOut />
          <T source={"Sign out"} />
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Free AI today (menus-D2): when it resets, up to three tiles (camel-builder, then the two bots that used the most),
 * how the rest are doing, and the credits card. `buyInCard`: none left and something stopped, so Buy credits is in it.
 */
function UsageBlock({ today, bots, buyInCard, onBuy }: { today: CreditsToday; bots: readonly Bot[]; buyInCard: boolean; onBuy: () => void }) {
  const { t, locale } = useI18n();
  const now = Date.now();
  const { builder, bots: shown, rest, restFree } = menuPools(today, bots);
  const of = (row: UsageRow | null) => usageOf(row, today, now, locale);
  const balance = today.balance ?? 0;
  const n = (value: number) => whole(value, locale);
  const more =
    rest === 0 ? null
    : restFree ? (rest === 1 ? t("+ 1 more bot. It has free AI left.") : rest === 2 ? t("+ 2 more bots. Both have free AI left.") : t("+ {n} more bots. All have free AI left.", { n: n(rest) }))
    : rest === 1 ? t("+ 1 more bot") : t("+ {n} more bots", { n: n(rest) });
  const line = balance < 0
    ? t("You owe {count} credits from a refund. Your next purchase pays them first.", { count: n(-balance) })
    : balance > 0 ? t("Shared by all your bots. Used only after a bot's free AI runs out.")
    : buyInCard ? t("None left. Buy some to keep going now, or wait for the reset.")
    : t("None left. When a bot's free AI runs out, it stops until the reset.");
  return (
    <DropdownMenuGroup aria-label={t("Free AI today")} className="flex flex-col gap-2 px-0.5 pt-1.5 pb-1">
      <div className="flex items-center justify-between gap-2 px-1.5">
        <span className="text-xs font-semibold tracking-[0.02em] text-muted-foreground uppercase">{t("Free AI today")}</span>
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Clock aria-hidden className="size-3" />
          {t("Resets in {time}", { time: resetsIn(today.resetsAt, now, locale) })}
        </span>
      </div>
      <ul className="flex gap-1.5">
        {builder ? <Tile name="camel-builder" usage={of(builder)} picture={<span className="grid size-10 place-items-center rounded-full bg-secondary text-white"><CamelMark className="size-6" /></span>} /> : null}
        {shown.map(({ bot, row }) => (
          <Tile key={bot.id} name={bot.name} usage={of(row)} picture={<BotPicture {...faceOf(bot)} className="size-10 text-[40px]" />} />
        ))}
      </ul>
      {more ? <span className="px-1.5 text-xs text-muted-foreground">{more}</span> : null}
      <div className="mx-0.5 flex flex-col gap-1.5 rounded-lg border border-gold-line bg-gold-soft px-3 py-2.5">
        <div className="flex items-center gap-2">
          <Coins aria-hidden className="size-5 text-gold" />
          <span className="text-lg leading-6 font-bold text-dc-strong tabular-nums">{n(balance)}</span>
          <span className="text-[13px] text-dc-subtle">{t("Your credits")}</span>
        </div>
        <span className="text-xs leading-[17px] text-dc-subtle">{line}</span>
        {buyInCard ? (
          <DropdownMenuItem onSelect={onBuy} className="mt-0.5 h-8 justify-center gap-2 rounded bg-brand font-medium text-white focus:bg-dc-blurple-hover focus:text-white [&_svg:not([class*='text-'])]:text-white">
            <Coins />
            {t("Buy credits")}
          </DropdownMenuItem>
        ) : null}
      </div>
    </DropdownMenuGroup>
  );
}

/** One pool's tile: its ring (room for both rings kept, so tiles line up), its name, and what's left. */
function Tile({ name, usage, picture }: { name: string; usage: Usage | null; picture: ReactNode }) {
  const { t, locale } = useI18n();
  const text = !usage ? null : usage.state === "free" ? t("{left} left", { left: whole(usage.row.leftCredits, locale) }) : usage.state === "credits" ? t("On your credits") : t("Out of credits");
  return (
    <li className="flex min-w-0 flex-1 flex-col items-center gap-1 rounded-lg bg-dc-tile px-0.5 pt-2 pb-[9px]">
      <UsageRing usage={usage} avatar={40} gap={2} thickness={3} reserve pill pillBorder="border-dc-tile">
        {picture}
      </UsageRing>
      <span className="mt-px max-w-full truncate text-xs text-dc-subtle">{name}</span>
      {text ? (
        // On a phone's narrow menu, "On your credits" takes two lines rather than being cut off.
        <span className={cn("max-w-full text-center font-semibold text-balance tabular-nums", text.length > 10 ? "text-xs leading-4" : "text-[13px] leading-[18px]", usage?.state === "credits" ? "text-gold" : usage?.state === "out" ? "text-dc-red-soft" : "text-dc-strong")}>
          {text}
        </span>
      ) : null}
    </li>
  );
}
