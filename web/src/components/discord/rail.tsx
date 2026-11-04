import { Link, useMatchRoute } from "@tanstack/react-router";
import { CircleHelp, Gift, Plus, RotateCw } from "lucide-react";
import { lazy, Suspense, useState, type FocusEvent, type ReactElement } from "react";
import { usePaywall } from "@/lib/paywall";

import type { Bot, Me } from "@/api";
import { useAppGuilds, useBots } from "@/api/queries";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { railBot, type RailBot } from "@/lib/rail";
import type { StatusDot } from "@/lib/status";
import { cn } from "@/lib/utils";
import { AccountMenu } from "./account-menu";
import { BotPicture } from "./bot-picture";
import { CamelMark } from "./camel-mark";
import { useGetHelp } from "./use-get-help";
import { useI18n } from "@/i18n";
import { useSelectedTeam, useTeams } from "@/api/team-queries";
import { TeamSwitcher } from "./team-switcher";

// Its code loads when it first opens.
const PaywallDialog = lazy(() => import("./paywall-dialog").then(module => ({ default: module.PaywallDialog })));

// An icon's page is open at exactly its address, whatever the query string says (?installed=1): for
// its link's own aria-current, and for its pill.
const exact = { exact: true, includeSearch: false } as const;
const onPage = { includeSearch: false } as const;

// A round icon that rounds off into a square on hover and while its page is open, as in Discord's server list.
const icon =
  "grid size-11 place-items-center overflow-hidden rounded-full bg-muted text-foreground transition-[border-radius,background-color,color] duration-150 group-hover/item:rounded-[14px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/**
 * The one side nav (docs/discord-ui.md): camel-builder at the top, your bots, + for a new bot, and at the bottom Get
 * help above your avatar (the account menu). Only the middle scrolls.
 */
export function Rail({ me, className }: { me: Me; className?: string }) {
  const { t } = useI18n();
  const bots = useBots();
  const selectedTeam = useSelectedTeam();
  const teams = useTeams();
  const activeTeam = teams.data?.some(team => team.id === selectedTeam) ? selectedTeam : null;
  const match = useMatchRoute();
  const home = !!match({ to: "/", ...onPage });
  const making = !!match({ to: "/new", ...onPage });
  // Get help starts on the bot whose page is open.
  const onBot = match({ to: "/bots/$botId", ...onPage });
  return (
    <nav aria-label={t("camel-builder and your bots")} className={cn("flex w-[72px] flex-none flex-col bg-background", className)}>
      <div className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto py-3 [scrollbar-width:none]">
        <TeamSwitcher />
        <RailItem tip="camel-builder" sub="Make and change your bots" active={home}>
          <Link
            to="/"
            activeOptions={exact}
            aria-label={t("camel-builder, make and change your bots")}
            className={cn(icon, home ? "rounded-[14px] bg-white text-black" : "text-white group-hover/item:bg-white group-hover/item:text-black")}
          >
            <CamelMark className="size-7" />
          </Link>
        </RailItem>
        <div aria-hidden className="h-0.5 w-8 flex-none rounded-full bg-input" />
        {bots.isPending ? <div aria-hidden className="size-11 flex-none animate-pulse rounded-full bg-muted" /> : null}
        {bots.isError ? (
          <RailItem tip="Your bots didn't load" sub="Click to try again" active={false}>
            <button type="button" aria-label={t("Your bots didn't load. Try again")} onClick={() => void bots.refetch()} className={cn(icon, "text-warning group-hover/item:bg-secondary")}>
              <RotateCw aria-hidden className={cn("size-5", bots.isFetching && "animate-spin")} />
            </button>
          </RailItem>
        ) : null}
        {bots.data?.filter(bot => (bot.teamId ?? null) === activeTeam).map((bot) => <BotItem key={bot.id} bot={bot} active={!!match({ to: "/bots/$botId", params: { botId: bot.id }, ...onPage })} />)}
        <RailItem tip="Make a new bot" active={making}>
          <Link
            to="/new"
            activeOptions={exact}
            aria-label={t("Make a new bot")}
            className={cn(icon, making ? "rounded-[14px] bg-success text-white" : "text-success group-hover/item:bg-success group-hover/item:text-white")}
          >
            <Plus className="size-[22px]" />
          </Link>
        </RailItem>
      </div>
      <div className="flex flex-none flex-col items-center gap-2 pt-2.5 pb-3.5">
        {me.referrals === true || me.rewards === true ? (
          <RailItem tip="Get free credits" sub="Invite friends, share your bots" active={!!match({ to: "/free-credits", ...onPage })}>
            <Link to="/free-credits" aria-label={t("Get free credits")} className={cn(icon, "text-brand group-hover/item:bg-brand group-hover/item:text-white")}>
              <Gift aria-hidden className="size-[22px]" />
            </Link>
          </RailItem>
        ) : null}
        <GetHelp botId={onBot ? onBot.botId : null} />
        <AccountMenu me={me} />
      </div>
      <PaywallHost />
    </nav>
  );
}

/** The paywall, beside the rail: also Settings' (over the page, the rail under it). Its code loads when it first opens. */
function PaywallHost() {
  const { trigger } = usePaywall();
  const [opened, setOpened] = useState(false);
  if (trigger && !opened) setOpened(true);
  return opened ? <Suspense fallback={null}><PaywallDialog /></Suspense> : null;
}

/** Get help: a ? that turns blurple on hover, opening the modal about the bot whose page is open (if any). */
function GetHelp({ botId }: { botId: string | null }) {
  const { t } = useI18n();
  const help = useGetHelp(botId);
  return (
    <>
      <RailItem tip="Get help" active={false}>
        <button
          {...help.trigger}
          type="button"
          aria-label={t("Get help")}
          className={cn(icon, "text-muted-foreground group-hover/item:bg-brand group-hover/item:text-white", help.open && "rounded-[14px] bg-brand text-white")}
        >
          <CircleHelp aria-hidden className="size-[22px]" />
        </button>
      </RailItem>
      {help.dialog}
    </>
  );
}

function BotItem({ bot: full, active }: { bot: Bot; active: boolean }) {
  // A live bot on its own app: the servers that app is in (one ask per such bot, shared with its page), so it says
  // what its page says when the app isn't in one of its servers.
  const asks = full.app?.status === "ready" && full.status !== "paused" && full.status !== "draft" && full.bindings.length > 0;
  const servers = useAppGuilds(asks ? full.app!.id : null).data?.map((guild) => guild.id);
  const bot: RailBot = railBot(full, servers);
  return (
    <RailItem tip={bot.name} sub={bot.status} active={active} dot={bot.dot}>
      <Link to="/bots/$botId" params={{ botId: bot.id }} activeOptions={exact} aria-label={bot.label} className={cn(icon, active && "rounded-[14px]")}>
        <BotPicture picture={bot.picture} emoji={bot.emoji} color={bot.color} className="size-full rounded-none bg-transparent" />
      </Link>
    </RailItem>
  );
}

// Tooltips show on mouse hover and on keyboard focus, never after a tap: a tap focuses the link too (after the pointer
// is up, so the tooltip's own check misses it), and on a phone that would leave the tooltip on screen.
export const keyboardOnly = (event: FocusEvent<HTMLElement>) => {
  if (!(event.target as HTMLElement).matches(":focus-visible")) event.preventDefault();
};

/** One rail icon: the pill on its left edge (short on hover, tall while its page is open), its tooltip and status dot. */
function RailItem({ tip, sub, active, dot, children }: { tip: string; sub?: string; active: boolean; dot?: StatusDot | null; children: ReactElement }) {
  return (
    <div data-slot="rail-item" className="group/item relative flex w-[72px] flex-none justify-center">
      <span
        data-slot="rail-pill"
        aria-hidden
        className={cn(
          "absolute top-1/2 left-0 w-1 -translate-y-1/2 rounded-r-[4px] bg-dc-strong transition-all duration-150",
          active ? "h-10 scale-100" : "h-2 scale-0 group-hover/item:h-5 group-hover/item:scale-100",
        )}
      />
      <Tooltip delayDuration={0} disableHoverableContent>
        <TooltipTrigger asChild onFocus={keyboardOnly}>
          {/* The trigger is this wrapper, not the link, so the tooltip doesn't describe the link: its label already
              says the same, and screen readers would say it twice. */}
          <span className="inline-flex rounded-full">{children}</span>
        </TooltipTrigger>
        <TooltipContent
          side="right"
          sideOffset={18}
          arrow={false}
          className="flex flex-col rounded-md border border-input bg-popover px-3 py-[7px] text-sm font-semibold whitespace-nowrap text-dc-strong shadow-[0_8px_24px_rgb(0_0_0/0.5)]"
        >
          {tip}
          {sub ? <span className="text-xs font-normal text-muted-foreground">{sub}</span> : null}
        </TooltipContent>
      </Tooltip>
      {dot ? (
        <span
          data-slot="status-dot"
          data-dot={dot}
          aria-hidden
          className={cn("pointer-events-none absolute right-2.5 -bottom-[3px] size-3.5 rounded-full border-[3px] border-background", dot === "green" ? "bg-success" : "bg-warning")}
        />
      ) : null}
    </div>
  );
}
