import { ArrowUpRight, ChevronRight, Circle, CircleCheck } from "lucide-react";
import { useState } from "react";
import type { Bot } from "@/api";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { GREY } from "./actions";

/**
 * "Show it in Discord", on the Dashboard tab of a bot on its own Discord app that has a page: the three things its owner
 * switches on in the Developer Portal (no API can) before people can open the dashboard inside Discord, each marked done
 * from what the server can see (`bot.app.activity`). Once all three are done it is one line, "On in Discord", with a
 * toggle for the steps. Nothing for a bot on Camel's app, for an editor, or from an older server (no `activity`).
 * `onSecret`: the Settings tab, where the client secret goes in.
 */
export function ActivityCard({ bot, hasPage, owner, onSecret }: {
  bot: Pick<Bot, "app">; hasPage: boolean; owner: boolean; onSecret?: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const app = bot.app;
  const steps = app?.activity;
  if (!app || !steps || !owner || !hasPage) return null;
  const allDone = steps.on && steps.seen && steps.clientSecret;
  const portalUrl = `https://discord.com/developers/applications/${app.id}`;
  const toggle = <Button type="button" variant="ghost" size="sm" aria-expanded={open}
    className="gap-1.5 text-dc-subtle hover:bg-dc-tile hover:text-dc-strong dark:hover:bg-dc-tile max-sm:h-10" onClick={() => setOpen(!open)}>
    {open ? t("Hide steps") : t("Show steps")}
  </Button>;
  if (allDone && !open) return (
    <div className="flex min-h-14 items-center justify-between gap-3 rounded-xl border bg-card py-2 pr-2 pl-4">
      <h3 className="flex min-w-0 items-center gap-2 text-sm leading-5 font-semibold text-dc-strong">
        <CircleCheck aria-hidden className="size-[18px] flex-none text-dc-green-text" />
        <span className="truncate">{t("On in Discord")}</span>
      </h3>
      {toggle}
    </div>
  );
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      <div className="flex items-start justify-between gap-3 px-4 pt-4 pb-3">
        <div className="grid min-w-0 gap-1">
          <h3 className="text-base leading-5 font-semibold text-dc-strong">{t("Show it in Discord")}</h3>
          <p className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{t("People can open this bot's dashboard inside Discord, without a command. Your app needs three things first.")}</p>
        </div>
        {allDone ? <div className="-mt-1.5 -mr-2 flex-none">{toggle}</div> : null}
      </div>
      <ol className="border-t [&>li+li]:border-t">
        <Step done={steps.on} title={t("Turn on Activities")}>
          {t("In the Discord Developer Portal, open your app, then Activities → Settings, and turn on Enable Activities. Tick iOS and Android too.")}
        </Step>
        <Step done={steps.seen} title={t("Point it at camelBots")}
          after={steps.seen ? null : t("This ticks once someone opens it in Discord.")}>
          {t("In Activities → URL Mappings, set the root mapping (/) to bots.camelai.com/activity. In OAuth2 → Redirects, add https://127.0.0.1.")}
        </Step>
        <Step done={steps.clientSecret} title={t("Give camelBots your app's client secret")} onPress={steps.clientSecret ? undefined : onSecret}>
          {t("It lets people sign in to the screen.")}
        </Step>
      </ol>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-4 py-3">
        <p className="min-w-0 flex-[1_1_240px] text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {t("Until Discord verifies your app, only you, your app's team and up to 50 testers can open it, and only in servers under 25 members. To open it for everyone, verify the app in the portal's App Verification tab. Discord checks the app owner's ID.")}
        </p>
        <Button asChild variant="grey" size="sm" className={`${GREY} gap-1 max-sm:h-10 max-sm:w-full`}>
          <a href={portalUrl} target="_blank" rel="noreferrer">{t("Open your app in the Developer Portal")}<ArrowUpRight aria-hidden className="size-3.5 text-dc-subtle" /></a>
        </Button>
      </div>
    </div>
  );
}

/** One step: a done or to-do mark, its title and words; `onPress` makes the whole row a button (to where it is done). */
function Step({ done, title, after, onPress, children }: { done: boolean; title: string; after?: string | null; onPress?: () => void; children: string }) {
  const { t } = useI18n();
  const body = <>
    {done ? <CircleCheck aria-hidden className="mt-0.5 size-[18px] justify-self-center text-dc-green-text" />
      : <Circle aria-hidden className="mt-0.5 size-[18px] justify-self-center text-muted-foreground" />}
    <span className="grid gap-0.5">
      <span className="text-sm leading-5 font-medium text-dc-strong">
        {title}<span className="sr-only"> ({done ? t("Done") : t("To do")})</span>
      </span>
      <span className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{children}</span>
      {after ? <span className="text-xs leading-4 text-pretty text-muted-foreground">{after}</span> : null}
    </span>
    {onPress ? <ChevronRight aria-hidden className="size-4 self-center text-dc-subtle" /> : null}
  </>;
  const layout = `grid items-start gap-x-3 px-4 py-3 text-left ${onPress ? "grid-cols-[20px_minmax(0,1fr)_16px]" : "grid-cols-[20px_minmax(0,1fr)]"}`;
  return <li>{onPress
    ? <button type="button" onClick={onPress} className={`${layout} w-full min-h-14 outline-none transition-colors hover:bg-white/4 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset`}>{body}</button>
    : <div className={layout}>{body}</div>}</li>;
}
