import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import { Check, ChevronRight, Clock, Image as ImageIcon, Lock, MessageCircle, ShieldAlert, Sparkles, SquareSlash, Zap, type LucideIcon } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Me } from "@/api";
import { useCamelBot } from "@/api/queries";
import { PlanBadge, useOwnAppPlanLine } from "@/components/discord/own-app-plan";
import { PICTURE_COLORS, type AppChoice, type KindInfo } from "@/lib/create-flow";
import { openOwnAppPaywall } from "@/lib/own-app-room";
import { cn } from "@/lib/utils";
import type { TierLimitCounts } from "@shared/tier-limit-words";
import { CompareDialog } from "./compare-dialog";
import { Pill } from "./discord-bits";
import { SceneCarousel } from "./scene-carousel";
import type { Look } from "./scenes";
import { StepHead } from "./step-head";

import {T, useI18n} from "@/i18n";

/**
 * Step 2, "Choose your bot's Discord app": Camel's app (recommended) or the bot's own app. Each card has a one-line
 * headline, three facts in the same order with the same icons (picture, commands, DMs) so they compare row by row, and
 * a box at the bottom with its catch: Camel's app's safety limits (docs/operations/camel-app-rules.md), or your own
 * app's five minutes of setup (connected: its name). Then "See every difference" and one preview showing only the
 * picked option. From 1100 px the cards (with Back and Continue, `nav`) sit on the left and the preview on the right;
 * narrower, the cards come first, then the preview.
 * On Camel's app the examples show the bot with its look (on by default): its name and its emoji as its picture.
 * When the person's plan has no room for another own app (`limit`, lib/own-app-room.ts), your own app shows the plan it
 * comes with, and choosing it (here or in the comparison) opens the paywall instead of the setup.
 */
export function AppStep({ app, onApp, name, appName, look, emoji, connected, kind, me, nav, limit = null }: {
  app: AppChoice;
  onApp: (app: AppChoice) => void;
  /** The suggested name, cleaned as a command (`mochi`), and its own app's name (`Mochi`) and look. */
  name: string;
  appName: string;
  look: Look;
  /** Its picture: on Camel's app, its look in its servers is this emoji on its colour, as Create draws it. */
  emoji: string;
  /** The connected app's name in Discord. The draft name can still change before Create. */
  connected: string | null;
  kind: KindInfo;
  me: Me;
  nav: ReactNode;
  /** The refusal connecting another own app would meet, or null when there's room. */
  limit?: TierLimitCounts | null;
}) {
  const { t } = useI18n();
  const [comparing, setComparing] = useState(false);
  const camelLook: Look = { emoji, color: PICTURE_COLORS[emoji] ?? "#5865f2" };
  const camel = useCamelBot();
  const choose = (next: AppChoice) => {
    if (next === "own" && limit) openOwnAppPaywall(limit, "create_flow");
    else onApp(next);
  };
  return (
    <>
      <StepHead title={t("Choose your bot's Discord app")} focus><T source={"An app is your bot's account in Discord. Use ours, or make your own. You can switch later."} /></StepHead>
      <div className="grid gap-3 min-[1100px]:grid-cols-[440px_minmax(0,480px)] min-[1100px]:gap-9">
        <div className="grid content-start gap-2">
          <AppCards app={app} onApp={choose} name={name} appName={appName} camelName={camel.name} command={kind.command.name} connected={connected} limit={limit} className="min-[1100px]:grid-cols-1" />
          {/* Right under the cards, so the button bar never covers it. It opens the comparison, which gives focus back to it. */}
          <CompareDialog
            open={comparing}
            onOpenChange={setComparing}
            app={app}
            onChoose={choose}
            who={{ name, appName, look, camelLook, camel }}
            kind={kind}
            trigger={
              <button type="button" className="mb-1 inline-flex items-center gap-0.5 justify-self-start rounded text-[13.5px] font-medium text-dc-link hover:underline">
                <T source={"See every difference"} /> <ChevronRight aria-hidden className="size-3.5" />
              </button>
            }
          />
          <div data-slot="app-nav" className="hidden items-center justify-between gap-3 min-[1100px]:flex">
            {nav}
          </div>
        </div>
        <SceneCarousel app={app} name={name} appName={appName} look={look} camelLook={camelLook} camel={camel} kind={kind} me={me} />
      </div>
    </>
  );
}

/** One fact on a card: its topic's icon, then the words. Both cards use the same three topics in the same order. */
function Fact({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <span role="listitem" className="flex items-start gap-2">
      <Icon aria-hidden className="mt-[3px] size-3.5 flex-none text-muted-foreground" />
      <span className="min-w-0">{children}</span>
    </span>
  );
}

/** The catch, in a darker box at the bottom of the card: a small heading with its icon, then what it means. */
function Catch({ icon: Icon, title, tone, children }: { icon: LucideIcon; title: ReactNode; tone: "limit" | "time" | "done" | "plus" | "pro"; children?: ReactNode }) {
  const iconTone = { limit: "text-warning", time: "text-muted-foreground", done: "", plus: "text-dc-blurple-text", pro: "text-gold" }[tone];
  return (
    <span data-slot="app-catch" className="mt-0.5 grid gap-px rounded-lg bg-dc-window px-2.5 py-1.5">
      <span className={cn("flex items-center gap-1.5 text-[13px] font-semibold text-dc-strong", tone === "done" && "text-dc-green-text")}>
        <Icon aria-hidden className={cn("size-3.5 flex-none", iconTone)} />
        {title}
      </span>
      {children}
    </span>
  );
}

/**
 * The two choices, as radio cards. With no room for another own app (`limit`), Camel's app says it's free, and your own
 * app has the plan's badge and says it comes with that plan, where its setup time was.
 */
export function AppCards({ app, onApp, name, appName, camelName, command, connected, limit = null, className }: {
  app: AppChoice;
  onApp: (app: AppChoice) => void;
  /** The bot's name as a command (`mochi`), its own app's name (`Mochi`), and Camel's app's own name (`camelBot`). */
  name: string;
  appName: string;
  camelName: string;
  command: string;
  /** The name of your own app when it's connected already. */
  connected: string | null;
  /** The refusal connecting another own app would meet, or null when there's room. */
  limit?: TierLimitCounts | null;
  className?: string;
}) {
  const { t } = useI18n();
  const planLine = useOwnAppPlanLine();
  const plan = limit?.upgradeTier ?? null;
  const options: Array<{ kind: AppChoice; title: string; recommended?: boolean; badge?: ReactNode; headline: string; facts: ReactNode[]; catch: ReactNode }> = [
    {
      kind: "camel",
      title: t("Camel's app"),
      recommended: true,
      headline: limit ? t("Free and ready now.") : t("Ready now. Nothing to set up."),
      facts: [
        <Fact key="look" icon={ImageIcon}><T source={"Its own name and picture in your servers"} /></Fact>,
        <Fact key="commands" icon={SquareSlash}><T source={"Commands look like"} /> <Pill>{`/${name} ${command}`}</Pill></Fact>,
        <Fact key="dms" icon={MessageCircle}>{t("Shows as {name} in DMs", { name: camelName })}</Fact>,
      ],
      // Camel's app's limits (docs/operations/camel-app-rules.md): the ones a bot is most likely to meet, as what they mean.
      catch: (
        <Catch icon={ShieldAlert} title={<T source={"Safety limits"} />} tone="limit">
          {/* Spans with list roles: a label (the radio card) takes only phrasing content. */}
          <span role="list" data-slot="camel-limits" className="grid list-disc pl-3.5 text-[13px] leading-[1.45] text-muted-foreground marker:text-warning">
            <span role="listitem" className="list-item"><T source={"No welcome DMs. Only DMs you, server owners and people who use it."} /></span>
            <span role="listitem" className="list-item">{t("Up to {kicks} kicks or bans an hour", { kicks: CAMEL_APP_RULES.kickBanPerHour })}</span>
          </span>
        </Catch>
      ),
    },
    {
      kind: "own",
      title: t("Your own app"),
      badge: plan ? <PlanBadge tier={plan} /> : null,
      headline: t("Fully yours, with no extra limits."),
      facts: [
        <Fact key="look" icon={ImageIcon}><T source={"Its own name and picture everywhere"} /></Fact>,
        <Fact key="commands" icon={SquareSlash}><T source={"Commands look like"} /> <Pill>/{command}</Pill></Fact>,
        <Fact key="dms" icon={MessageCircle}>{t("Shows as {name} in DMs", { name: appName })}</Fact>,
      ],
      catch: connected ? (
        <Catch icon={Check} title={t("Connected: {name}", { name: connected })} tone="done" />
      ) : limit ? (
        <Catch icon={plan === "pro" ? Sparkles : plan ? Zap : Lock} title={planLine(limit)} tone={plan ?? "limit"}>
          <span className="text-[13px] text-muted-foreground"><T source={"Start free on Camel's app. You can switch later."} /></span>
        </Catch>
      ) : (
        <Catch icon={Clock} title={<T source={"About 5 minutes to set up"} />} tone="time">
          <span className="text-[13px] text-muted-foreground"><T source={"We walk you through it on Discord's site."} /></span>
        </Catch>
      ),
    },
  ];
  return (
    <div role="radiogroup" aria-label={t("Your bot's Discord app")} className={cn("grid grid-cols-2 gap-3 max-md:grid-cols-1 max-md:gap-2.5", className)}>
      {options.map((option) => {
        const on = app === option.kind;
        return (
          <label
            key={option.kind}
            className={cn(
              "flex cursor-pointer items-start gap-3 rounded-xl border border-input bg-card px-4 py-2.5 transition-[border-color,box-shadow,background-color] duration-150 hover:border-[#4a4b53] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-3 has-[:focus-visible]:outline-ring max-md:px-3.5",
              on && "border-brand bg-[color-mix(in_srgb,var(--brand)_8%,var(--card))] shadow-[0_0_0_1px_var(--brand)] hover:border-brand",
            )}
          >
            {/* The app's own radio (dc-radio); the card's ring is the keyboard's, so the radio shows none of its own. */}
            <input type="radio" name="show-up" value={option.kind} className="dc-radio mt-px focus-visible:outline-none" checked={on} onChange={() => onApp(option.kind)} />
            <span className="grid min-w-0 flex-1 gap-1">
              <span className="grid">
                <span className="flex flex-wrap items-center gap-2 text-[15px] text-dc-strong">
                  <strong className="font-semibold">{option.title}</strong>
                  {option.recommended ? <span className="rounded-full bg-success/18 px-[7px] py-px text-[11.5px] font-bold whitespace-nowrap text-dc-green-text"><T source={"Recommended"} /></span> : null}
                  {option.badge}
                </span>
                <span className="text-[14px] font-medium text-foreground">{option.headline}</span>
              </span>
              <span role="list" className="grid text-[13.5px] leading-[1.45] text-muted-foreground">{option.facts}</span>
              {option.catch}
            </span>
          </label>
        );
      })}
    </div>
  );
}
