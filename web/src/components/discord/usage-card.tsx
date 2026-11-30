import { openPaywall } from "@/lib/paywall";
import type { Bot, CreditsToday } from "@/api";
import { Link } from "@tanstack/react-router";
import { settingsLink } from "@/pages/settings/settings-page";
import { BotPicture } from "./bot-picture";
import { faceOf } from "@/lib/rail";
import { shortDate, timeLeft } from "@/lib/credit-ledger";
import { Clock, Zap, ChevronRight } from "lucide-react";
import { useI18n } from "@/i18n";
import { whole, botsUsage, mostUsedBots, showTimeWarning, showUsageRing, type Usage, type UsageState } from "@/lib/usage";
import { cn } from "@/lib/utils";

/** What a pool's state is called, on its chip and after its name for screen readers. */
export function useStateName() {
  const { t } = useI18n();
  return (state: UsageState) => (state === "free" ? t("On free AI") : state === "credits" ? t("On your credits") : t("Out of credits"));
}

/** The state as a small chip: blurple for free AI, gold on your credits, red when out. */
export function UsageChip({ state, className }: { state: UsageState; className?: string }) {
  const name = useStateName();
  return (
    <span
      className={cn(
        "flex h-5 flex-none items-center rounded-full px-2 text-xs font-semibold whitespace-nowrap",
        state === "free" ? "bg-brand/18 text-dc-blurple-text" : state === "credits" ? "bg-gold/16 text-gold" : "bg-destructive/16 text-dc-red-soft",
        className,
      )}
    >
      {name(state)}
    </span>
  );
}

/** "At this pace, your credits should last until…": the reset, or with a plan, its renewal. */
export function useLastsLine() {
  const { t } = useI18n();
  return (usage: Usage) => usage.plan?.renewsAt ? t("At this pace, your credits should last until your plan renews.") : t("At this pace, your credits should last until the reset.");
}

/** When the next credits come, by the clock: free AI's reset, or (a plan in place of free AI) its renewal or end. */
export function useResetLine() {
  const { t } = useI18n();
  return (usage: Usage, back = false): string | null => {
    if (usage.plan) return usage.plan.renewsAt ? t("Plan renews in {time}", { time: usage.resetsIn }) : usage.plan.endsAt ? t("Plan ends in {time}", { time: usage.resetsIn }) : null;
    if (usage.state === "out" && !back) return t("Resets in {time}", { time: usage.resetsIn });
    return back && usage.state !== "free" ? t("Free AI back in {time}", { time: usage.resetsIn })
      : back ? t("Free AI refills in {time}", { time: usage.resetsIn }) : t("Free AI resets in {time}", { time: usage.resetsIn });
  };
}

/** A plan's credits left and when it renews (or ends), in place of free AI. */
export function usePlanLine() {
  const { t, locale } = useI18n();
  return (plan: NonNullable<Usage["plan"]>) => {
    const n = whole(plan.credits, locale);
    return plan.renewsAt ? t("{n} plan credits left. Your plan renews on {date}.", { n, date: shortDate(plan.renewsAt, locale) })
      : plan.endsAt ? t("{n} plan credits left. Your plan ends on {date}.", { n, date: shortDate(plan.endsAt, locale) })
      : t("{n} plan credits left.", { n });
  };
}

/** The hover card's lines for a pool: what's left, what happens after, and (on credits) whether they last. */
export function useUsageLines() {
  const { t, locale } = useI18n();
  const lasts = useLastsLine(), planLine = usePlanLine();
  return (usage: Usage): string[] => {
    const n = (value: number) => whole(value, locale);
    const monthly = usage.period === "month";
    if (usage.plan) {
      if (usage.state === "out") return [t("Your credits are used up."), ...(usage.plan.renewsAt ? [t("It can't reply until your plan renews.")] : [])];
      const pace = usage.lasts === null ? [] : usage.lasts || !usage.runsOutIn ? [lasts(usage)] : [t("At this pace, your credits run out in about {time}.", { time: usage.runsOutIn })];
      return [planLine(usage.plan), t("{paid} from your credits so far this month.", { paid: n(usage.row.paidCredits) }), ...pace];
    }
    if (usage.state === "free") {
      const first = t(monthly ? "{left} of this month's free AI left." : "{left} of today's free AI left.", { left: n(usage.row.leftCredits) });
      if (usage.balance > 0) return [first, t("After that, it keeps going on your credits.")];
      return [first, t("After that, camel-builder stops until the reset.")];
    }
    if (usage.state === "credits") {
      const pace = usage.lasts === null ? [] : usage.lasts || !usage.runsOutIn ? [t("At this pace, your credits should last until the reset.")] : [t("At this pace, your credits run out in about {time}.", { time: usage.runsOutIn })];
      return [
        ...(usage.row.freeCredits > 0 ? [t(monthly ? "Used up this month's free AI." : "Used up its free AI for today.")] : []),
        t(monthly ? "{paid} from your credits so far this month." : "{paid} from your credits so far today.", { paid: n(usage.row.paidCredits) }),
        ...pace,
      ];
    }
    return [t("camel-builder's free AI and your credits are used up."), t("It can't reply until the reset.")];
  };
}

/**
 * A rail icon's hover card (D2's): its name and status line, the state's chip, a bar of free AI beside the
 * credits held, what that means in a few lines, and when free AI resets, with Buy credits when it's out or the
 * credits won't last. `onBuy`: the paywall.
 */
export function UsageCard({ name, sub, usage, onBuy }: { name: string; sub?: string; usage: Usage; onBuy: () => void }) {
  const { t, locale } = useI18n();
  const lines = useUsageLines()(usage);
  const reset = useResetLine()(usage);
  const n = (value: number) => whole(value, locale);
  const out = usage.state === "out";
  const buy = out || (usage.state === "credits" && usage.lasts === false);
  // A plan in place of free AI: no free AI half, only the credits.
  const free = !usage.plan;
  return (
    <div className="flex flex-col gap-2.5 text-left font-normal whitespace-normal">
      <div className="flex items-start justify-between gap-2">
        <span className="grid min-w-0">
          <span className="truncate text-sm font-semibold text-dc-strong">{name}</span>
          {sub ? <span className="text-xs text-muted-foreground">{sub}</span> : null}
        </span>
        <UsageChip state={usage.state} />
      </div>
      <div className="flex flex-col gap-1.5">
        <div aria-hidden className="flex h-2 gap-[3px]">
          {free ? (
            <span className="flex-[4] overflow-hidden rounded bg-input">
              <span className="block h-full rounded bg-brand" style={{ width: `${usage.free * 100}%` }} />
            </span>
          ) : null}
          <span className={cn("flex-[6] overflow-hidden rounded", usage.balance <= 0 ? "bg-input" : usage.state === "credits" ? "bg-gold" : "bg-gold/32")}>
            {usage.state === "credits" ? <span className="block h-full rounded bg-gold" style={{ width: "100%" }} /> : null}
          </span>
        </div>
        <div className="flex gap-[3px] text-xs leading-4 tabular-nums">
          {free ? (
            <span className="flex flex-[4] flex-col">
              <span className="text-muted-foreground">{t(usage.period === "month" ? "Free AI this month" : "Free AI today")}</span>
              <span className="font-semibold text-dc-strong">{t("{left} of {free}", { left: n(usage.row.leftCredits), free: n(usage.row.freeCredits) })}</span>
            </span>
          ) : null}
          <span className="flex flex-[6] flex-col">
            <span className="text-muted-foreground">{t("Your credits")}</span>
            <span className={cn("font-semibold", usage.balance > 0 ? "text-gold" : "text-dc-red-soft")}>{n(usage.balance)}</span>
          </span>
        </div>
      </div>
      <div className="flex flex-col gap-[3px] text-[13px] leading-[18px] text-dc-text">
        {lines.map((line) => <span key={line}>{line}</span>)}
      </div>
      <div className="flex items-center justify-between gap-3 border-t border-input pt-[9px]">
        {reset ? (
          <span className={cn("flex items-center gap-1.5 text-xs", out ? "text-dc-red-soft" : "text-muted-foreground")}>
            <Clock aria-hidden className="size-[13px] flex-none" />
            {reset}
          </span>
        ) : <span />}
        {buy ? (
          <button type="button" onClick={onBuy} className="rounded-sm text-xs font-semibold text-dc-blurple-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            {t("Buy credits")}
          </button>
        ) : null}
      </div>
    </div>
  );
}

/** The shared bots card uses the approved five moments, with honest fallbacks when pace is unread. */
export function useBotsCopy() {
  const { t, locale } = useI18n();
  const lasts = useLastsLine();
  return (usage: Usage, today: CreditsToday, most: string | undefined, now = Date.now()) => {
    const n = (value: number) => whole(value, locale);
    const left = n(usage.row.leftCredits), total = n(usage.row.freeCredits), balance = n(usage.balance);
    const freeAt = today.botsForecast?.poolRunsOutAt;
    const stopAt = today.botsForecast?.repliesStopAt;
    const freeTime = freeAt ? timeLeft(Date.parse(freeAt) - now, locale) : null;
    const gap = stopAt ? timeLeft(Date.parse(today.resetsAt) - Date.parse(stopAt), locale) : null;
    const freeLeft = t(usage.period === "month" ? "{left} of {total} free AI left this month." : "{left} of {total} free AI left today.", { left, total });
    // In monthly mode camel-builder spends the same pool, so the top bot may not have used most of it.
    if (usage.period === "month") most = undefined;
    const willStop = showTimeWarning(usage);
    if (usage.state === "out") return {
      head: t("Out of credits. No AI replies."),
      lines: [t("Your bots are still online, and anything that doesn't use AI still works."), t("Buying credits turns their AI back on right away."), ...(today.pools.some(row => row.pool === "builder" && row.leftCredits > 0) ? [t("camel-builder still has its own free AI.")] : [])],
    };
    if (usage.state === "credits" && usage.plan) return {
      head: willStop ? t("AI replies stop in about {time}.", { time: usage.runsOutIn! }) : t("Your bots are using your credits."),
      lines: willStop && gap && usage.plan.renewsAt ? [t("Your bots would go about {gap} without AI replies before your plan renews. More credits keep them going.", { gap })]
        : usage.lasts ? [lasts(usage)] : [],
    };
    if (usage.state === "credits") return {
      head: willStop ? t("AI replies stop in about {time}.", { time: usage.runsOutIn! }) : t("Free AI is used up. Your bots are on your credits now."),
      lines: gap ? [t("Your bots would go about {gap} without AI replies before free AI is back. More credits keep them going.", { gap })]
        : usage.lasts ? [lasts(usage)] : [],
    };
    if (willStop) return {
      head: t("AI replies stop in about {time}.", { time: usage.runsOutIn! }),
      lines: [...(most ? [t("{name} used most of it.", { name: most })] : []), ...(usage.balance > 0 && freeTime && gap
        ? [t("Free AI is gone in about {freeTime}, then your {n} credits run out too.", { freeTime, n: balance }),
          t("That leaves about {gap} with no AI replies before free AI is back.", { gap })]
        : [t("After that, no AI replies until free AI is back.")])],
    };
    if (usage.free <= 0.25) return {
      head: most ? t("{left} of {total} free AI left. {name} used most of it.", { left, total, name: most }) : freeLeft,
      lines: [usage.balance > 0 ? (usage.lasts ? lasts(usage) : t("When free AI runs out, your bots use your credits.")) : t("When it runs out, your bots get no AI replies until free AI is back.")],
    };
    return {
      head: freeLeft,
      lines: [usage.balance > 0 ? t("When it runs out, your {n} credits keep your bots going.", { n: balance }) : t("When it runs out, your bots get no AI replies until free AI is back.")],
    };
  };
}

export function BotsPoolSubtitle({ period, count, plan = false }: { period: Usage["period"]; count: number; plan?: boolean }) {
  const { t, locale } = useI18n();
  if (plan) return t("Uses your credits");
  if (period === "month") return t("Shared with camel-builder");
  return count === 1 ? t("Used by your bot") : t("Shared by all {n} bots", { n: whole(count, locale) });
}

export function BotsUsageCard({ today, bots, usage, onBuy, onSeeAll, sheet = false }: {
  today: CreditsToday; bots: readonly Bot[]; usage: Usage; onBuy(): void; onSeeAll?(): void; sheet?: boolean;
}) {
  const { t, locale } = useI18n();
  const used = mostUsedBots(today, bots).filter(entry => entry.used > 0);
  const copy = useBotsCopy()(usage, today, used[0]?.bot.name);
  const reset = useResetLine()(usage, true);
  const n = (value: number) => whole(value, locale);
  const willStop = showTimeWarning(usage);
  // A plan's people are on their credits as a matter of course: no call to buy until they're short.
  const buy = willStop || (usage.plan ? usage.state === "out" || usage.lasts === false : usage.state !== "free");
  const out = usage.state === "out";
  const free = !usage.plan;
  return <div data-slot="bots-usage-card" className="flex flex-col gap-2.5 text-left font-normal whitespace-normal">
    <div className="flex items-start justify-between gap-2">
      <span className="flex items-center gap-[9px]">
        <span className="grid size-[26px] flex-none place-items-center rounded-full bg-secondary"><Zap className="size-[15px]" /></span>
        <span className="grid"><span className="text-sm font-semibold text-dc-strong">{t("Your bots' AI")}</span><span className="text-xs text-muted-foreground"><BotsPoolSubtitle period={usage.period} count={bots.length} plan={!free} /></span></span>
      </span>
      <UsageChip state={usage.state} />
    </div>
    <p className={cn("text-[15px] leading-5 font-semibold", out ? "text-dc-red-soft" : (usage.state === "credits" && free) || willStop ? "text-gold" : "text-dc-strong")}>{copy.head}</p>
    <div>
      <div aria-hidden className="flex h-2 gap-[3px]">{free ? <span className="flex-[4] overflow-hidden rounded bg-input"><span className="block h-full rounded bg-brand" style={{ width: `${usage.free * 100}%` }} /></span> : null}<span className={cn("flex-[6] rounded", usage.balance <= 0 ? "bg-input" : usage.state === "credits" ? "bg-gold" : "bg-gold/32")} /></div>
      <div className="mt-1.5 flex gap-[3px] text-xs leading-4 tabular-nums">
        {free ? <span className="flex flex-[4] flex-col"><span className="text-muted-foreground">{t(usage.period === "month" ? "Free AI this month" : "Free AI today")}</span><b className="font-semibold text-dc-strong">{t("{left} of {total} left", { left: n(usage.row.leftCredits), total: n(usage.row.freeCredits) })}</b></span> : null}
        <span className="flex flex-[6] flex-col"><span className="text-muted-foreground">{t("Your credits")}</span><b className={cn("font-semibold", usage.balance > 0 ? "text-gold" : "text-dc-red-soft")}>{n(usage.balance)}</b></span>
      </div>
    </div>
    <div className="grid gap-[5px]">
      <div className="flex justify-between gap-2 text-xs text-muted-foreground"><span>{t(usage.period === "month" ? "Used most this month" : "Used most today")}</span><Link {...settingsLink("credits")} onClick={onSeeAll} className={cn("text-dc-subtle hover:underline", sheet && "-my-3.5 inline-flex min-h-11 items-center")}>{t("See every bot ›")}</Link></div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-dc-subtle">
        {used.slice(0, 2).map(({ bot, used }) => <span key={bot.id} className="inline-flex items-center gap-[5px]"><BotPicture {...faceOf(bot)} className="size-4 text-[16px]" />{bot.name}<b className="font-semibold text-dc-strong">{t("{n} used", { n: n(used) })}</b></span>)}
        {used.length > 2 ? <span className="text-muted-foreground">{t("+{n} more", { n: n(used.length - 2) })}</span> : null}
      </div>
    </div>
    <div className="text-[13px] leading-[18px] text-dc-text">{out ? <p>{copy.lines.join(" ")}</p> : copy.lines.map(line => <p key={line}>{line}</p>)}</div>
    <div className={cn("flex gap-3 border-t border-input pt-[9px]", sheet && buy ? "flex-col" : "items-center justify-between")}>
      {reset ? <span className={cn("flex items-center gap-1.5 text-xs whitespace-nowrap", out ? "text-dc-red-soft" : "text-muted-foreground")}><Clock className="size-[13px]" />{reset}</span> : <span />}
      <button type="button" onClick={onBuy} className={cn("rounded text-xs font-semibold whitespace-nowrap focus-visible:outline-2 focus-visible:outline-ring", buy ? cn("h-6 bg-brand px-2.5 text-white", sheet && "h-10 w-full text-[15px]") : cn("text-dc-blurple-text hover:underline", sheet && "-my-3.5 inline-flex min-h-11 items-center"))}>{t("Buy credits")}</button>
    </div>
  </div>;
}

/** A bot's card shows only its own use, followed by the shared pool's status. */
/** `note`: a line under its status (a transfer of its ownership that waits). */
export function BotUsageCard({ bot, sub, note, today }: { bot: Bot; sub: string; note?: string | undefined; today: CreditsToday }) {
  const { t, locale } = useI18n();
  const row = today.bots.find(row => row.bot === bot.id);
  if (!row) return <div>{bot.name}<div className="text-xs text-muted-foreground">{sub}</div>{note ? <div className="text-xs text-dc-text">{note}</div> : null}</div>;
  const total = row.freeCredits + row.paidCredits;
  const usage = botsUsage(today, Date.now(), locale);
  const out = usage?.state === "out" && bot.status !== "draft";
  const monthly = today.period === "month", plan = today.plan;
  const line = out ? !row.usesAi ? t("Doesn’t use AI, so it keeps working.")
      : plan ? plan.renewsAt ? t("No AI replies until your plan renews in {time}.", { time: usage.resetsIn }) : t("Out of credits. No AI replies.")
      : t("No AI replies until free AI is back in {time}.", { time: usage.resetsIn })
    : plan ? total > 0 ? t("Used {n} of your credits this month.", { n: whole(total, locale) }) : t("Hasn’t used any AI this month.")
    : row.paidCredits > 0 ? t(monthly ? "Used {n} this month, {paid} from your credits." : "Used {n} today, {paid} from your credits.", { n: whole(total, locale), paid: whole(row.paidCredits, locale) })
    : total > 0 ? t(monthly ? "Used {n} of your free AI this month." : "Used {n} of your bots’ free AI today.", { n: whole(total, locale) })
    : t(monthly ? "Hasn’t used any AI this month." : "Hasn’t used any AI today.");
  return <div className="grid gap-1 text-left font-normal">
    <b className="text-sm text-dc-strong">{bot.name}</b><span className="text-xs text-muted-foreground">{sub}</span>
    {note ? <span className="text-xs text-dc-text">{note}</span> : null}
    <div className="mt-1 flex h-2 gap-0.5 overflow-hidden rounded bg-input" aria-hidden><span className="bg-brand" style={{ flex: row.freeCredits }} /><span className="bg-gold" style={{ flex: row.paidCredits }} /></div>
    <span className={cn("text-xs", out && row.usesAi ? "text-dc-red-soft" : "text-dc-subtle")}>{line}</span>
    {row.paidCredits > 0 && !plan ? <span className="text-xs text-gold">{t("{free} free, then {paid} from your credits.", { free: whole(row.freeCredits, locale), paid: whole(row.paidCredits, locale) })}</span> : null}
  </div>;
}

export function BotUsageTile({ bot, today }: { bot: Bot; today: CreditsToday }) {
  const { t, locale } = useI18n();
  const botsCopy = useBotsCopy();
  const resetLine = useResetLine();
  const row = today.bots.find(row => row.bot === bot.id), pool = today.botsPool;
  if (!row || !pool) return null;
  const n = (value: number) => whole(value, locale);
  const monthly = today.period === "month";
  const others = monthly
    ? today.bots.reduce((sum, other) => other.bot === bot.id ? sum : sum + other.freeCredits, 0)
    : Math.max(0, pool.usedCredits - row.freeCredits);
  const builder = monthly
    ? Math.max(0, pool.usedCredits - today.bots.reduce((sum, bot) => sum + bot.freeCredits, 0))
    : 0;
  const now = Date.now();
  const usage = botsUsage(today, now, locale);
  const willStop = showTimeWarning(usage);
  const out = usage?.state === "out" && row.usesAi && bot.status !== "draft";
  const copy = usage?.state === "free" && usage.balance > 0 && willStop ? botsCopy(usage, today, undefined, now) : null;
  const most = [...today.bots].sort((a, b) => b.freeCredits + b.paidCredits - a.freeCredits - a.paidCredits)[0]?.bot === bot.id;
  return <div className="grid content-start gap-0.5 rounded-xl border bg-card px-4 py-3">
    <Link {...settingsLink("credits")} className="flex items-center justify-between text-xs text-muted-foreground">{t(monthly ? "AI this month" : "AI today")}<ChevronRight className="size-3.5" /></Link>
    <b className="text-lg text-dc-strong">{t("{n} used", { n: n(row.freeCredits + row.paidCredits) })}</b>
    {out ? <span className="text-xs text-dc-red-soft">{t("Out of credits. No AI replies.")}</span> : willStop ? <span className="text-xs text-gold">{t("AI replies stop in about {time}.", { time: usage!.runsOutIn! })}</span> : null}
    {today.plan ? null : <span className="text-xs text-dc-subtle">{row.paidCredits > 0 ? t("{free} free, then {paid} from your credits.", { free: n(row.freeCredits), paid: n(row.paidCredits) }) : t("All free")}</span>}
    {today.plan ? null : <>
      <div className="mt-2 flex justify-between gap-2 text-xs text-muted-foreground"><span>{t(monthly ? "Your free AI" : "Your bots' free AI")}</span><span>{pool.leftCredits > 0 ? t("{left} of {total} left", { left: n(pool.leftCredits), total: n(pool.freeCredits) }) : t("Used up")}</span></div>
      <div aria-hidden className="mt-[5px] flex h-2 gap-0.5">{[{ value: pool.leftCredits, color: "bg-brand" }, { value: row.freeCredits, color: "bg-[#b5bac1]" }, { value: others, color: "bg-[#555762]" }, { value: builder, color: "bg-[#80848e]" }].filter(part => part.value > 0).map(part => <span key={part.color} className={cn("min-w-[3px] rounded", part.color)} style={{ flex: part.value }} />)}</div>
      <div className="mt-[7px] flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-dc-subtle">
        {pool.leftCredits > 0 ? <span className="flex items-center gap-1"><i aria-hidden className="size-[7px] rounded-sm bg-brand" />{t("Left {n}", { n: n(pool.leftCredits) })}</span> : null}
        <span className="flex items-center gap-1"><i aria-hidden className="size-[7px] rounded-sm bg-[#b5bac1]" />{bot.name} {n(row.freeCredits)}</span>
        <span className="flex items-center gap-1"><i aria-hidden className="size-[7px] rounded-sm bg-[#555762]" />{t("Other bots {n}", { n: n(others) })}</span>
        {builder > 0 ? <span className="flex items-center gap-1"><i aria-hidden className="size-[7px] rounded-sm bg-[#80848e]" />{t("camel-builder {n}", { n: n(builder) })}</span> : null}
      </div>
    </>}
    {usage?.state === "free" && showUsageRing(usage) && most ? <span className="mt-1.5 text-xs text-dc-subtle">{t(monthly ? "{name} used the most this month." : "{name} used the most today.", { name: bot.name })}</span> : null}
    {copy ? <div className="mt-1.5 text-xs text-dc-subtle">{copy.lines.map(line => <p key={line}>{line}</p>)}</div> : null}
    {usage && resetLine(usage, true) ? <span className="mt-1.5 text-xs text-muted-foreground">{resetLine(usage, true)}</span> : null}
    {willStop || out ? <button type="button" onClick={() => openPaywall("menu")} className="mt-1.5 h-6 justify-self-start rounded bg-brand px-2.5 text-xs font-semibold text-white">{t("Buy credits")}</button> : null}
  </div>;
}
