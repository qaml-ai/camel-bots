import { Gauge, Sparkles, X, Zap } from "lucide-react";
import { FREE_TIER } from "@shared/free-tier";
import { TIER_LIMITS, type PlanTier } from "@shared/tiers";
import { capacityTimes } from "@shared/capacity";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { Bot as BotIcon, ChevronDown, ChevronRight, Clock, Coins } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { Bot, CreditLedger, CreditsToday, MeCredits } from "@/api";
import { keys, refreshCreditsToday, useBots, useCredits, useCreditsToday, useMe, useReferrals, useUpdateMe } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelMark } from "@/components/discord/camel-mark";
import { UsageRing } from "@/components/discord/usage-ring";
import { BotsPoolSubtitle, useBotsCopy, useLastsLine, useResetLine } from "@/components/discord/usage-card";
import { Button } from "@/components/ui/button";
import { translate, useI18n } from "@/i18n";
import {
  billingErrorMessage,
  checkoutStatusMessage,
  handleCheckoutReturn,
  openBillingPortal,
  useBillingConfig,
} from "@/lib/billing";
import { openPaywall } from "@/lib/paywall";
import { faceOf } from "@/lib/rail";
import { historyName, poolName, resetsIn, resourceName, shortDate, signedCredits, credits as decimal } from "@/lib/credit-ledger";
import { botsUsage, mostUsedBots, showTimeWarning, lastSevenDays, lotParts, todaysKinds, usageOf, whole, type Usage } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { Label, SwitchRow } from "@/pages/settings/sections";

/**
 * Credits and usage (Settings, D2's): current plan & bot capacity, what a person holds and what uses it (GET /api/credits),
 * side-by-side Plus/Pro plan comparison & one-time top-up packs, each pool's AI today, the last 7 days, and credit history.
 */
export function CreditsPage({ embedded = false }: { embedded?: boolean }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [pages, setPages] = useState<number[]>([]);
  const [checkoutBanner, setCheckoutBanner] = useState<{ tone: "ok" | "info" | "error"; text: string } | null>(null);
  const ledger = useCredits("day");
  const me = useMe().data;
  const today = useCreditsToday(!!me?.credits).data ?? null;
  const bots = useBots().data ?? [];
  const referrals = useReferrals(me?.referrals === true).data;
  const offerFree = !!(referrals?.enabled || me?.rewards);

  useEffect(() => {
    let active = true;
    void handleCheckoutReturn()
      .then((outcome) => {
        if (!active || !outcome) return;
        if (outcome.state === "canceled") {
          setCheckoutBanner({ tone: "info", text: translate("Checkout canceled. Nothing was charged.") });
          return;
        }
        setCheckoutBanner({
          tone: outcome.result.status === "paid" ? "ok" : "info",
          text: checkoutStatusMessage(outcome.result),
        });
        void client.invalidateQueries({ queryKey: keys.me });
        void client.invalidateQueries({ queryKey: ["credits"] });
        void refreshCreditsToday(client);
      })
      .catch((error) => {
        if (!active) return;
        setCheckoutBanner({ tone: "error", text: billingErrorMessage(error) });
      });
    return () => { active = false; };
  }, [client]);

  if (ledger.isError) return <p role="alert" className={embedded ? undefined : "p-6"}>{t("Your credits couldn't be read just now. Try again in a minute.")}</p>;
  if (!ledger.data) return embedded ? <div className="min-h-60" aria-busy="true" /> : <main className="min-h-dvh" aria-busy="true" />;
  return (
    <CreditsView
      ledger={ledger.data}
      today={today}
      bots={bots}
      tier={me?.credits?.plan?.tier ?? me?.tier ?? "free"}
      credits={me?.credits ?? null}
      unlimited={me?.unlimited === true}
      offerFree={offerFree}
      older={pages}
      onOlder={next => setPages(list => [...list, next])}
      checkoutBanner={checkoutBanner}
      onDismissBanner={() => setCheckoutBanner(null)}
      embedded={embedded}
    />
  );
}

/** `embedded`: inside Settings (pages/settings), whose own heading names it: the sections only. */
export function CreditsView({
  ledger,
  today = null,
  bots = [],
  tier = "free",
  credits = null,
  unlimited = false,
  offerFree = false,
  older,
  onOlder,
  now = Date.now(),
  checkoutBanner = null,
  onDismissBanner,
  embedded = false,
}: {
  ledger: CreditLedger;
  today?: CreditsToday | null;
  bots?: readonly Bot[];
  tier?: PlanTier;
  credits?: MeCredits;
  /** One of the founders' accounts (/api/me's `unlimited`): no plan limits and no AI limit. */
  unlimited?: boolean;
  offerFree?: boolean;
  older: number[];
  onOlder(next: number): void;
  now?: number;
  checkoutBanner?: { tone: "ok" | "info" | "error"; text: string } | null;
  onDismissBanner?: () => void;
  embedded?: boolean;
}) {
  const { t, number } = useI18n();
  const faces = { bots, ledger };
  const monthly = (ledger.today?.period ?? today?.period ?? credits?.freePeriod) === "month";
  const sections = (
    <>
      {checkoutBanner ? (
        <div
          role={checkoutBanner.tone === "error" ? "alert" : "status"}
          className={cn(
            "flex items-center justify-between gap-3 rounded-lg border px-3.5 py-2.5 text-[13px]",
            checkoutBanner.tone === "ok"
              ? "border-dc-green/40 bg-dc-green/10 text-dc-strong"
              : checkoutBanner.tone === "error"
                ? "border-destructive/30 bg-destructive/10 text-destructive"
                : "border-brand/30 bg-brand/10 text-dc-text",
          )}
        >
          <span>{checkoutBanner.text}</span>
          {onDismissBanner ? (
            <button type="button" onClick={onDismissBanner} aria-label={t("Dismiss")} className="rounded p-0.5 opacity-75 hover:opacity-100">
              <X aria-hidden className="size-4" />
            </button>
          ) : null}
        </div>
      ) : null}
      <p className="-mt-1.5 pb-1 text-sm leading-5 text-dc-subtle">
        {monthly && tier !== "free" ? (
          t("{plan} includes {credits} AI credits a month for camel-builder and your bots. After that, they use your other credits.", {
            plan: TIER_LIMITS[tier].name, credits: number(TIER_LIMITS[tier].monthlyCredits),
          })
        ) : monthly ? (
          t("Free accounts include {monthly} AI credits a month, shared by camel-builder and your bots. After that, they use your credits. New accounts also get {welcome} welcome credits that last {days} days.", {
            monthly: number(FREE_TIER.monthlyCredits),
            welcome: number(FREE_TIER.welcomeCredits),
            days: number(FREE_TIER.welcomeDays),
          })
        ) : (
          <>
            {t("The standard free AI is {builder} credits a day for camel-builder and {bot} shared by all your bots. After that, they use your credits.", {
              builder: number(FREE_TIER.builderCredits),
              bot: number(FREE_TIER.botCredits),
            })}{" "}
            {t("camel-builder gets {credits} credits a day on your first two days.", { credits: number(FREE_TIER.firstDaysCredits) })}
          </>
        )}
      </p>
      <Balance ledger={ledger} tier={tier} monthly={monthly} offerFree={offerFree} renewsAt={credits?.plan?.renewsAt ?? null} />
      <PlanAndPricing tier={tier} credits={credits} unlimited={unlimited} />
      <Today ledger={ledger} today={today} faces={faces} now={now} monthly={monthly} unlimited={unlimited} />
      <LastSevenDays ledger={ledger} faces={faces} now={now} />
      <HistoryList ledger={ledger} older={older} onOlder={onOlder} />
    </>
  );
  if (embedded) return <div className="grid content-start gap-4">{sections}</div>;
  return (
    <main className="mx-auto grid w-full max-w-[780px] content-start gap-4 px-6 py-10 max-md:px-4 max-md:py-6">
      <h1 className="text-2xl leading-tight font-semibold text-dc-strong">{t("Credits and usage")}</h1>
      {sections}
    </main>
  );
}

/** A section's card, D2's: the card colour, a hairline, rounded; named by its label. */
function Card({ labelId, children, className }: { labelId: string; children: ReactNode; className?: string }) {
  return (
    <section aria-labelledby={labelId} className={cn("flex flex-col rounded-xl border border-border bg-card", className)}>
      {children}
    </section>
  );
}

/** The colour of each part of the balance's bar: plan light gold, other credits that end between, the rest deep. */
const LOT_COLOR = { plan: "bg-gold-plan", expiring: "bg-gold-other", kept: "bg-gold-kept" } as const;

function Balance({ ledger, tier, monthly, offerFree, renewsAt = null }: { ledger: CreditLedger; tier: PlanTier; monthly: boolean; offerFree: boolean; renewsAt?: string | null }) {
  const { t, locale } = useI18n();
  const id = useId();
  const buy = useRef<HTMLButtonElement>(null);
  const parts = ledger.balance !== null && ledger.balance > 0 && ledger.lots ? lotParts(ledger.lots) : [];
  const total = parts.reduce((sum, part) => sum + part.credits, 0);
  const planLotName = tier === "pro" ? "camelBot Pro" : "camelBot Plus";
  const legend = (part: (typeof parts)[number]) => {
    const amount = whole(part.credits, locale);
    if (part.kind === "plan") {
      // A plan that renews gets its next month's credits then; one that ends, none.
      const line = monthly
        ? (renewsAt ? t("Monthly plan credits. Renews {date}.", { date: shortDate(renewsAt, locale) })
          : part.endsAt ? t("Monthly plan credits. Ends {date}.", { date: shortDate(part.endsAt, locale) }) : t("Monthly plan credits."))
        : (part.endsAt ? t("Used after free AI. Ends {date}.", { date: shortDate(part.endsAt, locale) }) : t("Used after free AI."));
      return { name: planLotName, amount, line };
    }
    if (part.kind === "expiring") return { name: t("Free credits"), amount, line: t("{count} end {date}.", { count: whole(part.endingCredits, locale), date: shortDate(part.endsAt!, locale) }) };
    return { name: t("Bought"), amount, line: t("Used last. Never expire.") };
  };
  return (
    <>
      <Card labelId={id} className="px-5 py-[18px] max-md:px-4">
        <div className="flex items-center justify-between gap-3">
          <Label id={id}>{t("Your credits")}</Label>
          <span className="text-xs text-muted-foreground">{t("Shared by all your bots")}</span>
        </div>
        <div className="mt-2.5 flex flex-wrap items-center gap-3">
          {/* The number never shrinks: on a phone the buttons go under it instead. */}
          <span className="flex flex-none items-center gap-3">
            <Coins aria-hidden className="size-[30px] flex-none text-gold" />
            <span className="text-[34px] leading-10 font-bold text-dc-strong tabular-nums">{ledger.balance === null ? "—" : whole(ledger.balance, locale)}</span>
          </span>
          <span aria-hidden className="flex-1" />
          <span className="flex flex-wrap gap-2">
            <Button ref={buy} variant={tier === "pro" ? "blurple" : "grey"} size="sm" className="px-4" onClick={() => openPaywall("menu", buy.current)}>{t("Buy credits")}</Button>
            {offerFree ? <Button asChild variant="grey" size="sm" className="px-4"><Link to="/free-credits">{t("Get free credits")}</Link></Button> : null}
          </span>
        </div>
        {ledger.balance === null ? <p className="mt-2 text-[13px] text-muted-foreground">{t("Your balance couldn't be read just now.")}</p> : null}
        {ledger.balance !== null && ledger.balance < 0 ? <p className="mt-2 text-[13px] text-muted-foreground">{t("You owe these from a refund. Your next purchase pays them first.")}</p> : null}
        {parts.length ? (
          <>
            <div aria-hidden className="mt-3.5 flex h-2.5 gap-[3px]">
              {parts.map(part => <span key={part.kind} className={cn("min-w-1.5 rounded-full", LOT_COLOR[part.kind])} style={{ flex: `${part.credits / total} 1 0%` }} />)}
            </div>
            <ul aria-label={t("Your credits by where they came from")} className="mt-2.5 flex flex-wrap gap-x-[3px] gap-y-2 text-[13px] leading-[18px]">
              {parts.map(part => {
                const words = legend(part);
                return (
                  <li key={part.kind} className="flex min-w-[170px] flex-col" style={{ flex: `${part.credits / total} 1 0%` }}>
                    <span className="font-medium text-dc-strong">{words.name} <span className="ml-1 font-bold tabular-nums">{words.amount}</span></span>
                    <span className="text-muted-foreground">{words.line}</span>
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}
      </Card>
      <LowCreditsSwitch />
    </>
  );
}

/**
 * Compact current-plan summary with progressive disclosure for limits; keeps AI usage front and center above the fold.
 * `unlimited` (a founder's account): no limits to list and nothing to upgrade to.
 */
function PlanAndPricing({ tier, credits, unlimited = false }: { tier: PlanTier; credits: MeCredits; unlimited?: boolean }) {
  const { t, locale, number } = useI18n();
  const id = useId();
  const limitsId = useId();
  const upgradeRef = useRef<HTMLButtonElement>(null);
  const [showLimits, setShowLimits] = useState(false);
  const [portalBusy, setPortalBusy] = useState(false);
  const billing = useBillingConfig(!!credits);
  const limits = TIER_LIMITS[tier];
  const plan = credits?.plan ?? null;
  const canManageStripe = plan?.provider === "stripe" || (billing.hasPortal && billing.subscriptionProvider === "stripe");
  const planStatus = unlimited ? null : plan?.renewsAt
    ? t("Renews {date}", { date: shortDate(plan.renewsAt, locale) })
    : plan?.endsAt
      ? t("Ends {date}", { date: shortDate(plan.endsAt, locale) })
      : tier === "free"
        ? t("Free forever")
        : null;

  const handlePortal = async () => {
    setPortalBusy(true);
    try {
      await openBillingPortal({ returnPath: "/settings/credits" });
    } catch (error) {
      toast.error(billingErrorMessage(error));
    } finally {
      setPortalBusy(false);
    }
  };

  const upTo = (n: number) => t("Up to {n}", { n: number(n) });
  const botsText = limits.maxLiveBots === 1 ? t("1 live bot") : t("Up to {n} live bots", { n: number(limits.maxLiveBots) });
  const serversText = limits.maxServersPerBot === null ? t("Unlimited servers") : t("Up to {n} servers per bot", { n: number(limits.maxServersPerBot) });
  const capacity = limits.capacityLabel === "Scale" ? t("Scale bot capacity") : limits.capacityLabel === "High" ? t("High bot capacity") : t("Standard bot capacity");
  // The multiples from the limits themselves (src/shared/capacity.ts), as the plans' comparison says them.
  const capacityText = tier === "free" ? t("Standard") : t(tier === "pro" ? "Scale ({storage}× storage, {traffic}× traffic)" : "High ({storage}× storage, {traffic}× traffic)", capacityTimes(tier));
  const summaryLine = unlimited ? t("No limits on bots, servers or AI.") : `${botsText} · ${serversText} · ${capacity}`;

  const specs = [
    { label: t("Live bots"), value: limits.maxLiveBots === 1 ? number(1) : upTo(limits.maxLiveBots) },
    { label: t("Custom Discord bot"), value: limits.maxByobApps === 0 ? t("Shared camelBot") : limits.maxByobApps === 1 ? t("1 bot") : t("Up to {n} bots", { n: number(limits.maxByobApps) }) },
    { label: t("Servers per bot"), value: limits.maxServersPerBot === null ? t("Unlimited") : upTo(limits.maxServersPerBot) },
    { label: t("Remove branding"), value: limits.madeWithFreeBots === null ? t("All bots") : limits.madeWithFreeBots === 0 ? t("{credits} credits every 30 days", { credits: number(100) }) : t("Up to {n} bots", { n: number(limits.madeWithFreeBots) }) },
    { label: t("Collaborators"), value: limits.maxCollaboratorsPerBot === 0 ? "—" : t("{n} per bot", { n: number(limits.maxCollaboratorsPerBot) }) },
    { label: t("Bot data & traffic"), value: capacityText },
  ];

  // Consistent icons across the entire app: Zap for Plus, Sparkles for Pro, Gauge for Free.
  const TierIcon = unlimited || tier === "pro" ? Sparkles : tier === "plus" ? Zap : Gauge;

  return (
    <Card labelId={id} className="gap-3 px-5 py-4 max-md:px-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 flex-1 gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Label id={id}>{t("Your plan")}</Label>
            <span
              className={cn(
                "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold",
                unlimited || tier === "pro"
                  ? "bg-gold-soft text-gold"
                  : tier === "plus"
                    ? "bg-brand/15 text-dc-blurple-text"
                    : "bg-secondary text-dc-text",
              )}
            >
              <TierIcon aria-hidden className="size-3.5" />
              {unlimited ? t("Unlimited") : tier === "free" ? t("Free") : limits.name}
            </span>
            {planStatus ? <span className="text-xs text-muted-foreground">{planStatus}</span> : null}
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] leading-snug text-dc-subtle">
            <span>{summaryLine}</span>
            {unlimited ? null : <button
              type="button"
              aria-expanded={showLimits}
              aria-controls={limitsId}
              onClick={() => setShowLimits((was) => !was)}
              className="inline-flex items-center gap-0.5 rounded-sm text-xs font-medium text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              {showLimits ? t("Hide limits") : t("See all limits")}
              <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", showLimits && "rotate-180")} />
            </button>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
          {canManageStripe ? (
            <Button
              type="button"
              variant="grey"
              size="sm"
              disabled={portalBusy}
              onClick={() => void handlePortal()}
              className="max-sm:flex-1"
            >
              {portalBusy ? t("Opening…") : t("Manage subscription")}
            </Button>
          ) : null}
          {unlimited ? null : tier === "free" ? (
            <Button
              ref={upgradeRef}
              type="button"
              variant="blurple"
              size="sm"
              className="px-4 font-semibold max-sm:flex-1"
              onClick={() => openPaywall("menu", upgradeRef.current)}
            >
              {t("Upgrade plan")}
            </Button>
          ) : tier === "plus" ? (
            <Button
              ref={upgradeRef}
              type="button"
              variant="grey"
              size="sm"
              className="max-sm:flex-1"
              disabled={portalBusy}
              onClick={() => plan?.provider === "stripe" ? void handlePortal() : openPaywall("menu", upgradeRef.current)}
            >
              {t("Upgrade to Pro")}
            </Button>
          ) : null}
        </div>
      </div>

      {showLimits ? (
        <dl id={limitsId} className="grid grid-cols-2 gap-x-4 gap-y-2.5 rounded-lg border border-border bg-dc-embed p-3 sm:grid-cols-3">
          {specs.map((spec) => (
            <div key={spec.label} className="grid gap-0.5">
              <dt className="text-[11px] text-muted-foreground">{spec.label}</dt>
              <dd className="text-[13px] font-semibold text-dc-strong">{spec.value}</dd>
            </div>
          ))}
        </dl>
      ) : null}
    </Card>
  );
}

/** "DM me when my credits run low": the same setting as Notifications' Credits running low. */
function LowCreditsSwitch() {
  const { t } = useI18n();
  const me = useMe().data;
  const update = useUpdateMe();
  return (
    <SwitchRow
      title={t("DM me when my credits run low")}
      hint={t("A DM from camelBot when your credits are about to run out.")}
      checked={me?.notifyCreditsLow ?? false}
      disabled={!me || update.isPending}
      onChange={checked => update.mutate({ notifyCreditsLow: checked }, { onError: () => toast.error(translate("Couldn't change that. Try again.")) })}
      className="-mt-1 border-b-0 px-1 py-2 max-md:py-2"
    />
  );
}

/** How a pool looks in the lists: camel-builder's mark, its bot's picture, or (a bot since deleted) a plain bot. */
const FACE = { 26: "size-[26px] text-[26px]", 22: "size-[22px] text-[22px]" } as const;
function Face({ pool, size, faces }: { pool: string; size: keyof typeof FACE; faces: { bots: readonly Bot[] } }) {
  if (pool === "builder") return <span aria-hidden className={cn("grid flex-none place-items-center rounded-full bg-secondary text-white", FACE[size])}><CamelMark className="size-[62%]" /></span>;
  const bot = faces.bots.find(entry => `bot:${entry.id}` === pool);
  if (bot) return <BotPicture {...faceOf(bot)} className={cn("flex-none", FACE[size])} />;
  return <span aria-hidden className={cn("grid flex-none place-items-center rounded-full bg-secondary text-muted-foreground", FACE[size])}><BotIcon className="size-[58%]" /></span>;
}

function Today({ ledger, today, faces, now, monthly, unlimited }: { ledger: CreditLedger; today: CreditsToday | null; faces: { bots: readonly Bot[]; ledger: CreditLedger }; now: number; monthly: boolean; unlimited: boolean }) {
  const { t, locale } = useI18n();
  const resetLine = useResetLine();
  const id = useId();
  const day = ledger.today;
  const plan = day?.plan ?? today?.plan ?? null;
  // Who used the most comes first. A deleted bot only when it used something today.
  const rows = (day?.pools ?? [])
    .map(row => ({ row, name: poolName(ledger, row.pool), usage: day ? usageOf(row, { balance: ledger.balance, forecast: today?.forecast ?? null, resetsAt: day.resetsAt, period: day.period, plan: plan ?? undefined }, now, locale) : null, used: Math.max(0, row.usedCredits) + Math.max(0, row.paidCredits) }))
    .filter(entry => entry.row.pool === "builder")
    .sort((a, b) => b.used - a.used || a.name.localeCompare(b.name));
  const [opened, setOpened] = useState<string | null | undefined>(undefined);
  const open = opened === undefined ? "bot:*" : opened;
  const n = (value: number) => whole(value, locale);
  // Monthly: the one shared pool, said once here; each row then says what it used. A founder's has no amount to say.
  const shared = monthly && !plan && !unlimited ? today?.botsPool ?? day?.pools.find(row => row.pool === "builder") ?? null : null;
  const builder = rows[0]?.usage ?? null;
  const reset = !day ? null : plan ? (builder ? resetLine(builder) : null) : t("Resets in {time}", { time: resetsIn(day.resetsAt, now, locale) });
  return (
    <Card labelId={id} className="px-3.5 pt-3.5 pb-1.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1.5 pb-1.5">
        <Label id={id}>
          {plan ? t("AI this month") : monthly ? t("Free AI this month") : t("AI today")}
          {shared ? <span className="font-semibold text-dc-strong normal-case tabular-nums"> · {t("{left} of {total} left", { left: n(shared.leftCredits), total: n(shared.freeCredits) })}</span> : null}
        </Label>
        {reset ? (
          <span className="flex items-center gap-1.5 text-[13px] text-dc-subtle">
            <Clock aria-hidden className="size-3.5 text-muted-foreground" />
            {reset}
          </span>
        ) : null}
      </div>
      {!day ? <p className="px-1.5 pb-3 text-[13px] text-muted-foreground">{t(monthly ? "This month's free AI couldn't be read just now." : "Today's free AI couldn't be read just now.")}</p> : (
        <ul className="grid grid-cols-[16px_34px_140px_minmax(0,1fr)_max-content] gap-x-3 max-md:grid-cols-[16px_34px_minmax(0,1fr)_max-content]">
          {rows.map(entry => (
            <PoolRow key={entry.row.pool} ledger={ledger} entry={entry} faces={faces} unlimited={unlimited} open={open === entry.row.pool} onToggle={() => setOpened(open === entry.row.pool ? null : entry.row.pool)} />
          ))}
          {today?.botsPool ? <BotsPoolRow today={today} bots={faces.bots} ledger={ledger} now={now} open={open === "bot:*"} onToggle={() => setOpened(open === "bot:*" ? null : "bot:*")} /> : null}
        </ul>
      )}
    </Card>
  );
}

function BotsPoolRow({ today, bots, ledger, now, open, onToggle }: { today: CreditsToday; bots: readonly Bot[]; ledger: CreditLedger; now: number; open: boolean; onToggle(): void }) {
  const { t, locale } = useI18n();
  const botsCopy = useBotsCopy();
  const id = useId();
  const usage = botsUsage(today, now, locale);
  if (!usage) return null;
  const n = (value: number) => whole(value, locale);
  // The API lists all owned bots, even when a different screen has not loaded their pictures yet.
  const names = today.bots.map(row => ({ id: row.bot, name: bots.find(bot => bot.id === row.bot)?.name ?? ledger.pools.find(pool => pool.id === `bot:${row.bot}`)?.name ?? row.bot }));
  const used = mostUsedBots(today, names);
  const willStop = showTimeWarning(usage);
  const copy = usage.state === "free" && usage.balance > 0 && willStop ? botsCopy(usage, today, undefined, now) : null;
  return <li className={cn("col-span-full mb-2 grid grid-cols-subgrid rounded-lg border", open ? "border-input bg-popover pb-2.5" : "border-transparent")}>
    <button type="button" aria-expanded={open} aria-controls={id} onClick={onToggle} className="col-span-full grid min-h-[52px] grid-cols-subgrid items-center rounded-lg px-1.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-md:py-1.5">
      {open ? <ChevronDown className="size-4 text-muted-foreground max-md:row-span-2" /> : <ChevronRight className="size-4 text-muted-foreground max-md:row-span-2" />}
      <span className="max-md:row-span-2"><UsageRing usage={usage} avatar={26} gap={1.5} thickness={2.5} reserve><span className="grid size-[26px] place-items-center rounded-full bg-secondary"><Zap className={cn("size-3.5", usage.state === "credits" ? "text-gold" : usage.state === "out" ? "text-dc-red-soft" : "text-dc-blurple-text")} /></span></UsageRing></span>
      <span className="min-w-0 truncate text-sm font-medium text-dc-strong">{t("Your bots")}</span>
      <span data-slot="usage-middle" className="text-[13px] text-dc-subtle max-md:col-start-3 max-md:row-start-2">{usage.period === "month"
        ? <MonthMiddle usage={usage} free={today.bots.reduce((sum, bot) => sum + bot.freeCredits, 0)} paid={today.bots.reduce((sum, bot) => sum + bot.paidCredits, 0)} />
        : <>{t("{left} of {total} left", { left: n(usage.row.leftCredits), total: n(usage.row.freeCredits) })}. {usage.state === "free" ? <BotsPoolSubtitle period={usage.period} count={names.length} /> : <span className={usage.state === "credits" ? "text-gold" : "text-dc-red-soft"}>{usage.state === "credits" ? t("On your credits") : t("Out of credits")}</span>}</>}</span>
      <span className="text-right text-[13px] whitespace-nowrap text-dc-subtle tabular-nums max-md:col-start-4 max-md:row-span-2 max-md:row-start-1">{t("{n} used", { n: n(used.reduce((sum, entry) => sum + entry.used, 0)) })}</span>
    </button>
    {open ? <div id={id} className="col-span-full grid grid-cols-subgrid gap-y-2 px-1.5">
      {used.filter(entry => entry.used > 0).map(({ bot, row, used }) => <div key={bot.id} className="col-span-full grid min-h-[30px] grid-cols-subgrid items-center text-[13px]">
        <span className="col-start-2 justify-self-center max-md:row-span-2"><Face pool={`bot:${bot.id}`} faces={{ bots }} size={22} /></span>
        <span className="min-w-0 truncate text-dc-text">{bot.name}</span>
        <span data-slot="usage-middle" className="text-dc-subtle max-md:col-start-3 max-md:row-start-2">{usage.plan ? null : row.paidCredits > 0 ? t("{free} free, then {paid} from your credits.", { free: n(row.freeCredits), paid: n(row.paidCredits) }) : t("All free")}</span>
        <b className="text-right font-semibold whitespace-nowrap text-dc-strong tabular-nums max-md:col-start-4 max-md:row-span-2 max-md:row-start-1">{t("{n} used", { n: n(used) })}</b>
      </div>)}
      {used.filter(entry => entry.used === 0).length ? <p className="col-start-2 -col-end-1 text-xs text-muted-foreground">{t(usage.period === "month" ? "{names} used none this month." : "{names} used none today.", { names: new Intl.ListFormat(locale, { style: "long", type: "conjunction" }).format(used.filter(entry => entry.used === 0).map(entry => entry.bot.name)) })}</p> : null}
      {willStop || (usage.plan ? usage.state === "out" || usage.lasts === false : usage.state !== "free") ? <div className="col-start-2 -col-end-1 flex flex-wrap items-center gap-2">
        <div className="min-w-40 flex-1 text-xs leading-[17px]">
          {willStop ? <p className="text-gold">{t("AI replies stop in about {time}.", { time: usage.runsOutIn! })}</p> : null}
          {copy?.lines.map(line => <p key={line} className="text-muted-foreground">{line}</p>)}
        </div>
        <button type="button" onClick={() => openPaywall("menu")} className="h-6 rounded bg-brand px-2.5 text-xs font-semibold text-white">{t("Buy credits")}</button>
      </div> : null}
    </div> : <div id={id} hidden />}
  </li>;
}

type TodayRow = NonNullable<CreditLedger["today"]>["pools"][number];

/**
 * A monthly row's middle: the pool's left is in the card's header, so a row says how its own use was paid. With a plan
 * in place of free AI, it all came from the credits.
 */
function MonthMiddle({ usage, free, paid }: { usage: Usage; free: number; paid: number }) {
  const { t, locale } = useI18n();
  const n = (value: number) => whole(value, locale);
  if (usage.state === "out") return <span className="text-dc-red-soft">{t("Out of credits.")}</span>;
  // With a plan everything came from the credits: nothing to add to the row's "N used".
  if (usage.plan) return null;
  if (paid > 0) return <span className={usage.state === "credits" ? "text-gold" : undefined}>{t("{free} free, then {paid} from your credits.", { free: n(free), paid: n(paid) })}</span>;
  return t("All free");
}

/** `unlimited` (a founder's account): its free amount is no limit, so the row says so instead of a number. */
function PoolRow({ ledger, entry, faces, unlimited, open, onToggle }: { ledger: CreditLedger; entry: { row: TodayRow; name: string; usage: Usage | null; used: number }; faces: { bots: readonly Bot[]; ledger: CreditLedger }; unlimited: boolean; open: boolean; onToggle(): void }) {
  const { t, locale } = useI18n();
  const id = useId();
  const { row, name, usage, used } = entry;
  const n = (value: number) => whole(value, locale);
  const freeTotal = n(row.freeCredits);
  const middle = unlimited ? t("Unlimited")
    : usage?.period === "month" ? <MonthMiddle usage={usage} free={row.usedCredits} paid={row.paidCredits} />
    : usage?.state === "credits" ? <>{t("0 of {free} left.", { free: freeTotal })} <span className="text-gold">{t("{paid} from your credits.", { paid: n(row.paidCredits) })}</span></>
    : usage?.state === "out" ? <>{t("0 of {free} left.", { free: freeTotal })} <span className="text-dc-red-soft">{t("Out of credits.")}</span></>
    : t("{left} of {free} left", { left: n(row.leftCredits), free: freeTotal });
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <li className={cn("col-span-full grid grid-cols-subgrid rounded-lg border", open ? "my-0.5 border-input bg-popover pb-3.5" : "border-transparent")}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
        className="col-span-full grid min-h-[52px] grid-cols-subgrid items-center rounded-lg px-1.5 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-md:py-1.5"
      >
        <Chevron aria-hidden className="size-4 text-muted-foreground max-md:row-span-2" />
        <span className="max-md:row-span-2"><UsageRing usage={usage} avatar={26} gap={1.5} thickness={2.5} reserve>
          <Face pool={row.pool} size={26} faces={faces} />
        </UsageRing></span>
        <span className="min-w-0 truncate text-sm font-medium text-dc-strong">{name}</span>
        <span data-slot="usage-middle" className="min-w-0 text-[13px] text-dc-subtle tabular-nums max-md:col-start-3 max-md:row-start-2">{middle}</span>
        <span className="text-right text-[13px] whitespace-nowrap text-dc-subtle tabular-nums max-md:col-start-4 max-md:row-span-2 max-md:row-start-1">{t("{n} used", { n: n(used) })}</span>
      </button>
      {open ? <PoolDetail id={id} ledger={ledger} row={row} usage={usage} used={used} unlimited={unlimited} /> : <div id={id} hidden />}
    </li>
  );
}

/** An open row: what its pool used today by kind, how much was free and how much came from the credits, and the pace. */
export function PoolDetail({ id, ledger, row, usage, used, unlimited = false }: { id: string; ledger: CreditLedger; row: TodayRow; usage: Usage | null; used: number; unlimited?: boolean }) {
  const { t, locale } = useI18n();
  const n = (value: number) => whole(value, locale);
  const kinds = todaysKinds(ledger, row.pool);
  const most = Math.max(1, ...kinds.map(kind => kind.credits));
  const monthly = ledger.today?.period === "month";
  const sum = row.paidCredits > 0 && !unlimited
    ? t(monthly
      ? "{total} in all this month. The first {free} were free. Then {paid} came from your credits."
      : "{total} in all. The first {free} were free. Then {paid} came from your credits.",
      { total: n(used), free: n(row.usedCredits), paid: n(row.paidCredits) })
    : t(monthly ? "{total} in all this month." : "{total} in all.", { total: n(used) });
  const lasts = useLastsLine();
  const pace = usage?.state !== "credits" || usage.lasts === null ? null
    : usage.lasts || !usage.runsOutIn ? lasts(usage)
    : t("At this pace, your credits run out in about {time}.", { time: usage.runsOutIn });
  return (
    <div id={id} className="col-span-full flex flex-col gap-[9px] pr-5 pl-[66px] max-md:pr-3 max-md:pl-9">
      {kinds.length ? (
        <>
          <span className="text-xs text-muted-foreground">{t("Used today")}</span>
          <ul className="flex flex-col gap-[9px]">
            {kinds.map(kind => (
              <li key={kind.resource} className="flex items-center gap-2.5 text-[13px]">
                <span className="w-[100px] flex-none truncate text-dc-text">{resourceName(kind.resource)}</span>
                <span aria-hidden className="h-1.5 flex-1 overflow-hidden rounded-full bg-input">
                  <span className="block h-full rounded-full bg-muted-foreground" style={{ width: `${(kind.credits / most) * 100}%` }} />
                </span>
                <span className="w-10 flex-none text-right font-semibold text-dc-strong tabular-nums">{decimal(kind.credits, locale)}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p className="pt-0.5 text-xs leading-[17px] text-dc-subtle">{pace ? `${sum} ${pace}` : sum}</p>
      {row.decide && row.decide.usedCredits > 0 && !unlimited ? (
        <p className="text-xs leading-[17px] text-muted-foreground">{t("Decisions (ctx.decide) get their own {total} credits of free AI a day. {left} left.", { total: decimal(Math.round(row.decide.freeCredits), locale), left: decimal(Math.round(row.decide.leftCredits), locale) })}</p>
      ) : null}
    </div>
  );
}

function LastSevenDays({ ledger, faces, now }: { ledger: CreditLedger; faces: { bots: readonly Bot[]; ledger: CreditLedger }; now: number }) {
  const { t, locale } = useI18n();
  const id = useId();
  const rows = lastSevenDays(ledger, now);
  if (!rows.length) return null;
  const most = Math.max(1, ...rows.map(row => row.total));
  const n = (value: number) => whole(value, locale);
  return (
    <Card labelId={id} className="px-5 py-[18px] max-md:px-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <Label id={id}>{t("Last 7 days")}</Label>
        <ul aria-label={t("Legend")} className="flex gap-3.5 text-xs text-dc-subtle">
          {rows.some(row => row.free > 0) ? <li className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-[3px] bg-brand" />{t("Free")}</li> : null}
          <li className="flex items-center gap-1.5"><span aria-hidden className="size-2.5 rounded-[3px] bg-gold" />{t("From your credits")}</li>
        </ul>
      </div>
      <ul className="flex flex-col gap-2">
        {rows.map(row => (
          <li key={row.pool} className="grid min-h-[30px] grid-cols-[22px_120px_minmax(0,1fr)_150px] items-center gap-x-3 text-sm max-md:grid-cols-[22px_minmax(0,1fr)_auto] max-md:gap-y-1">
            <Face pool={row.pool} size={22} faces={faces} />
            <span className="truncate text-dc-text">{poolName(ledger, row.pool)}</span>
            <span aria-hidden className="flex h-2 gap-0.5 max-md:col-span-3 max-md:row-start-2">
              {row.free > 0 ? <span className="min-w-1 rounded-full bg-brand" style={{ width: `${(row.free / most) * 100}%` }} /> : null}
              {row.paid > 0 ? <span className="min-w-1 rounded-full bg-gold" style={{ width: `${(row.paid / most) * 100}%` }} /> : null}
            </span>
            <span className="flex flex-col text-right tabular-nums">
              <span className="font-semibold text-dc-strong">{n(row.total)}</span>
              {row.paid > 0 ? <span className="text-xs text-gold">{t("{paid} from your credits", { paid: n(row.paid) })}</span> : null}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function HistoryList({ ledger, older, onOlder }: { ledger: CreditLedger; older: number[]; onOlder(next: number): void }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <Card labelId={id} className="px-5 pt-4 pb-2 max-md:px-4">
      <Label id={id} className="mb-1.5">{t("History")}</Label>
      {ledger.history.rows.length ? <HistoryRows rows={ledger.history.rows} /> : <p className="pb-2.5 text-[13px] text-muted-foreground">{t("Nothing yet. Purchases, your plan's months, rewards and what you spend credits on show here.")}</p>}
      {older.map(before => <OlderPage key={before} before={before} />)}
      {ledger.history.next && !older.length ? <Button variant="grey" size="sm" className="my-2 justify-self-start self-start" onClick={() => onOlder(ledger.history.next!)}>{t("Show older")}</Button> : null}
    </Card>
  );
}

function OlderPage({ before }: { before: number }) {
  const { t } = useI18n();
  const page = useCredits("day", before);
  if (!page.data) return <p className="py-2 text-[13px] text-muted-foreground" aria-busy="true">{t("Loading…")}</p>;
  return <HistoryRows rows={page.data.history.rows} />;
}

/** Each entry: its day, its kind in the person's language and then its own words (data, as they are), and the amount. */
function HistoryRows({ rows }: { rows: CreditLedger["history"]["rows"] }): ReactNode {
  const { locale } = useI18n();
  return (
    <ul className="flex flex-col">
      {rows.map(row => (
        <li key={row.id} className="flex min-h-11 items-center gap-4 border-t border-border py-2 text-sm first:border-t-0">
          <span className="w-[46px] flex-none text-[13px] whitespace-nowrap text-muted-foreground">{shortDate(row.at, locale)}</span>
          <span className="min-w-0 flex-1 break-words text-dc-text">{historyName(row.kind, row.label)}{row.label ? <span className="text-muted-foreground"> · {row.label}</span> : null}</span>
          <span className={cn("flex-none font-semibold whitespace-nowrap tabular-nums", row.kind === "writeoff" ? "text-muted-foreground" : row.credits > 0 ? "text-success" : "text-dc-text")}>
            {row.kind === "writeoff" ? decimal(row.credits, locale) : signedCredits(row.credits, locale)}
          </span>
        </li>
      ))}
    </ul>
  );
}
