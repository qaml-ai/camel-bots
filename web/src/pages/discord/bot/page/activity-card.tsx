import { ArrowUpRight, Check, ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { Bot } from "@/api";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { LinkField } from "../invite-link";
import { GREY } from "./actions";

/** What Discord's URL Mappings take for the root mapping's Target: our host and path, with no scheme. */
const MAPPING_TARGET = "bots.camelai.com/activity";
/** The OAuth2 redirect Discord asks an app with Activities to have. The shell never uses it. */
const REDIRECT = "https://127.0.0.1";

/**
 * "Show {bot}'s dashboard in Discord", on the Dashboard tab of a bot on its own Discord app that has a page: the three
 * things its owner switches on in the Developer Portal (no API can) before people can open the dashboard inside
 * Discord, numbered, each ticked from what the server can see (`bot.app.activity`). Once all three are done it folds
 * to "Opens in Discord" with a toggle for the steps. Nothing for a bot on Camel's app, for an editor, or from an older
 * server (no `activity`). `onSecret`: the Settings tab, where the client secret goes in.
 */
export function ActivityCard({ bot, hasPage, owner, onSecret }: {
  bot: Pick<Bot, "app" | "name">; hasPage: boolean; owner: boolean; onSecret?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const app = bot.app;
  const steps = app?.activity;
  if (!app || !steps || !owner || !hasPage) return null;
  const allDone = steps.on && steps.seen && steps.clientSecret;
  const folded = allDone && !open;
  const portalUrl = `https://discord.com/developers/applications/${app.id}`;
  const toggle = allDone ? <Button type="button" variant="ghost" size="sm" aria-expanded={open}
    className="-my-1 -mr-2 gap-1.5 text-dc-subtle hover:bg-dc-tile hover:text-dc-strong dark:hover:bg-dc-tile max-sm:h-10" onClick={() => setOpen(!open)}>
    {open ? t("Hide steps") : t("Show steps")}
  </Button> : null;
  // While steps show: the portal, beside the title on a computer, full width under the intro on a phone.
  const portal = folded ? null : <Button asChild variant="grey" size="sm" className={cn(GREY, "gap-1 max-sm:h-10 max-sm:w-full")}>
    <a href={portalUrl} target="_blank" rel="noreferrer">{t("Open Developer Portal")}<ArrowUpRight aria-hidden className="size-3.5 text-dc-subtle" /></a>
  </Button>;
  const done = t("People open it from the App Launcher, or from a button your bot posts.");
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      {/* The title row holds the title and its buttons; the intro runs full width under it, so nothing squeezes it. */}
      <div className={cn("grid items-center gap-x-3 gap-y-1 px-4 pt-4", folded ? "grid-cols-[minmax(0,1fr)_auto] pb-4" : "grid-cols-[minmax(0,1fr)_auto] pb-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]")}>
        <h3 className="col-start-1 row-start-1 flex min-w-0 items-center gap-2 text-base leading-5 font-semibold text-pretty text-dc-strong">
          {folded ? <DoneMark /> : null}
          <span className="min-w-0">{folded ? t("Opens in Discord") : t("Show {bot}'s dashboard in Discord", { bot: bot.name })}</span>
        </h3>
        {toggle ? <div className="col-start-2 row-start-1 justify-self-end">{toggle}</div> : null}
        {portal ? <div className={cn("col-span-full row-start-3 mt-2 sm:row-start-1 sm:mt-0 sm:justify-self-end", toggle ? "sm:col-span-1 sm:col-start-3" : "sm:col-span-1 sm:col-start-2")}>{portal}</div> : null}
        <p className="col-span-full row-start-2 text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {allDone ? done : t("People can open this bot's dashboard inside Discord, without a command. Your app needs three things first.")}
        </p>
      </div>
      {folded ? null : <>
        <ol className="border-t [&>li+li]:border-t">
          <Step n={1} done={steps.on} title={t("Turn on Activities")}>
            <Words>{t("In your app, open Activities → Settings and turn on “Enable Activities”. Check iOS and Android too.")}</Words>
          </Step>
          <Step n={2} done={steps.seen} title={t("Point it at camelBots")}>
            <Words>{t("In Activities → URL Mappings, paste this as the root mapping's Target:")}</Words>
            <Value value={MAPPING_TARGET} />
            <Words>{t("In OAuth2 → Redirects, add this. Discord needs one, and this one is fine.")}</Words>
            <Value value={REDIRECT} />
            {steps.seen ? null : <span className="mt-1 text-xs leading-4 text-pretty text-muted-foreground">{t("To check it, open your app from Discord's App Launcher in a small server. This ticks once it opens.")}</span>}
          </Step>
          <Step n={3} done={steps.clientSecret} title={t("Give camelBots your app's client secret")} onPress={steps.clientSecret ? undefined : onSecret}>
            <Words>{t("camelBots needs it to know who opened the screen. It's on the OAuth2 page.")}</Words>
          </Step>
        </ol>
        <p className="border-t px-4 py-3 text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {t("Until Discord verifies your app, it opens only for you, your team and up to 50 testers, in servers under 25 members. To open it for everyone, verify it in the portal's App Verification tab. Discord asks the owner to prove who they are.")}
        </p>
      </>}
    </div>
  );
}

/** Done: a green disc with a check. */
const DoneMark = () => <span aria-hidden className="grid size-5 flex-none place-items-center rounded-full bg-dc-green text-white"><Check className="size-3.5" strokeWidth={3} /></span>;

const Words = ({ children }: { children: string }) => <span className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{children}</span>;

/** A value to paste in the portal, on its own line, with Copy as the app's other link fields have it. */
function Value({ value }: { value: string }) {
  const { t } = useI18n();
  return <div className="mt-0.5 mb-1.5 max-w-[480px]"><LinkField url={value} label={value} keepScheme copyText={t("Copy")} copyLabel={t("Copy {value}", { value })} /></div>;
}

/**
 * One step: its number while to do, a check once done, its title and what to do. `onPress` makes the whole row a
 * button (to where it is done).
 */
function Step({ n, done, title, onPress, children }: { n: number; done: boolean; title: string; onPress?: () => void; children: ReactNode }) {
  const { t } = useI18n();
  const body = <>
    {done ? <DoneMark />
      : <span aria-hidden className="grid size-5 flex-none place-items-center rounded-full bg-dc-tile text-xs leading-none font-semibold text-dc-strong">{n}</span>}
    <span className="grid min-w-0 gap-1">
      <span className="text-sm leading-5 font-medium text-dc-strong">
        {title}<span className="sr-only"> ({done ? t("Done") : t("To do")})</span>
      </span>
      {children}
    </span>
    {onPress ? <ChevronRight aria-hidden className="size-4 self-center text-dc-subtle" /> : null}
  </>;
  const layout = `grid items-start gap-x-3 px-4 py-3 text-left ${onPress ? "grid-cols-[20px_minmax(0,1fr)_16px]" : "grid-cols-[20px_minmax(0,1fr)]"}`;
  return <li>{onPress
    ? <button type="button" onClick={onPress} className={`${layout} w-full min-h-14 outline-none transition-colors hover:bg-white/4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset`}>{body}</button>
    : <div className={layout}>{body}</div>}</li>;
}
