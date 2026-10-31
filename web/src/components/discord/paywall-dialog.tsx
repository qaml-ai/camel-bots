import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, CircleCheck, ExternalLink, Gift, LoaderCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type Me, type Referrals } from "@/api";
import { keys, useMe, useReferrals } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { creditsLine, planLine } from "@/lib/credits";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import { closePaywall, type Offer, PAYWALL_WORDS, paywallOffers, paywallReturnFocus, tellPaywall, usePaywall } from "@/lib/paywall";
import { cn } from "@/lib/utils";
import type { CreditProduct, PaywallTrigger } from "@shared/paywall";
import { REFERRAL_COPY, referralDate } from "@shared/referral-copy";
import { ModalClose, modalBody, modalContent } from "./get-help-dialog";
import { InviteShare } from "./invite-share";

const copy = REFERRAL_COPY.invite;

/** How often the page asks for the balance while a purchase is under way in Discord's tab, and for how long. */
const ASK_MS = 5_000;
const ASK_FOR_MS = 15 * 60_000;

/**
 * The paywall: what to buy and how to get credits free, on one screen, mounted once for the whole app (lib/paywall.ts
 * says when it opens). Buying happens in Discord, through a DM on phones or the store (docs/paid-credits.md). The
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
  const client = useQueryClient();
  const credits = me.credits;
  const [phone] = useState(() => window.matchMedia("(pointer: coarse)").matches);
  // A real link must be ready before the tap for iOS to open Discord. Opening the channel sends no message.
  const buyLink = useQuery({ queryKey: keys.buyLink(me.id), queryFn: () => api.buyLink(), enabled: phone && !!credits, retry: false, staleTime: 60 * 60_000 });
  const [failedProduct, setFailedProduct] = useState<CreditProduct | null>(null);
  const dmUrl = phone && !failedProduct ? buyLink.data?.url ?? null : null;
  const referrals = useReferrals(me.referrals === true).data;
  const invites = referrals?.enabled ? referrals : null;

  // Waiting on Discord: what they held when they left for it, and what they hold once more arrives.
  const [left, setLeft] = useState<{ balance: number | null; plan: boolean; dm: boolean } | null>(null);
  const [arrived, setArrived] = useState<number | null>(null);
  useEffect(() => {
    if (!left) return;
    const ask = () => {
      if (document.visibilityState === "visible") void client.invalidateQueries({ queryKey: keys.me });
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
    if (credits && credits.balance !== null) setLeft({ balance: credits.balance, plan: !!credits.plan, dm: !!dmUrl });
    if (dmUrl) void api.buyDm(product).catch(() => setFailedProduct(product));
  };
  const giftFirst = trigger === "gift";
  const canInvite = !!invites?.eligible && !!invites.link;
  const buying = credits ? <Buying credits={credits} trigger={trigger} waiting={!!left} waitingDm={!!left?.dm} dmUrl={dmUrl} failedProduct={failedProduct} onBuy={buy} /> : null;
  const inviting = invites ? <Inviting invites={invites} trigger={trigger} withHeading={!giftFirst} /> : null;
  const words = giftFirst || trigger === "referrals" ? null : PAYWALL_WORDS[trigger];
  const held = credits ? [creditsLineWhenAny(credits), planLine(credits)].filter(Boolean).join(" ") : "";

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
function creditsLineWhenAny(credits: NonNullable<Me["credits"]>) {
  return credits.balance ? `${creditsLine(credits)}.` : null;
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

function Buying({ credits, trigger, waiting, waitingDm, dmUrl, failedProduct, onBuy }: { credits: NonNullable<Me["credits"]>; trigger: PaywallTrigger; waiting: boolean; waitingDm: boolean; dmUrl: string | null; failedProduct: CreditProduct | null; onBuy: (product: CreditProduct) => void }) {
  const { cards, more } = paywallOffers(trigger, !!credits.plan);
  const storeLink = (product: CreditProduct) => credits.products?.[product] ?? credits.store;
  const link = (product: CreditProduct) => dmUrl ?? storeLink(product);
  const external = dmUrl ? {} : { target: "_blank", rel: "noreferrer" };
  return (
    <section aria-label="Buy credits" className="grid gap-2.5">
      {failedProduct ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          camelBot couldn't message you.{" "}
          <a href={storeLink(failedProduct)} target="_blank" rel="noreferrer" onClick={() => onBuy(failedProduct)} className="text-dc-link hover:underline">
            Buy in Discord's store
          </a>
        </p>
      ) : waiting ? (
        <p role="status" className="flex items-center gap-2 rounded-md bg-dc-embed px-3 py-2 text-[13px] text-dc-text">
          <LoaderCircle aria-hidden className="size-4 flex-none animate-spin text-muted-foreground" />
          {waitingDm ? "Finish in Discord. Your credits show up here a few seconds after you pay." : "Finish in Discord's tab. Your credits show up here a few seconds after you pay."}
        </p>
      ) : null}
      <div className="grid gap-2.5 sm:grid-cols-2">
        {cards.map((offer, index) => (
          <OfferCard key={offer.product} offer={offer} lead={index === 0} href={link(offer.product)} dm={!!dmUrl} onBuy={onBuy} />
        ))}
      </div>
      <p className="text-[13px] text-muted-foreground">
        More packs.{" "}
        {more.map((offer, index) => (
          <span key={offer.product}>
            {index ? " · " : null}
            <a href={link(offer.product)} {...external} onClick={() => onBuy(offer.product)} className="text-dc-link hover:underline">
              {offer.name} for {offer.price}
            </a>
          </span>
        ))}
      </p>
      <p className="text-xs text-muted-foreground">
        {dmUrl ? "camelBot sends you a buy button in Discord. Discord shows your final price and any tax first." : "You'll pay in Discord's store, in a new tab. Discord shows your final price and any tax first."}
      </p>
    </section>
  );
}

function OfferCard({ offer, lead, href, dm, onBuy }: { offer: Offer; lead: boolean; href: string; dm: boolean; onBuy: (product: CreditProduct) => void }) {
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
        <a href={href} {...(dm ? {} : { target: "_blank", rel: "noreferrer" })} onClick={() => onBuy(offer.product)}>
          {offer.button}
          <ExternalLink aria-hidden />
        </a>
      </Button>
    </article>
  );
}

/** The free way: a friend's new account pays you both. Short. Before a first bot, what unlocks it; after the month's 10, what's left of it. */
function Inviting({ invites, trigger, withHeading }: { invites: Referrals; trigger: PaywallTrigger; withHeading: boolean }) {
  const canInvite = invites.eligible && !!invites.link;
  if (!canInvite && !withHeading) return null;
  return (
    <section aria-label={copy.title} className="grid gap-2.5 rounded-lg border border-brand/30 bg-brand/10 p-3.5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        {withHeading ? (
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span aria-hidden className="grid size-9 flex-none place-items-center rounded-full bg-brand text-white">
              <Gift className="size-5" />
            </span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-dc-strong">{canInvite ? copy.title : copy.lockedTitle}</h3>
              <p className="text-[13px] leading-[18px] text-dc-text">{canInvite ? copy.line : copy.locked}</p>
            </div>
          </div>
        ) : null}
        {canInvite ? (
          <div className={withHeading ? "sm:w-[136px] sm:flex-none" : "w-full"}>
            <InviteShare link={invites.link!} trigger={trigger} />
          </div>
        ) : null}
      </div>
      {canInvite && invites.thisMonth >= invites.cap ? <p className="text-[13px] text-dc-text">{REFERRAL_COPY.cap(referralDate(invites.resetsOn))}</p> : null}
      {canInvite ? (
        <p className="text-xs text-muted-foreground">
          {REFERRAL_COPY.month(invites.thisMonth)}
          {" · "}
          <Link to="/referrals" onClick={closePaywall} className="text-dc-link hover:underline">
            {copy.all}
          </Link>
          {" · "}
          <a className="text-dc-link hover:underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">
            {copy.terms}
          </a>
        </p>
      ) : null}
    </section>
  );
}

/** The purchase landed: said at once, with the balance, and the way back to what they were doing. */
function Arrived({ balance }: { balance: number }) {
  const { retry } = usePaywall();
  return (
    <div className={cn(modalBody, "justify-items-center py-10 text-center")}>
      <CircleCheck aria-hidden className="size-12 text-dc-green-text" />
      <div className="grid gap-1">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">Your credits are here</DialogTitle>
        <DialogDescription className="text-sm text-muted-foreground">You have {balance.toLocaleString("en-US")} credits now. Thanks for your support.</DialogDescription>
      </div>
      <Button
        type="button"
        variant="blurple"
        onClick={() => {
          closePaywall();
          retry?.();
        }}
      >
        {retry ? "Send my message" : "Keep building"}
      </Button>
    </div>
  );
}
