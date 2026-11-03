import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { REFERRAL_COPY as referralCopy } from "@shared/referral-copy";
import { referralNotice } from "@/lib/referral-notice";
import { Link } from "@tanstack/react-router";
import { ChartColumn, Coins, Gift, LifeBuoy, LogOut, Mail, ReceiptText } from "lucide-react";
import { lazy, Suspense, useRef, useState } from "react";
import { toast } from "sonner";
import type { Me } from "@/api";
import { useReferrals, useUpdateMe } from "@/api/queries";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar, useSignOut } from "@/components/user-menu";
import { openPaywall } from "@/lib/paywall";
import { creditsLine, planLine } from "@/lib/credits";
import { CAMELAI_INVITE } from "@/lib/help";
import { PRIVACY_URL, TERMS_URL } from "@/lib/legal";
import { focusSignInNext } from "@/pages/discord/signed-out";

import { T, useI18n } from "@/i18n";

// "Your email": its code loads when it first opens.
const EmailDialog = lazy(() => import("./email-dialog").then((module) => ({ default: module.EmailDialog })));

// Your initial, at the size of its avatar (`text-[36px]` on it).
const initial = "text-[0.42em] font-bold text-white";

/**
 * Your avatar at the bottom of the rail, and the only account-level things: who you're signed in as, while paid credits
 * are on your credits ("Credits: 1,240", your monthly plan, and Buy credits: the paywall, with Invite friends directly under it), your email ("Your
 * email": help replies and bot alerts go there), whether you're told when a bot has a problem: offline, or Discord refusing its sends for Missing Permissions (PATCH /api/me; still `notifyOffline`), whether you get tips for getting your bots used (`notifyTips`: a bot's day-3 follow-up, its first user besides you), the
 * camelAI Discord (a new tab), the team's dashboard for the team, Sign out (POST /auth/logout), and under it the privacy
 * policy and terms (new tabs). It opens beside the rail, from the avatar up.
 */
export function AccountMenu({ me }: { me: Me }) {
  const { t: translateMessage } = useMessageTranslation();
  const { locale } = useI18n();
  const signOut = useSignOut();
  const update = useUpdateMe();
  const notify = me.notifyOffline ?? true;
  const tips = me.notifyTips ?? true;
  const referrals = useReferrals(me.referrals === true).data;
  // Paid credits: what they hold (when it could be read) and their plan, then Buy credits.
  const credits = me.credits;
  const held = credits ? creditsLine(credits, locale) : null;
  const plan = credits ? planLine(credits, locale) : null;
  // null until it first opens.
  const [email, setEmail] = useState<boolean | null>(null);
  const avatar = useRef<HTMLButtonElement>(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          ref={avatar}
          aria-label={translateMessage("{value1}: your account", { value1: me.name })}
          className="rounded-full transition-shadow hover:ring-2 hover:ring-input focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:ring-2 data-[state=open]:ring-input"
        >
          <UserAvatar me={me} className="size-9 text-[36px]" initialClassName={initial} />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="end" sideOffset={14} className="max-w-[min(320px,calc(100vw-100px))] min-w-[220px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
          <DropdownMenuLabel className="flex items-center gap-2.5 px-2 py-1.5 font-normal">
            <UserAvatar me={me} className="size-8 text-[32px]" initialClassName={initial} />
            <span className="grid min-w-0">
              <span className="truncate font-semibold text-dc-strong">{me.name}</span>
              <span className="text-xs text-muted-foreground"><T source={"Signed in with Discord"} /></span>
            </span>
          </DropdownMenuLabel>
          <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
          {credits ? (
            <>
              {held || plan ? (
                <DropdownMenuLabel className="grid px-2 py-1.5 font-normal">
                  {held ? <span className="text-dc-strong">{held}</span> : null}
                  {plan ? <span className="text-xs text-muted-foreground">{plan}</span> : null}
                </DropdownMenuLabel>
              ) : null}
              <DropdownMenuItem onSelect={() => openPaywall("menu", avatar.current)} className="gap-2.5">
                <Coins />
                 <T source={"Buy credits"} /></DropdownMenuItem>
              <DropdownMenuItem asChild className="gap-2.5"><Link to="/credits"><ReceiptText /><T source={"Credits and usage"} /></Link></DropdownMenuItem>
            </>
          ) : null}
          {referrals?.enabled || me.rewards ? <DropdownMenuItem asChild className="gap-2.5"><Link to="/free-credits"><Gift />{referralCopy.menu}</Link></DropdownMenuItem> : null}
          {referrals?.invitedBy?.credits === "deferred" ? <DropdownMenuLabel className="whitespace-normal text-xs font-normal">{referralNotice(referrals.invitedBy)}</DropdownMenuLabel> : null}
          {credits || referrals?.enabled || me.rewards ? <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" /> : null}
          <DropdownMenuItem onSelect={() => setEmail(true)} className="gap-2.5">
            <Mail />
            {me.email ? (
              <span className="min-w-0">
                 <T source={"Email ·"} /> <span className="wrap-anywhere text-muted-foreground">{me.email.address}</span>
              </span>
            ) : (
              translateMessage("Add email")
            )}
          </DropdownMenuItem>
          <DropdownMenuCheckboxItem
            checked={notify}
            disabled={update.isPending}
            // Stays open: what changed shows on the item.
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => update.mutate({ notifyOffline: checked }, { onError: () => toast.error(translateText("Couldn't change that. Try again.")) })}
            className="items-start"
          >
            <span className="grid min-w-0">
              <span><T source={"Tell me when a bot has a problem"} /></span>
              <span className="text-xs break-words text-muted-foreground">{me.email ? translateMessage("A DM from camelBot, and an email to {value1}", { value1: me.email.address }) : translateMessage("A DM from camelBot")}</span>
            </span>
          </DropdownMenuCheckboxItem>
          <DropdownMenuCheckboxItem
            checked={tips}
            disabled={update.isPending}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => update.mutate({ notifyTips: checked }, { onError: () => toast.error(translateText("Couldn't change that. Try again.")) })}
            className="items-start"
          >
            <span className="grid min-w-0">
              <span><T source={"Tips for getting my bots used"} /></span>
              <span className="text-xs break-words text-muted-foreground"><T source={"When a bot gets its first user, or nobody has used it yet"} /></span>
            </span>
          </DropdownMenuCheckboxItem>
          {referrals?.enabled ? <DropdownMenuCheckboxItem checked={me.notifyReferrals ?? true} disabled={update.isPending}
            onSelect={event => event.preventDefault()}
            onCheckedChange={checked => update.mutate({ notifyReferrals: checked }, { onError: () => toast.error(translateText("Couldn't change that. Try again.")) })}>
            <span className="grid min-w-0"><span>{referralCopy.updates}</span><span className="text-xs break-words text-muted-foreground">{referralCopy.updatesHelp}</span></span>
          </DropdownMenuCheckboxItem> : null}
          <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
          <DropdownMenuItem asChild className="gap-2.5">
            <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer">
              <LifeBuoy />
               <T source={"Get help in our Discord"} /></a>
          </DropdownMenuItem>
          {/* The team's dashboard: only for the team (OPS_MCP_USERS), and nowhere else in the app. */}
          {me.ops ? (
            <DropdownMenuItem asChild className="gap-2.5">
              <Link to="/ops">
                <ChartColumn />
                 <T source={"Team dashboard"} /></Link>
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
             <T source={"Sign out"} /></DropdownMenuItem>
          <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
          <div className="flex gap-1 px-0.5">
            <DropdownMenuItem asChild className="px-1.5 py-1 text-xs text-muted-foreground">
              <a href={PRIVACY_URL} target="_blank" rel="noreferrer">
                 <T source={"Privacy"} /></a>
            </DropdownMenuItem>
            <DropdownMenuItem asChild className="px-1.5 py-1 text-xs text-muted-foreground">
              <a href={TERMS_URL} target="_blank" rel="noreferrer">
                 <T source={"Terms"} /></a>
            </DropdownMenuItem>
          </div>
        </DropdownMenuContent>
      </DropdownMenu>
      {email === null ? null : (
        <Suspense fallback={null}>
          <EmailDialog open={email} onOpenChange={setEmail} returnFocus={avatar} />
        </Suspense>
      )}
    </>
  );
}
