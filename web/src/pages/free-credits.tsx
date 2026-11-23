import { Link } from "@tanstack/react-router";
import { Check, Copy, Gift, Server, Sparkles, Ticket, Users, Video } from "lucide-react";
import { type ComponentType, type FormEvent, type ReactNode, useEffect, useState } from "react";
import { ApiError, type Referrals, type Rewards } from "@/api";
import { useBots, useCreatorMe, useMe, useReferrals, useRedeemCode, useRewards } from "@/api/queries";
import { InviteShare } from "@/components/discord/invite-share";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useCreatorCopy } from "@/lib/creators-copy";
import { FREE_CREDITS_COPY as copy } from "@/lib/free-credits-copy";
import { CAMELAI_INVITE } from "@/lib/help";
import { REFERRAL_TERMS_URL } from "@/lib/legal";
import { tellPaywall } from "@/lib/paywall";
import { cn } from "@/lib/utils";
import { REFERRAL_COPY, REFERRAL_CREDITS } from "@shared/referral-copy";
import { FREE_CREDIT_DAYS, REWARDS, freeCreditWords } from "@shared/rewards";
import { useI18n } from "@/i18n";

/**
 * Every way to earn credits free, on one page (docs/rewards.md). The invite comes first, as the only one someone can do
 * this minute. The rest happen by themselves once a bot is out, so each says what earns and how far along they are, with
 * nothing to press.
 */
export function FreeCreditsPage() {
  const { t } = useI18n();
  const rewards = useRewards();
  const referrals = useReferrals();
  useEffect(() => tellPaywall("shown", "referrals"), []);
  if (rewards.isError || referrals.isError) return <p role="alert" className="p-6">{t(copy.loadFailed)}</p>;
  // Either program can be off: only "still loading" holds the page back, not one that never asks.
  if (rewards.isPending && rewards.fetchStatus !== "idle") return <main className="min-h-dvh" aria-busy="true" />;
  if (referrals.isPending && referrals.fetchStatus !== "idle") return <main className="min-h-dvh" aria-busy="true" />;
  return <FreeCreditsView rewards={rewards.data ?? null} referrals={referrals.data ?? null} />;
}

export function FreeCreditsView({ rewards, referrals }: { rewards: Rewards | null; referrals: Referrals | null }) {
  const { t, number } = useI18n();
  const earning = rewards?.enabled ? rewards : null;
  const invites = referrals?.enabled ? referrals : null;
  if (!earning && !invites) return <main className="p-6">{t(copy.closed)}</main>;
  const live = earning ? earning.live : !!invites?.eligible;
  const earned = (earning?.totalCredits ?? 0) + (invites?.totalCredits ?? 0);
  const draft = useBots(!live).data?.[0];
  return (
    <main className="mx-auto grid w-full max-w-[640px] content-start gap-3 px-6 py-10 max-md:px-4 max-md:py-6">
      <header className="grid gap-1 pb-1">
        <h1 className="text-2xl leading-tight font-semibold text-dc-strong">{t(copy.title)}</h1>
        <p className="text-sm text-muted-foreground">{t(copy.lead)}</p>
        {earned ? <p className="text-sm text-dc-text">{t(`You've earned {count} ${freeCreditWords(earned)} so far.`, { count: number(earned) })}</p> : null}
        {earning?.waitingCredits ? <p className="text-sm text-dc-text">{t("{count} more are on the way. We'll add them next month.", { count: number(earning.waitingCredits) })}</p> : null}
      </header>
      {!live ? (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-brand/30 bg-brand/10 p-3.5">
          <p className="min-w-0 flex-1 text-sm text-dc-text">{t(copy.firstBot)}</p>
          {/* A draft only needs publishing: back to it, not to a second bot. */}
          <Button asChild variant="blurple">
            {draft ? <Link to="/bots/$botId" params={{ botId: draft.id }}>{t(copy.publishBot)}</Link> : <Link to="/new">{t(copy.makeBot)}</Link>}
          </Button>
        </section>
      ) : null}
      {invites ? <InviteWay invites={invites} /> : null}
      <CreatorWay />
      {earning ? <Earning rewards={earning} live={live} /> : null}
      {earning || invites ? <RedeemCode /> : null}
      <footer className="pt-1 text-xs text-muted-foreground">
        {copy.footer()}{" "}
        <a className="text-dc-link hover:underline" href={REFERRAL_TERMS_URL} target="_blank" rel="noreferrer">{t(copy.terms)}</a>
      </footer>
    </main>
  );
}

export function Way({ icon: Icon, title, tag, lead, children }: { icon: ComponentType<{ className?: string }>; title: string; tag?: string; lead?: boolean; children: ReactNode }) {
  return (
    <section aria-label={title} className={cn("grid gap-2 rounded-lg border p-3.5", lead ? "border-brand/30 bg-brand/10" : "border-input bg-card")}>
      <div className="flex items-center gap-2.5">
        <span aria-hidden className={cn("grid size-8 flex-none place-items-center rounded-full", lead ? "bg-brand text-white" : "bg-brand/15 text-dc-blurple-text")}>
          <Icon className="size-4" />
        </span>
        {/* A long title and its tag share the line when they fit; on a phone the tag drops under the title, so neither is squeezed. */}
        <div className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
          <h2 className="text-sm font-semibold text-dc-strong">{title}</h2>
          {tag ? <span className="rounded-full bg-brand/15 px-2 py-0.5 text-[11px] font-semibold whitespace-nowrap text-dc-blurple-text">{tag}</span> : null}
        </div>
      </div>
      <div className="grid gap-2 text-[13px] leading-[18px] text-dc-text">{children}</div>
    </section>
  );
}

/** The creator program (docs/creators.md), once someone can apply, and from then on their way back to it. */
function CreatorWay() {
  const { date } = useI18n();
  const words = useCreatorCopy().card;
  const status = useMe().data?.creator;
  const creator = useCreatorMe(status === "approved").data;
  if (!status || status === "removed") return null;
  const go = (button: string) => <Button asChild variant="grey" className="justify-self-start"><Link to="/creators">{button}</Link></Button>;
  if (status === "approved") {
    return (
      <Way icon={Video} title={words.approved.title} tag={words.approved.tag}>
        {creator?.code && creator.activeUntil ? (
          // Past their date while a video waits for us, their limits stay on: no date to show.
          <p>{Date.parse(creator.activeUntil) > Date.now() ? words.approved.line(creator.code, date(creator.activeUntil, { month: "long", day: "numeric", timeZone: "UTC" })) : words.approved.held(creator.code)}</p>
        ) : null}
        {go(words.approved.button)}
      </Way>
    );
  }
  const card = status === "offer" ? words.offer : words[status];
  return (
    <Way icon={Video} title={card.title} tag={status === "offer" ? words.offer.tag : undefined}>
      <p>{card.line}</p>
      {go(card.button)}
    </Way>
  );
}

function InviteWay({ invites }: { invites: Referrals }) {
  const { t, number, date } = useI18n();
  const can = invites.eligible && !!invites.link;
  return (
    <Way lead icon={Gift} title={t(copy.invite.title)} tag={t("+{count} each", { count: number(REFERRAL_CREDITS) })}>
      <p>{t("You each get {credits} credits when they make a new camelBot account and send their first message. You each get {more} more when they publish their first bot.", { credits: number(REFERRAL_CREDITS), more: number(REWARDS.friend_bot.credits) })}</p>
      {can ? (
        <>
          <InviteShare link={invites.link!} trigger="referrals" preview />
          <CopyLink link={invites.link!} />
          <p className="text-muted-foreground">{t("Friends this month: {count} (up to {cap})", { count: number(invites.thisMonth), cap: number(invites.cap) })}</p>
          {invites.thisMonth >= invites.cap ? <p>{t("You've earned credits for 10 friends this month. Friends who start building now still get their {credits} credits. Your count starts again on {date}.", { credits: number(REFERRAL_CREDITS), date: date(`${invites.resetsOn}T00:00:00Z`, { month: "long", day: "numeric", timeZone: "UTC" }) })}</p> : null}
          {invites.friends.length ? (
            <details>
              {/* The app's fold chevron comes before the words (index.css); the keyboard's ring as on links. */}
              <summary className="w-fit rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{t("See your friends ({count})", { count: number(invites.friends.length) })}</summary>
              <ul className="mt-1 divide-y divide-input">
                {invites.friends.map((friend, index) => (
                  <li key={index} className="flex flex-wrap justify-between gap-2 py-2">
                    <span>{friend.name}</span>
                    <span className="text-muted-foreground">{friend.status === "pending" ? t("Waiting") : friend.status === "granted"
                      ? t("Earned you {credits} credits", { credits: number(friend.credits) })
                      : friend.status === "waiting_budget" ? t("Earned (added next month)") : t("Past this month's 10")}</span>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      ) : null}
    </Way>
  );
}

function CopyLink({ link }: { link: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  return (
    <p className="text-muted-foreground">
      <button
        type="button"
        className="inline-flex items-center gap-1 text-dc-link hover:underline"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(link);
            setState("copied");
          } catch {
            setState("failed");
          }
        }}
      >
        {state === "copied" ? <Check aria-hidden className="size-3.5" /> : <Copy aria-hidden className="size-3.5" />}
        {state === "copied" ? t("Copied!") : t(copy.invite.justLink)}
      </button>
      {state === "failed" ? <span role="alert" className="block wrap-anywhere text-dc-red-text">{t(REFERRAL_COPY.copyFailed)} {link}</span> : null}
    </p>
  );
}

function Earning({ rewards, live }: { rewards: Rewards; live: boolean }) {
  const { t, number, date } = useI18n();
  const { people, servers, makers } = rewards;
  const reset = date(`${rewards.resetsOn}T00:00:00Z`, { month: "long", day: "numeric", timeZone: "UTC" });
  const named = servers.recent.slice(0, 3).map((server) => server.name);
  const others = servers.recent.length - named.length;
  return (
    <>
      <Way icon={Users} title={t(copy.people.title)} tag={t("+{count} a person", { count: number(REWARDS.person.credits) })}>
        <p>{t(`You get {credits} ${freeCreditWords(REWARDS.person.credits)} the first time someone else runs a command, presses a button or talks to one of your bots. Each person counts once. Try it with friends, or add your bot to another server.`, { credits: number(REWARDS.person.credits) })}</p>
        {live ? <p className="text-muted-foreground">{t("People this month: {count} (up to {cap})", { count: number(people.thisMonth), cap: number(people.cap) })}</p> : null}
        {people.thisMonth >= people.cap ? <p>{t("That's the most for this month. Your count starts again on {date}.", { date: reset })}</p> : null}
      </Way>
      <Way icon={Server} title={t(copy.servers.title)} tag={t("+{count} a server", { count: number(REWARDS.server.credits) })}>
        <p>{t("You get {credits} credits the first time someone else uses your bot in a server with {members} or more people. Each server counts once.", { credits: number(REWARDS.server.credits), members: number(REWARDS.server.minMembers) })}</p>
        {live ? <p className="text-muted-foreground">{t("Servers this month: {count} (up to {cap})", { count: number(servers.thisMonth), cap: number(servers.cap) })}</p> : null}
        {named.length ? <p className="wrap-anywhere text-muted-foreground">{t("So far: {names}{others}", { names: named.join(", "), others: others ? ` and ${number(others)} more` : "" })}</p> : null}
        {servers.thisMonth >= servers.cap ? <p>{t("That's the most for this month. Your count starts again on {date}.", { date: reset })}</p> : null}
      </Way>
      <Way icon={Sparkles} title={t(copy.makers.title)} tag={t("+{count} a person", { count: number(REWARDS.maker.credits) })}>
        <p>{t("You get {credits} credits when someone who used your bot publishes a bot of their own.", { credits: number(REWARDS.maker.credits) })}</p>
        {live ? <p className="text-muted-foreground">{t("People this month: {count} (up to {cap})", { count: number(makers.thisMonth), cap: number(makers.cap) })}</p> : null}
      </Way>
    </>
  );
}

/** A code from the camelAI server, or one in a link (`?code=`), which only fills the box: adding it is still their press. */
function RedeemCode() {
  const { t, number } = useI18n();
  const [code, setCode] = useState(() => new URLSearchParams(window.location.search).get("code") ?? "");
  const redeem = useRedeemCode();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (code.trim()) redeem.mutate(code.trim());
  };
  const refused = redeem.error instanceof ApiError ? copy.code.refused[redeem.error.code as keyof typeof copy.code.refused] : undefined;
  return (
    <Way icon={Ticket} title={t(copy.code.title)}>
      <p>
        {t(copy.code.line)}{" "}
        <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">{t(copy.code.server)}</a>.
      </p>
      <form onSubmit={submit} className="flex gap-2">
        <Input
          aria-label={t(copy.code.label)}
          placeholder={t(copy.code.placeholder)}
          value={code}
          autoCapitalize="characters"
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => { setCode(event.target.value); redeem.reset(); }}
          className="min-w-0 flex-1"
        />
        <Button type="submit" variant="grey" disabled={!code.trim() || redeem.isPending}>{t(copy.code.button)}</Button>
      </form>
      {redeem.data ? <p role="status" className="text-dc-green-text">{redeem.data.pending ? t("Send your first message to camel-builder to get your credits.") : redeem.data.waiting ? t("That worked. We'll add your {count} credits soon.", { count: number(redeem.data.credits) }) : `${t("{count} credits added to your balance.", { count: number(redeem.data.credits) })} ${t("They last {value1} days.", { value1: FREE_CREDIT_DAYS })}`}</p> : null}
      {redeem.error ? <p role="alert" className="text-dc-red-text">{t(refused ?? copy.code.failed)}</p> : null}
    </Way>
  );
}
