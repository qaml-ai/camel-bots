import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, CircleCheck, ExternalLink, Gift, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import type { Me, Referrals } from "@/api";
import { keys, refreshCreditsToday, useMe, useReferrals } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { creditsLine, planLine } from "@/lib/credits";
import { useCreatorCopy } from "@/lib/creators-copy";
import { FREE_CREDITS_COPY } from "@/lib/free-credits-copy";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import { closePaywall, type Offer, PAYWALL_WORDS, paywallOffers, paywallReturnFocus, tellPaywall, usePaywall } from "@/lib/paywall";
import { cn } from "@/lib/utils";
import type { CreditProduct, PaywallTrigger } from "@shared/paywall";
import { REFERRAL_COPY, REFERRAL_CREDITS } from "@shared/referral-copy";
import { ModalClose, modalBody, modalContent } from "./get-help-dialog";
import { InviteShare } from "./invite-share";

import {T, useI18n} from "@/i18n";

const copy = REFERRAL_COPY.invite;

/** How often the page asks for the balance while a purchase is under way in Discord's tab, and for how long. */
const ASK_MS = 5_000;
const ASK_FOR_MS = 15 * 60_000;

/**
 * The paywall: what to buy and how to get credits free, on one screen, mounted once for the whole app (lib/paywall.ts
 * says when it opens). Buying happens in Discord's store, in a new tab (docs/paid-credits.md, "Where people buy"). The
 * dialog stays open behind it, and says so as soon as the credits arrive. No timers, no fake scarcity, no second offer on
 * the way out: many of these people are young, and all of it is true whenever they read it.
 */
export function PaywallDialog() {
  const { trigger } = usePaywall();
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
          className={cn(modalContent(true), "outline-none sm:max-w-[580px]")}
        >
          <PaywallBody me={me} trigger={trigger} />
          <ModalClose />
        </DialogContent>
      ) : null}
    </Dialog>
  );
}

function PaywallBody({ me, trigger }: { me: Me; trigger: PaywallTrigger }) {
  const { locale } = useI18n();
  const client = useQueryClient();
  const credits = me.credits;
  const referrals = useReferrals(me.referrals === true).data;
  const invites = referrals?.enabled ? referrals : null;

  // Waiting on Discord's tab: what they held when they left for it, and what they hold once more arrives.
  const [left, setLeft] = useState<{ balance: number | null; plan: boolean } | null>(null);
  const [arrived, setArrived] = useState<number | null>(null);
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
    if ((left.balance !== null && credits.balance > left.balance) || (credits.plan && !left.plan)) {
      setArrived(credits.balance);
      setLeft(null);
    }
  }, [left, credits]);

  if (arrived !== null) return <Arrived balance={arrived} />;

  const buy = (product: CreditProduct) => {
    tellPaywall("buy", trigger, product);
    // Only from a balance we could read: nothing to compare with otherwise.
    if (credits && credits.balance !== null) setLeft({ balance: credits.balance, plan: !!credits.plan });
  };
  const giftFirst = trigger === "gift";
  const canInvite = !!invites?.eligible && !!invites.link;
  const buying = credits ? <Buying credits={credits} trigger={trigger} waiting={!!left} onBuy={buy} /> : null;
  const inviting = invites ? <Inviting invites={invites} trigger={trigger} withHeading={!giftFirst} earning={me.rewards === true} canApply={me.creator === "offer" || me.creator === "declined"} /> : null;
  const words = giftFirst || trigger === "referrals" ? null : PAYWALL_WORDS[trigger];
  const held = credits ? [creditsLineWhenAny(credits, locale), planLine(credits, locale)].filter(Boolean).join(" ") : "";

  return (
    <div className={modalBody}>
      <header className="grid gap-1 pr-6">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{words ? words.title : canInvite ? copy.title : copy.lockedTitle}</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">{words ? words.line() : canInvite ? copy.line : copy.locked}</DialogDescription>
        {held ? <p className="text-[13px] text-dc-text">{held}</p> : null}
      </header>
      {giftFirst ? (
        <>
          {inviting}
          {buying && inviting ? <Divider>{copy.buy}</Divider> : null}
          {buying}
        </>
      ) : (
        <>
          {buying}
          {buying && inviting ? <Divider>{copy.or}</Divider> : null}
          {inviting}
        </>
      )}
    </div>
  );
}

/** What they hold, once there's anything to say: a zero says nothing the headline didn't. */
function creditsLineWhenAny(credits: NonNullable<Me["credits"]>, locale: string) {
  return credits.balance ? `${creditsLine(credits, locale)}.` : null;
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

function Buying({ credits, trigger, waiting, onBuy }: { credits: NonNullable<Me["credits"]>; trigger: PaywallTrigger; waiting: boolean; onBuy: (product: CreditProduct) => void }) {
  const { t } = useI18n();
  const { cards, more } = paywallOffers(trigger, !!credits.plan);
  const link = (product: CreditProduct) => credits.products?.[product] ?? credits.store;
  return (
    <section aria-label={t("Buy credits")} className="grid gap-2.5">
      {waiting ? (
        <p role="status" className="flex items-center gap-2 rounded-md bg-dc-embed px-3 py-2 text-[13px] text-dc-text">
          <LoaderCircle aria-hidden className="size-4 flex-none animate-spin text-muted-foreground" />
           <T source={"Finish in Discord's tab. Your credits show up here a few seconds after you pay."} /></p>
      ) : null}
      <div className="grid gap-2.5 sm:grid-cols-2">
        {cards.map((offer, index) => (
          <OfferCard key={offer.product} offer={offer} lead={index === 0} href={link(offer.product)} onBuy={onBuy} />
        ))}
      </div>
      <p className="text-[13px] text-muted-foreground">
         <T source={"More packs."} />{" "}
        {more.map((offer, index) => (
          <span key={offer.product}>
            {index ? " · " : null}
            <a href={link(offer.product)} target="_blank" rel="noreferrer" onClick={() => onBuy(offer.product)} className="text-dc-link hover:underline">
              {offer.name}  <T source={"for"} /> {offer.price}
            </a>
          </span>
        ))}
      </p>
      <p className="text-xs text-muted-foreground">
         <T source={"You'll pay in Discord's store, in a new tab. Discord shows your final price and any tax first."} /></p>
    </section>
  );
}

function OfferCard({ offer, lead, href, onBuy }: { offer: Offer; lead: boolean; href: string; onBuy: (product: CreditProduct) => void }) {
  return (
    <article className={cn("flex flex-col gap-2 rounded-lg border bg-card p-3.5", lead ? "border-brand" : "border-input")}>
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold text-dc-strong">{offer.name}</h3>
        {offer.badge ? <span className="rounded-full bg-brand/15 px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-dc-blurple-text">{offer.badge}</span> : null}
      </div>
      <p className="text-[22px] leading-none font-semibold text-dc-strong">
        {offer.price} <span className="text-[13px] font-normal text-muted-foreground">{offer.per}</span>
      </p>
      <ul className="grid flex-1 content-start gap-1 text-[13px] leading-[18px] text-dc-text">
        {offer.points.map((point) => (
          <li key={point} className="flex gap-1.5">
            <Check aria-hidden className="mt-0.5 size-3.5 flex-none text-dc-green-text" />
            {point}
          </li>
        ))}
      </ul>
      <Button asChild variant={lead ? "blurple" : "grey"} className="mt-1 w-full">
        <a href={href} target="_blank" rel="noreferrer" onClick={() => onBuy(offer.product)}>
          {offer.button}
          <ExternalLink aria-hidden />
        </a>
      </Button>
    </article>
  );
}

/** The free way: a friend's new account pays you both. Short. Before a first bot, what unlocks it; after the month's 10, what's left of it. */
function Inviting({ invites, trigger, withHeading, earning, canApply }: { invites: Referrals; trigger: PaywallTrigger; withHeading: boolean; earning: boolean; canApply: boolean }) {
  const { t, number, date } = useI18n();
  const creatorWords = useCreatorCopy();
  const canInvite = invites.eligible && !!invites.link;
  if (!canInvite && !withHeading) return null;
  return (
    <section aria-label={t("Get {credits} free credits", { credits: number(REFERRAL_CREDITS) })} className="grid gap-2.5 rounded-lg border border-brand/30 bg-brand/10 p-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        {withHeading ? (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span aria-hidden className="grid size-9 flex-none place-items-center rounded-full bg-brand text-white">
              <Gift className="size-5" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-dc-strong">{canInvite ? t("Get {credits} free credits", { credits: number(REFERRAL_CREDITS) }) : t("Invite friends, get {credits} free credits", { credits: number(REFERRAL_CREDITS) })}</h3>
              <p className="text-[13px] leading-[18px] text-dc-text">{canInvite ? t("Invite a friend who's new here. You each get {credits} when they start building.", { credits: number(REFERRAL_CREDITS) }) : t("Publish your first bot to get your link. Then you and each friend you invite get {credits}.", { credits: number(REFERRAL_CREDITS) })}</p>
            </div>
          </div>
        ) : null}
        {canInvite ? (
          <div className={withHeading ? "sm:w-[136px] sm:flex-none" : "w-full"}>
            <InviteShare link={invites.link!} trigger={trigger} />
          </div>
        ) : null}
      </div>
      {canInvite && invites.thisMonth >= invites.cap ? <p className="text-[13px] text-dc-text">{t("You've earned credits for 10 friends this month. Friends who start building now still get their {credits} credits. Your count starts again on {date}.", { credits: number(REFERRAL_CREDITS), date: date(`${invites.resetsOn}T00:00:00Z`, { month: "long", day: "numeric", timeZone: "UTC" }) })}</p> : null}
      {/* The other ways to earn, one line: the page has the rest. Someone who can apply to be a creator gets that line instead: they just ran out, which is when higher limits matter. */}
      {canApply ? (
        <p className="border-t border-brand/20 pt-2.5 text-[13px] leading-[18px] text-dc-text">
          {creatorWords.paywall.line}{" "}
          <Link to="/creators" onClick={closePaywall} className="whitespace-nowrap text-dc-link hover:underline">
            {creatorWords.paywall.all}
          </Link>
        </p>
      ) : earning ? (
        <p className="border-t border-brand/20 pt-2.5 text-[13px] leading-[18px] text-dc-text">
          {translateText(FREE_CREDITS_COPY.paywall.line)}{" "}
          <Link to="/free-credits" onClick={closePaywall} className="whitespace-nowrap text-dc-link hover:underline">
            {translateText(FREE_CREDITS_COPY.paywall.all)}
          </Link>
        </p>
      ) : null}
      {canInvite ? (
        <p className="text-xs text-muted-foreground">
          {t("Friends this month: {count} (up to {cap})", { count: number(invites.thisMonth), cap: number(invites.cap) })}
          {" · "}
          <a className="text-dc-link hover:underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">
            {t(copy.terms)}
          </a>
        </p>
      ) : null}
    </section>
  );
}

/** The purchase landed: said at once, with the balance, and the way back to what they were doing. */
function Arrived({ balance }: { balance: number }) {
  const { t: translateMessage } = useMessageTranslation();
  const { number } = useI18n();
  const { retry } = usePaywall();
  return (
    <div className={cn(modalBody, "justify-items-center py-10 text-center")}>
      <CircleCheck aria-hidden className="size-12 text-dc-green-text" />
      <div className="grid gap-1">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong"><T source={"Your credits are here"} /></DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground"><T source={"You have"} /> {number(balance)}  <T source={"credits now. Thanks for your support."} /></DialogDescription>
      </div>
      <Button
        type="button"
        variant="blurple"
        onClick={() => {
          closePaywall();
          retry?.();
        }}
      >
        {retry ? translateMessage("Send my message") : translateMessage("Keep building")}
      </Button>
    </div>
  );
}
