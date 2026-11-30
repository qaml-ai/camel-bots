import { useI18n as useMessageTranslation } from "@/i18n";
import { REFERRAL_COPY as referralCopy } from "@shared/referral-copy";
import { referralNotice } from "@/lib/referral-notice";
import { Link } from "@tanstack/react-router";
import { ChartColumn, Clock, Coins, Gift, LogOut, ReceiptText, Settings, Zap } from "lucide-react";
import { useRef, type ReactNode } from "react";
import type { Bot, CreditsToday, Me } from "@/api";
import { useBots, useCreditsToday, useReferrals } from "@/api/queries";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar, useSignOut } from "@/components/user-menu";
import { openPaywall } from "@/lib/paywall";
import { creditsLine, planLine } from "@/lib/credits";
import { resetsIn } from "@/lib/credit-ledger";
import { botsUsage, poolUsage, whole, type Usage } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { focusSignInNext } from "@/pages/discord/signed-out";
import { settingsLink } from "@/pages/settings/settings-page";
import { CamelMark } from "./camel-mark";
import { UsageRing } from "./usage-ring";
import { useResetLine } from "./usage-card";

import { T, useI18n } from "@/i18n";

// Your initial, at the size of its avatar (`text-[36px]` on it).
const initial = "text-[0.42em] font-bold text-white";

/**
 * Your avatar at the bottom of the rail: who you're signed in as; while paid credits are on, today's free AI (camel-
 * builder and the shared bots pool) and your credits, then Buy credits (the paywall)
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
            {usage ? <UsageBlock today={usage} bots={bots ?? []} /> : null}
            {held || plan || me.unlimited ? (
              <DropdownMenuLabel className="grid py-1.5 pr-2 pl-[34px] font-normal">
                {/* A founder's account: no free AI amount to show (useCreditsToday reads none for it). */}
                {me.unlimited ? <span className="text-dc-strong">{translateMessage("Unlimited AI and no plan limits.")}</span> : null}
                {held ? <span className="text-dc-strong">{held}</span> : null}
                {plan ? <span className="text-xs text-muted-foreground">{plan}</span> : null}
              </DropdownMenuLabel>
            ) : null}
            {usage ? <DropdownMenuSeparator className="mx-0.5 mt-1.5 mb-1 bg-input" /> : null}
            <DropdownMenuItem onSelect={buy} className="gap-2.5">
              <Coins />
              <T source={"Buy credits"} />
            </DropdownMenuItem>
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
 * Free AI for the day, as two tiles of what's left; or for the month, one shared pool said once in the header and each
 * tile's own use. A plan in place of free AI (monthly): its credits left in the header, and when it renews.
 */
function UsageBlock({ today, bots }: { today: CreditsToday; bots: readonly Bot[] }) {
  const { t, locale } = useI18n();
  const resetLine = useResetLine();
  const now = Date.now();
  const builder = poolUsage(today, "builder", now, locale);
  const pool = botsUsage(today, now, locale);
  const balance = today.balance ?? 0;
  const monthly = today.period === "month", plan = today.plan ?? null;
  const heading = plan ? t("Plan credits") : t(monthly ? "Free AI this month" : "Free AI today");
  const n = (value: number) => whole(value, locale);
  const shared = today.botsPool ?? today.pools.find(row => row.pool === "builder") ?? null;
  // Monthly: the one pool, once. Each tile then says what it used.
  const amount = plan ? t("{n} left", { n: n(plan.credits) }) : monthly && shared ? t("{left} of {total} left", { left: n(shared.leftCredits), total: n(shared.freeCredits) }) : null;
  const used = monthly ? {
    builder: builder ? builder.row.usedCredits + builder.row.paidCredits : 0,
    bots: today.bots.reduce((sum, bot) => sum + bot.freeCredits + bot.paidCredits, 0),
  } : null;
  const reset = plan ? (builder ? resetLine(builder) : null) : t("Resets in {time}", { time: resetsIn(today.resetsAt, now, locale) });
  const line = balance < 0
    ? t("You owe {count} credits from a refund. Your next purchase pays them first.", { count: n(-balance) })
    : balance === 0 ? t("No credits left.") : plan ? t("Shared by camel-builder and your bots. Plan credits are used first.") : t("Shared by camel-builder and your bots. Used only after their free AI runs out.");
  return (
    <DropdownMenuGroup aria-label={heading} className="flex flex-col gap-2 px-0.5 pt-1.5 pb-1">
      <div className="flex flex-col gap-0.5 px-1.5">
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-xs font-semibold tracking-[0.02em] text-muted-foreground uppercase">{heading}</span>
          {reset ? (
            <span className="flex flex-none items-center gap-1 text-xs text-muted-foreground">
              <Clock aria-hidden className="size-3" />
              {reset}
            </span>
          ) : null}
        </div>
        {amount ? <span className="text-[13px] leading-[18px] font-semibold text-dc-strong tabular-nums">{amount}</span> : null}
      </div>
      <ul className="flex gap-1.5">
        {builder ? <Tile name="camel-builder" usage={builder} used={used?.builder} picture={<span className="grid size-10 place-items-center rounded-full bg-secondary text-white"><CamelMark className="size-6" /></span>} /> : null}
        {bots.length > 0 ? <Tile name={t("Your bots")} usage={pool} used={used?.bots} picture={<span className="grid size-10 place-items-center rounded-full bg-secondary"><Zap className="size-6" /></span>} /> : null}
      </ul>
      <div className={cn("mx-0.5 flex flex-col gap-1.5 rounded-lg border px-3 py-2.5", balance === 0 ? "border-dc-red-soft bg-destructive/10" : "border-gold-line bg-gold-soft")}>
        <div className="flex items-center gap-2">
          <Coins aria-hidden className={cn("size-5", balance === 0 ? "text-dc-red-soft" : "text-gold")} />
          <span className={cn("text-lg leading-6 font-bold tabular-nums", balance === 0 ? "text-dc-red-soft" : "text-dc-strong")}>{n(balance)}</span>
          <span className="text-[13px] text-dc-subtle">{t("Your credits")}</span>
        </div>
        <span className="min-h-[34px] text-xs leading-[17px] text-dc-subtle">{line}</span>
      </div>
    </DropdownMenuGroup>
  );
}

/** One pool's tile: its ring (space kept so tiles line up), its name, and what's left; or (`used`, monthly) what it used. */
function Tile({ name, usage, used, picture }: { name: string; usage: Usage | null; used?: number | undefined; picture: ReactNode }) {
  const { t, locale } = useI18n();
  const text = !usage ? null : used !== undefined ? t("{n} used", { n: whole(used, locale) })
    : usage.state === "free" ? t("{left} of {total} left", { left: whole(usage.row.leftCredits, locale), total: whole(usage.row.freeCredits, locale) }) : usage.state === "credits" ? t("On your credits") : t("Out of credits");
  return (
    <li className="flex min-w-0 flex-1 flex-col items-center gap-1 rounded-lg bg-dc-tile px-0.5 pt-2 pb-[9px]">
      <UsageRing usage={usage} avatar={40} gap={2} thickness={3} reserve pill pillBorder="border-dc-tile">
        {picture}
      </UsageRing>
      <span className="mt-px max-w-full truncate text-xs text-dc-subtle">{name}</span>
      {text ? (
        // On a phone's narrow menu, "On your credits" takes two lines rather than being cut off.
        <span className={cn("flex h-8 max-w-full items-center text-center text-xs leading-4 font-semibold text-balance tabular-nums", usage?.state === "credits" && !usage.plan ? "text-gold" : usage?.state === "out" ? "text-dc-red-soft" : "text-dc-strong")}>
          {text}
        </span>
      ) : null}
    </li>
  );
}
