import { useI18n as useMessageTranslation } from "@/i18n";
import { REFERRAL_COPY as referralCopy } from "@shared/referral-copy";
import { referralNotice } from "@/lib/referral-notice";
import { Link } from "@tanstack/react-router";
import { ChartColumn, Coins, Gift, LogOut, ReceiptText, Settings } from "lucide-react";
import { useRef } from "react";
import type { Me } from "@/api";
import { useReferrals } from "@/api/queries";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar, useSignOut } from "@/components/user-menu";
import { openPaywall } from "@/lib/paywall";
import { creditsLine, planLine } from "@/lib/credits";
import { focusSignInNext } from "@/pages/discord/signed-out";
import { settingsLink } from "@/pages/settings/settings-page";

import { T, useI18n } from "@/i18n";

// Your initial, at the size of its avatar (`text-[36px]` on it).
const initial = "text-[0.42em] font-bold text-white";

/**
 * Your avatar at the bottom of the rail: who you're signed in as, while paid credits are on your credits ("Credits:
 * 1,240", your monthly plan, Buy credits: the paywall, and Credits and usage: Settings' Credits), Get free credits, then
 * Settings (everything else about the account: your email, what camelBot DMs you about, the language), the team's
 * dashboard for the team, and Sign out (POST /auth/logout). It opens beside the rail, from the avatar up.
 */
export function AccountMenu({ me }: { me: Me }) {
  const { t: translateMessage } = useMessageTranslation();
  const { locale } = useI18n();
  const signOut = useSignOut();
  const referrals = useReferrals(me.referrals === true).data;
  // Paid credits: what they hold (when it could be read) and their plan, then Buy credits.
  const credits = me.credits;
  const held = credits ? creditsLine(credits, locale) : null;
  const plan = credits ? planLine(credits, locale) : null;
  const avatar = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        ref={avatar}
        aria-label={translateMessage("{value1}: your account", { value1: me.name })}
        className="rounded-full transition-shadow hover:ring-2 hover:ring-input focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:ring-2 data-[state=open]:ring-input"
      >
        <UserAvatar me={me} className="size-9 text-[36px]" initialClassName={initial} />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="end" sideOffset={14} className="max-w-[min(320px,calc(100vw-100px))] min-w-[240px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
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
            {held || plan ? (
              <DropdownMenuLabel className="grid py-1.5 pr-2 pl-[34px] font-normal">
                {held ? <span className="text-dc-strong">{held}</span> : null}
                {plan ? <span className="text-xs text-muted-foreground">{plan}</span> : null}
              </DropdownMenuLabel>
            ) : null}
            <DropdownMenuItem onSelect={() => openPaywall("menu", avatar.current)} className="gap-2.5">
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
