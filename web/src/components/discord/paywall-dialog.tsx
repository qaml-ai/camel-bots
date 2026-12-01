import { T, useI18n } from "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronDown, CircleCheck, Crown, ExternalLink, Gift, LoaderCircle, Sparkles, Zap } from "lucide-react";
import { useEffect, useId, useState } from "react";
import type { Me, Referrals } from "@/api";
import { keys, refreshCreditsToday, useMe, useReferrals } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { creditsLine, planLine } from "@/lib/credits";
import { billingErrorMessage, openBillingPortal, startStripeCheckout, useBillingConfig } from "@/lib/billing";
import { useCreatorCopy } from "@/lib/creators-copy";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import {
  closePaywall,
  isHardPaywallTrigger,
  type PackOffer,
  paywallOffers,
  paywallReturnFocus,
  paywallWords,
  PLAN_COMPARISON_ROWS,
  type PlanOffer,
  startCheckout,
  tellPaywall,
  usePaywall,
} from "@/lib/paywall";
import { cn } from "@/lib/utils";
import type { CreditProduct, PaywallTrigger } from "@shared/paywall";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { REWARDS } from "@shared/rewards";
import { type PaidTier, type PlanTier, tierRank } from "@shared/tiers";
import { ModalClose, modalBody, modalContent } from "./get-help-dialog";
import { InviteShare } from "./invite-share";

/** How often the page asks for the balance while a purchase is under way in another tab, and for how long. */
const ASK_MS = 5_000;
const ASK_FOR_MS = 15 * 60_000;

/**
 * Discord-native upgrade & credits dialog, mounted once for the whole app (lib/paywall.ts says when it opens).
 * Keeps the screen crisp with progressive disclosure: a focused Plans vs Top-up credits switch, 3 trigger-relevant
 * highlights per plan card, and an expandable "Compare everything included" breakdown. Hard paywalls keep buyers
 * focused on upgrading and tuck free-credit options into a subtle footer link.
 */
export function PaywallDialog() {
  const { trigger, tierLimit } = usePaywall();
  const me = useMe().data;
  return (
    <Dialog open={trigger !== null} onOpenChange={(open) => !open && closePaywall()}>
      {me && trigger ? (
        <DialogContent
          showCloseButton={false}
          // On the dialog itself, not its first button: it can open as someone presses Enter to send, and Enter again must do nothing.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            (event.currentTarget as HTMLElement | null)?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            paywallReturnFocus()?.focus();
          }}
          className={cn(modalContent(true), "max-h-[88dvh] overflow-y-auto outline-none sm:max-w-[600px]")}
        >
          <div className="relative">
            <PaywallBody me={me} trigger={trigger} tierLimit={tierLimit} />
            {tierLimit?.editor ? null : <ModalClose />}
          </div>
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

export function PaywallBody({
  me,
  trigger,
  tierLimit,
}: {
  me: Me;
  trigger: PaywallTrigger;
  tierLimit?: ReturnType<typeof usePaywall>["tierLimit"];
}) {
  const { t, number, locale } = useI18n();
  const editor = tierLimit?.editor === true;
  const client = useQueryClient();
  const credits = me.credits;
  const currentTier: PlanTier = credits?.plan?.tier ?? me.tier ?? "free";
  const referrals = useReferrals(!editor && me.referrals === true).data;
  const invites = referrals?.enabled ? referrals : null;
  const billing = useBillingConfig(!editor && !!credits);

  // Waiting on checkout: what they held when they started, and what arrives after payment.
  const [left, setLeft] = useState<{ balance: number | null; tier: PlanTier } | null>(null);
  const [arrived, setArrived] = useState<{ balance: number; upgraded: boolean } | null>(null);
  const [busyProduct, setBusyProduct] = useState<CreditProduct | null>(null);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);

  useEffect(() => {
    if (!left) return;
    const ask = () => {
      if (document.visibilityState === "visible") {
        void client.invalidateQueries({ queryKey: keys.me });
        void refreshCreditsToday(client);
      }
    };
    const timer = window.setInterval(ask, ASK_MS);
    const stop = window.setTimeout(() => window.clearInterval(timer), ASK_FOR_MS);
    window.addEventListener("focus", ask);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(stop);
      window.removeEventListener("focus", ask);
    };
  }, [left, client]);

  useEffect(() => {
    if (!left || !credits || credits.balance === null) return;
    const nextTier: PlanTier = credits.plan?.tier ?? "free";
    const upgraded = tierRank(nextTier) > tierRank(left.tier);
    if ((left.balance !== null && credits.balance > left.balance) || upgraded) {
      setArrived({ balance: credits.balance, upgraded });
      setLeft(null);
    }
  }, [left, credits]);

  if (arrived !== null && !editor) return <Arrived balance={arrived.balance} upgraded={arrived.upgraded} />;

  const handleCheckout = async (product: CreditProduct) => {
    if (!credits) return;
    setBusyProduct(product);
    setCheckoutError(null);
    const provider = product === "plan" || product === "pro" ? credits.plan?.provider : undefined;
    const useStripe = provider ? provider === "stripe" : billing.enabled && billing.products.includes(product);
    try {
      if (useStripe) {
        tellPaywall("buy", trigger, product);
        const returnPath = typeof window !== "undefined" ? window.location.pathname || "/" : "/";
        if (provider === "stripe") await openBillingPortal({ returnPath });
        else await startStripeCheckout({ product, trigger, returnPath });
      } else {
        await startCheckout(product, trigger, credits);
        if (credits.balance !== null) setLeft({ balance: credits.balance, tier: currentTier });
      }
    } catch (error) {
      setCheckoutError(billingErrorMessage(error));
    } finally {
      setBusyProduct(null);
    }
  };

  const hardPaywall = isHardPaywallTrigger(trigger);
  const giftFirst = trigger === "gift";
  const canInvite = !!invites?.eligible && !!invites.link;
  const offerFree = !!(invites || me.rewards);
  const canApplyCreator = me.creator === "offer" || me.creator === "declined";
  const freePeriod = credits?.freePeriod ?? "day";
  const heading = hardPaywall
    ? paywallWords(trigger as Exclude<PaywallTrigger, "gift" | "referrals">, tierLimit, undefined, freePeriod)
    : inviteWords(canInvite, number(REFERRAL_CREDITS), t);
  const held = credits && !editor ? [creditsLineWhenAny(credits, locale), planLine(credits, locale)].filter(Boolean).join(" · ") : "";

  const buying = credits && !editor ? (
    <Buying
      credits={credits}
      currentTier={currentTier}
      trigger={trigger}
      tierLimit={tierLimit}
      waiting={!!left}
      busyProduct={busyProduct}
      stripeEnabled={billing.enabled}
      checkoutError={checkoutError}
      onCheckout={handleCheckout}
    />
  ) : null;

  const inviting = !hardPaywall && invites ? (
    <Inviting
      invites={invites}
      trigger={trigger}
      withHeading={!giftFirst}
      earning={me.rewards === true}
      canApply={canApplyCreator}
    />
  ) : null;

  return (
    <div className={cn(modalBody, "gap-3.5 pb-5")}>
      <header className="grid gap-1 pr-7">
        <div className="flex flex-wrap items-center gap-2">
          <DialogTitle className="text-lg leading-tight font-semibold text-dc-strong">
            {heading.title}
          </DialogTitle>
          {!editor && currentTier !== "free" ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-brand/15 px-2 py-0.5 text-[11px] font-semibold text-dc-blurple-text">
              {currentTier === "pro" ? <Crown aria-hidden className="size-3" /> : <Zap aria-hidden className="size-3" />}
              {currentTier === "pro" ? "camelBot Pro" : "camelBot Plus"}
            </span>
          ) : null}
        </div>
        <DialogDescription className="text-[13px] leading-[19px] text-muted-foreground">
          {heading.line}
        </DialogDescription>
        {held ? <p className="text-xs text-dc-subtle">{held}</p> : null}
      </header>

      {editor ? (
        <Button type="button" variant="grey" size="sm" className="justify-self-end" onClick={closePaywall}>{t("Got it")}</Button>
      ) : giftFirst ? (
        <>
          {inviting}
          {buying && inviting ? <Divider>{t("Or buy credits")}</Divider> : null}
          {buying}
        </>
      ) : (
        <>
          {buying}
          {buying && inviting ? <Divider>{t("or")}</Divider> : null}
          {inviting}
        </>
      )}

      {!editor && hardPaywall && (offerFree || canApplyCreator) ? (
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2.5 text-xs text-muted-foreground">
          {offerFree ? (
            <span>
              {t("Want free credits?")}{" "}
              <Link to="/free-credits" onClick={closePaywall} className="text-dc-link hover:underline">
                {t("See ways to earn")}
              </Link>
            </span>
          ) : <span />}
          {canApplyCreator ? (
            <Link to="/creators" onClick={closePaywall} className="text-dc-link hover:underline">
              {t("Creator program")}
            </Link>
          ) : null}
        </footer>
      ) : null}
    </div>
  );
}

/** What they hold, once there's anything to say: a zero says nothing the headline didn't. */
function creditsLineWhenAny(credits: NonNullable<Me["credits"]>, locale: string) {
  return credits.balance ? `${creditsLine(credits, locale)}` : null;
}

function Divider({ children }: { children: string }) {
  return (
    <div className="flex items-center gap-3 text-xs text-muted-foreground">
      <span aria-hidden className="h-px flex-1 bg-input" />
      {children}
      <span aria-hidden className="h-px flex-1 bg-input" />
    </div>
  );
}

function Buying({
  credits,
  currentTier,
  trigger,
  tierLimit,
  waiting,
  busyProduct,
  stripeEnabled = false,
  checkoutError = null,
  onCheckout,
}: {
  credits: NonNullable<Me["credits"]>;
  currentTier: PlanTier;
  trigger: PaywallTrigger;
  tierLimit?: ReturnType<typeof usePaywall>["tierLimit"];
  waiting: boolean;
  busyProduct: CreditProduct | null;
  stripeEnabled?: boolean;
  checkoutError?: string | null;
  onCheckout: (product: CreditProduct) => void;
}) {
  const { t, locale } = useI18n();
  const { plans, packs, recommendedTier, defaultTab, showPacksTab } = paywallOffers(trigger, currentTier, tierLimit, locale);
  const [tab, setTab] = useState<"plans" | "packs">(defaultTab);

  useEffect(() => {
    setTab(defaultTab);
  }, [defaultTab, trigger]);

  const activeTab = showPacksTab ? tab : "plans";
  const subscription = activeTab === "plans" ? credits.plan : null;
  const stripeBilling = subscription ? subscription.provider === "stripe" : stripeEnabled;
  let billingLine;
  if (subscription?.provider === "stripe") {
    billingLine = t("Manage your subscription in Stripe.");
  } else if (activeTab === "plans") {
    billingLine = stripeBilling
      ? t("Checkout via Stripe (Card, Apple Pay, Google Pay) · Monthly credits refresh each cycle · Cancel anytime.")
      : t("Monthly credits refresh each cycle · Cancel anytime. Final price and tax shown before you pay.");
  } else {
    billingLine = stripeBilling
      ? t("Checkout via Stripe (Card, Apple Pay, Google Pay, or USDC) · Tax shown before you pay.")
      : t("Final price and any applicable tax are shown before you pay.");
  }

  return (
    <section aria-label={t("Buy credits")} className="grid gap-3">
      {waiting ? (
        <p role="status" className="flex items-center gap-2 rounded-lg border border-brand/30 bg-brand/10 px-3 py-2 text-[13px] text-dc-text">
          <LoaderCircle aria-hidden className="size-4 flex-none animate-spin text-dc-blurple-text" />
          <T source={"Finish in Discord's tab. Your credits show up here a few seconds after you pay."} />
        </p>
      ) : null}

      {showPacksTab ? (
        <div role="tablist" aria-label={t("Plans or top-up credits")} className="grid grid-cols-2 rounded-lg border border-border/80 bg-dc-embed p-1 text-[13px]">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "plans"}
            onClick={() => setTab("plans")}
            className={cn(
              "rounded-md py-1.5 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              activeTab === "plans"
                ? "bg-card text-dc-strong shadow-xs ring-1 ring-white/10"
                : "text-muted-foreground hover:text-dc-text",
            )}
          >
            {t("Plans")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "packs"}
            onClick={() => setTab("packs")}
            className={cn(
              "rounded-md py-1.5 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              activeTab === "packs"
                ? "bg-card text-dc-strong shadow-xs ring-1 ring-white/10"
                : "text-muted-foreground hover:text-dc-text",
            )}
          >
            {t("Top-up credits")}
          </button>
        </div>
      ) : null}

      {activeTab === "plans" ? (
        <div className="grid gap-2.5">
          <div className="grid gap-3 sm:grid-cols-2">
            {plans.map((plan) => (
              <PlanCard
                key={plan.product}
                plan={plan}
                currentTier={currentTier}
                highlighted={recommendedTier === plan.tier}
                limitReason={trigger.endsWith("_limit")}
                external={!stripeBilling}
                busy={busyProduct === plan.product}
                onSelect={() => onCheckout(plan.product)}
              />
            ))}
          </div>
          <CompareDisclosure freePeriod={credits.freePeriod ?? "day"} />
        </div>
      ) : (
        <div className="grid gap-2.5">
          <p className="text-xs text-muted-foreground">{t("One-time packs never expire and work for camel-builder and all your bots.")}</p>
          <div className="grid gap-2.5 sm:grid-cols-3">
            {packs.map((pack) => (
              <PackCard
                key={pack.product}
                pack={pack}
                highlighted={pack.product === "pack1000"}
                busy={busyProduct === pack.product}
                onSelect={() => onCheckout(pack.product)}
              />
            ))}
          </div>
        </div>
      )}

      {checkoutError ? (
        <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[13px] text-destructive">
          {checkoutError}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] leading-4 text-muted-foreground">
        <p>{billingLine}</p>
        {stripeBilling && !subscription && credits.store ? (
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span>{t("Prefer Discord billing?")}</span>
            <a
              href={credits.store}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-0.5 text-dc-link hover:underline"
            >
              {t("Pay via Discord")}
              <ExternalLink aria-hidden className="size-3" />
            </a>
          </span>
        ) : null}
      </div>
    </section>
  );
}

/** Expandable Free vs Plus vs Pro feature table kept tucked away until the user asks for details. */
export function CompareDisclosure({ freePeriod = "month" }: { freePeriod?: "day" | "month" }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="grid gap-2">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen((was) => !was)}
        className="inline-flex items-center justify-center gap-1 justify-self-center rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        {t("Compare everything included")}
        <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open ? (
        <div id={id} className="overflow-hidden rounded-lg border border-border bg-dc-embed text-xs">
          <div className="grid grid-cols-[minmax(0,1fr)_64px_64px_68px] gap-x-2 border-b border-border px-3 py-2 text-[11px] font-semibold text-muted-foreground sm:grid-cols-[minmax(0,1fr)_76px_76px_84px] sm:gap-x-3">
            <span>{t("Included")}</span>
            <span className="text-right text-muted-foreground">{t("Free")}</span>
            <span className="text-right text-dc-strong">Plus</span>
            <span className="text-right text-dc-strong">Pro</span>
          </div>
          <ul>
            {PLAN_COMPARISON_ROWS(freePeriod, locale).map((row) => (
              <li key={row.label} className="grid grid-cols-[minmax(0,1fr)_64px_64px_68px] items-center gap-x-2 border-t border-border/60 px-3 py-1.5 first:border-t-0 sm:grid-cols-[minmax(0,1fr)_76px_76px_84px] sm:gap-x-3">
                <span className="min-w-0 leading-snug text-dc-subtle">{row.label}</span>
                <span className="min-w-0 text-right text-muted-foreground tabular-nums hyphens-auto [overflow-wrap:anywhere]">
                  {row.free}
                </span>
                <span className="min-w-0 text-right text-dc-text tabular-nums hyphens-auto [overflow-wrap:anywhere]">{row.plus}</span>
                <span className="min-w-0 text-right font-medium text-dc-strong tabular-nums hyphens-auto [overflow-wrap:anywhere]">{row.pro}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export function PlanCard({
  plan,
  currentTier,
  highlighted,
  limitReason = false,
  external = true,
  busy,
  onSelect,
}: {
  plan: PlanOffer;
  currentTier: PlanTier;
  highlighted: boolean;
  limitReason?: boolean;
  external?: boolean;
  busy?: boolean;
  onSelect: () => void;
}) {
  const { t } = useI18n();
  const isCurrent = currentTier === plan.tier;
  const isDowngrade = currentTier === "pro" && plan.tier === "plus";
  const badgeText = isCurrent
    ? t("Current")
    : isDowngrade
      ? undefined
      : highlighted
        ? limitReason
          ? t("Recommended")
          : (plan.badge ?? t("Popular"))
        : plan.badge;
  const Icon = plan.tier === "pro" ? Sparkles : Zap;

  return (
    <article
      data-plan={plan.tier}
      className={cn(
        "flex flex-col gap-3 rounded-xl border p-4 transition-colors",
        highlighted
          ? "border-brand bg-brand/[0.08]"
          : isCurrent
            ? "border-dc-green/40 bg-card"
            : "border-input bg-card",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <h4 className="flex items-center gap-1.5 text-sm font-semibold whitespace-nowrap text-dc-strong">
          <Icon aria-hidden className={cn("size-4 shrink-0", plan.tier === "pro" ? "text-gold" : "text-dc-blurple-text")} />
          {plan.name}
        </h4>
        {badgeText ? (
          <span
            className={cn(
              "rounded-full px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap",
              isCurrent
                ? "bg-dc-green/15 text-dc-green-text"
                : highlighted
                  ? "bg-brand/20 text-dc-blurple-text"
                  : "bg-secondary text-dc-subtle",
            )}
          >
            {badgeText}
          </span>
        ) : null}
      </div>

      <p className="flex items-baseline gap-1 text-[22px] leading-none font-bold text-dc-strong tabular-nums">
        {plan.price}
        <span className="text-xs font-normal text-muted-foreground">{plan.per}</span>
      </p>

      <ul className="grid flex-1 content-start gap-1.5 text-[13px] leading-[18px] text-dc-text">
        {plan.points.map((point) => (
          <li key={point} className="flex items-start gap-2">
            <Check aria-hidden className="mt-0.5 size-3.5 flex-none text-dc-green-text" />
            <span>{point}</span>
          </li>
        ))}
      </ul>

      <Button
        type="button"
        variant={isCurrent || isDowngrade ? "grey" : highlighted ? "blurple" : "grey"}
        size="sm"
        disabled={isCurrent || isDowngrade || busy}
        onClick={onSelect}
        className="mt-0.5 w-full font-semibold"
      >
        {busy ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : null}
        {isCurrent ? t("Current plan") : isDowngrade ? t("Included in Pro") : plan.button}
        {external && !isCurrent && !isDowngrade && !busy ? <ExternalLink aria-hidden className="size-3.5" /> : null}
      </Button>
    </article>
  );
}

export function PackCard({
  pack,
  highlighted = false,
  busy,
  onSelect,
}: {
  pack: PackOffer;
  highlighted?: boolean;
  busy?: boolean;
  onSelect: () => void;
}) {
  const { t, number } = useI18n();
  return (
    <article
      data-pack={pack.product}
      className={cn(
        "flex items-center justify-between gap-3 rounded-xl border p-3.5 sm:flex-col sm:items-stretch",
        highlighted ? "border-brand/60 bg-brand/[0.06]" : "border-input bg-card",
      )}
    >
      <div className="grid min-w-0 gap-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <h4 className="text-[13.5px] font-semibold whitespace-nowrap text-dc-strong tabular-nums">{pack.name}</h4>
          {pack.bonus ? (
            <span className="rounded-full bg-gold-soft px-1.5 py-0.5 text-[10px] font-semibold whitespace-nowrap text-gold">
              {t("{n} bonus", { n: number(pack.bonus) })}
            </span>
          ) : null}
        </div>
        <p className="text-[11.5px] leading-4 text-muted-foreground">{t("About {messages} camel-builder messages, or AI for your bots", { messages: number(pack.messages) })}</p>
      </div>
      <Button
        type="button"
        variant={highlighted ? "blurple" : "grey"}
        size="sm"
        disabled={busy}
        onClick={onSelect}
        className="flex-none font-semibold sm:w-full"
      >
        {busy ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : null}
        {t("Buy {price}", { price: pack.price })}
      </Button>
    </article>
  );
}

function inviteWords(canInvite: boolean, credits: string, t: ReturnType<typeof useI18n>["t"]) {
  return canInvite ? {
    title: t("Get {credits} free credits", { credits }),
    line: t("Invite a friend who's new here. You each get {credits} when they start building.", { credits }),
  } : {
    title: t("Invite friends, get {credits} free credits", { credits }),
    line: t("Publish your first bot to get your link. Then you and each friend you invite get {credits}.", { credits }),
  };
}

/** The free way (shown in full only on explicit invite/referral triggers, never competing inside hard paywalls). */
function Inviting({
  invites,
  trigger,
  withHeading,
  earning,
  canApply,
}: {
  invites: Referrals;
  trigger: PaywallTrigger;
  withHeading: boolean;
  earning: boolean;
  canApply: boolean;
}) {
  const { t, number, date } = useI18n();
  const creatorWords = useCreatorCopy();
  const canInvite = invites.eligible && !!invites.link;
  if (!canInvite && !withHeading) return null;
  const words = inviteWords(canInvite, number(REFERRAL_CREDITS), t);
  return (
    <section aria-label={t("Get {credits} free credits", { credits: number(REFERRAL_CREDITS) })} className="grid gap-2.5 rounded-lg border border-brand/30 bg-brand/10 p-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        {withHeading ? (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span aria-hidden className="grid size-9 flex-none place-items-center rounded-full bg-brand text-white">
              <Gift className="size-5" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-dc-strong">
                {words.title}
              </h3>
              <p className="text-[13px] leading-[18px] text-dc-text">{words.line}</p>
            </div>
          </div>
        ) : null}
        {canInvite ? (
          <div className={withHeading ? "sm:w-[136px] sm:flex-none" : "w-full"}>
            <InviteShare link={invites.link!} trigger={trigger} />
          </div>
        ) : null}
      </div>
      {canInvite && invites.thisMonth >= invites.cap ? (
        <p className="text-[13px] text-dc-text">
          {t("You've earned credits for 10 friends this month. Friends who start building now still get their {credits} credits. Your count starts again on {date}.", {
            credits: number(REFERRAL_CREDITS),
            cap: number(invites.cap),
            date: date(`${invites.resetsOn}T00:00:00Z`, { month: "long", day: "numeric", timeZone: "UTC" }),
          })}
        </p>
      ) : null}
      {canApply ? (
        <p className="border-t border-brand/20 pt-2.5 text-[13px] leading-[18px] text-dc-text">
          {creatorWords.paywall.line}{" "}
          <Link to="/creators" onClick={closePaywall} className="whitespace-nowrap text-dc-link hover:underline">
            {creatorWords.paywall.all}
          </Link>
        </p>
      ) : earning ? (
        <p className="border-t border-brand/20 pt-2.5 text-[13px] leading-[18px] text-dc-text">
          {t("Your bots can earn credits too. You get {credits} for each new person who uses one.", { credits: number(REWARDS.person.credits) })}{" "}
          <Link to="/free-credits" onClick={closePaywall} className="whitespace-nowrap text-dc-link hover:underline">
            {t("All the ways to earn")}
          </Link>
        </p>
      ) : null}
      {canInvite ? (
        <p className="text-xs text-muted-foreground">
          {t("Friends this month: {count} (up to {cap})", { count: number(invites.thisMonth), cap: number(invites.cap) })}
          {" · "}
          <a className="text-dc-link hover:underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">
            {t("Terms")}
          </a>
        </p>
      ) : null}
    </section>
  );
}

/** The purchase landed: said at once, with the balance, and the way back to what they were doing. */
function Arrived({ balance, upgraded }: { balance: number; upgraded: boolean }) {
  const { t, number } = useI18n();
  const { retry } = usePaywall();
  return (
    <div className={cn(modalBody, "justify-items-center py-10 text-center")}>
      <CircleCheck aria-hidden className="size-12 text-dc-green-text" />
      <div className="grid gap-1">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">
          {upgraded ? t("Your plan is active") : t("Your credits are here")}
        </DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">
          {t("You have {credits} credits now. Thanks for your support.", { credits: number(balance) })}
        </DialogDescription>
      </div>
      <Button
        type="button"
        variant="blurple"
        onClick={() => {
          closePaywall();
          retry?.();
        }}
      >
        {retry ? t("Send my message") : t("Keep building")}
      </Button>
    </div>
  );
}

export type { PaidTier };
