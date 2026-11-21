import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import { Check, ChevronDown, Clock, ShieldAlert } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CamelBotProfile } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { AppChoice, KindInfo } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { AppTag, clock, Pill } from "./discord-bits";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { BotFace, type Look } from "./scenes";

import { T, useI18n } from "@/i18n";

interface Who {
  /** The command name (`mochi`), and its own app's name (`Mochi`) and look. */
  name: string;
  appName: string;
  look: Look;
  /** Its look on Camel's app: in its servers, camelBot takes on its name and this picture. */
  camelLook: Look;
  /** camelBot, Camel's app's own Discord user (what DMs and Discord's add screen show). */
  camel: CamelBotProfile;
}

/** How it shows in a server: its look on Camel's app, or its own app. */
const face = (own: boolean, who: Who, size: number) => <BotFace look={own ? who.look : who.camelLook} size={size} />;
/** The app itself, as DMs and Discord's add screen show it: camelBot, or its own app. */
const appFace = (own: boolean, who: Who, size: number) => (own ? <BotFace look={who.look} size={size} /> : <CamelBotFace camel={who.camel} size={size} />);

/** Who's talking in a server: picture, name, APP and the time. */
function MiniAuthor({ own, who }: { own: boolean; who: Who }) {
  const { locale } = useI18n();
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-dc-strong">
      {face(own, who, 24)}
      <strong className="font-semibold">{own ? who.appName : who.name}</strong>
      <AppTag />
      <span className="text-xs text-muted-foreground">{clock(locale)}</span>
    </span>
  );
}

/** The app as a member row, as in DMs or Discord's add screen. */
function MiniRow({ own, who }: { own: boolean; who: Who }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-foreground">
      {appFace(own, who, 24)}
      <span>{own ? who.appName : who.camel.name}</span>
      <AppTag />
    </span>
  );
}

/** A small chip with an icon: "Ready now", "About 5 minutes". */
const Chip = ({ children, done }: { children: ReactNode; done?: boolean }) => (
  <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[12.5px] [&_svg]:size-3.5", done ? "bg-success/18 text-dc-green-text" : "bg-secondary text-foreground")}>{children}</span>
);

const Text = ({ children }: { children: ReactNode }) => <span className="inline-flex flex-wrap items-center gap-1.5 text-dc-strong">{children}</span>;

/**
 * A row's label, and for each option a small Discord-style example (null: nothing to show) and one short sentence.
 * `short`: both sentences are a few words, so phones keep the two options side by side.
 */
interface Row {
  label: string;
  camel: [ReactNode, string];
  own: [ReactNode, string];
  short?: boolean;
}

/** A group of rows under one heading; `note` says why the group exists. */
export interface Group {
  label: string;
  icon?: ReactNode;
  note?: string;
  rows: Row[];
}

/**
 * Every group, in order: getting started and Camel's app's safety limits show at first, how it shows up and how people
 * use it under "More differences". Camel's app's numbers come from src/shared/camel-app-rules.ts, which the server
 * enforces (docs/operations/camel-app-rules.md).
 */
export function compareGroups(who: Who, kind: KindInfo): Group[] {
  const { name, appName } = who;
  const command = kind.command.name;
  const camelBot = who.camel.name;
  const rules = CAMEL_APP_RULES;
  const dms = (own: boolean) => (
    <span className="grid gap-1">
      <span className="text-[11px] font-bold text-muted-foreground uppercase"><T source={"Direct Messages"} /></span>
      <MiniRow own={own} who={who} />
    </span>
  );
  return [
    {
      label: "Getting started",
      rows: [
        {
          label: "Setting it up",
          camel: [<Chip done><Check /> <T source={"Ready now"} /></Chip>, "Nothing to set up."],
          own: [<Chip><Clock /> <T source={"About 5 minutes"} /></Chip>, "You make it on Discord's site and copy one code back here. We walk you through it."],
        },
      ],
    },
    {
      label: "Safety limits",
      icon: <ShieldAlert aria-hidden className="size-3.5 text-warning" />,
      note: translateText("Every bot on Camel's app shares {camelBot}, so one spammy bot could get them all blocked by Discord. These limits stop that. If Discord ever blocks {camelBot}'s DMs, DMs pause for every Camel bot until we fix it. Your own app has none of these limits.", { camelBot }),
      rows: [
        {
          label: "Who it can DM",
          camel: [null, translateText("You, the server's owner, and people who used it in the last {days} days. No welcome DMs. Using it means a command, a button or form, an @mention, a reply, a reaction or a DM to it. Starting a message with its name doesn't count.", { days: rules.dmUsedWithinDays })],
          own: [null, "Anyone in its servers"],
        },
        {
          label: "How many DMs",
          camel: [null, translateText("{perHour} an hour, {perDay} a day. All your bots together: {ownerHour} an hour, {ownerDay} a day. All Camel bots together: {allHour} an hour. DMs to you, and replies in DMs people start, don't count.", { perHour: rules.dmPerHour, perDay: rules.dmPerDay, ownerHour: rules.ownerDmPerHour, ownerDay: rules.ownerDmPerDay, allHour: rules.allDmsPerHour })],
          own: [null, "No extra limit"],
        },
        { label: "Server invites in DMs", camel: [null, "Only in DMs to you. Post them in a channel instead."], own: [null, "Allowed"], short: true },
        {
          label: "Kicks and bans",
          camel: [null, translateText("Up to {perHour} an hour and {perDay} a day, across all its servers", { perHour: rules.kickBanPerHour, perDay: rules.kickBanPerDay })],
          own: [null, "No extra limit"],
          short: true,
        },
      ],
    },
    {
      label: "How it shows up",
      rows: [
        {
          label: "Name and picture",
          camel: [<MiniAuthor own={false} who={who} />, "Its own in your servers. Where another Camel bot with its own name and picture got there first, its profile and command replies show that bot's. Its messages still show its own."],
          own: [<MiniAuthor own who={who} />, "Its own, everywhere."],
        },
        {
          label: "In DMs",
          camel: [dms(false), translateText("DMs show {camelBot}, with your bot's name on each message.", { camelBot })],
          own: [dms(true), translateText("People DM {appName} directly.", { appName })],
        },
        {
          label: "Adding it to a server",
          camel: [<Text><MiniRow own={false} who={who} /> <Pill>#{kind.channel}</Pill></Text>, translateText("Discord's add screen shows {camelBot}.", { camelBot })],
          own: [<Text><MiniRow own who={who} /> <Pill>#{kind.channel}</Pill></Text>, translateText("Discord's add screen shows {appName}.", { appName })],
        },
      ],
    },
    {
      label: "How people use it",
      rows: [
        {
          label: "Commands",
          camel: [<Pill>{`/${name} ${command}`}</Pill>, "They start with its name, so Camel bots can share a server."],
          own: [<Pill>/{command}</Pill>, "Just the command, like any Discord bot."],
        },
        {
          label: "Talking to it",
          camel: [<Text><span className="rounded shadow-[0_0_0_2px_rgb(88_101_242/0.7)]">{name},</span> {command}</Text>, "People start a message with its name."],
          own: [<Text><Pill>@{appName}</Pill> {command}</Text>, "People @mention it."],
        },
        {
          label: "Voice calls",
          camel: [<Text><Pill>/{name} <T source={"join"} /></Pill></Text>, "One Camel bot at a time can be in a server's voice calls."],
          own: [<Text><Pill><T source={"/join"} /></Pill></Text>, "It has its own voice connection."],
        },
        {
          label: "Letting others add it",
          camel: [null, "Turn on its link in its Settings, then share it. It can't be listed in Discord's App Directory."],
          own: [null, "Share its link. You can also apply to list it in Discord's App Directory."],
        },
      ],
    },
  ];
}

/** How many groups show before "More differences". */
const FIRST = 2;

const OPTIONS: Array<[AppChoice, string]> = [
  ["camel", "Camel's app"],
  ["own", "Your own app"],
];
/** The label column, then one column per option; one column on phones (two for short rows). */
const GRID = "grid grid-cols-[150px_minmax(0,1fr)_minmax(0,1fr)] gap-5 px-1 max-md:grid-cols-1 max-md:gap-2.5";

/**
 * "See every difference": getting started and Camel's app's safety limits first, how it shows up and how people use it
 * one click away. Each row has a plain label, and for each option a small Discord-style example where there's
 * something to see, and one short sentence. The column headers stick while it scrolls.
 * Choosing an option picks it on step 2 and closes the dialog.
 */
export function CompareDialog({ open, onOpenChange, app, onChoose, who, kind, trigger }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  app: AppChoice;
  onChoose: (app: AppChoice) => void;
  who: Who;
  kind: KindInfo;
  /** The button that opens it, and gets focus back when it closes. */
  trigger: ReactNode;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const [more, setMore] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  // "More differences" moves focus to the first group it shows.
  const next = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (more) next.current?.focus();
  }, [more]);
  const all = compareGroups(who, kind);
  const shown = more ? all : all.slice(0, FIRST);
  const hidden = all.slice(FIRST).reduce((count, group) => count + group.rows.length, 0);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setMore(false);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent
        // Opening reads its title first.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          title.current?.focus();
        }}
        className="top-[max(16px,8vh)] flex max-h-[calc(100dvh-max(16px,8vh)-16px)] w-[min(880px,calc(100%-2rem))] max-w-none translate-y-0 flex-col gap-0 overflow-hidden rounded-xl border-input bg-popover p-0 shadow-[0_16px_48px_rgb(0_0_0/0.6)] sm:max-w-none [&>[data-slot=dialog-close]]:top-5 [&>[data-slot=dialog-close]]:right-5">
        <div className="flex-none px-5 pt-5 pb-2">
          <DialogTitle ref={title} tabIndex={-1} className="pr-8 text-xl font-bold text-dc-strong outline-none">
             <T source={"Camel's app or your own?"} /></DialogTitle>
          <DialogDescription className="sr-only"><T source={"What changes between Camel's app and your own Discord app."} /></DialogDescription>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
          <div data-slot="compare-head" aria-hidden className={cn(GRID, "sticky top-0 z-10 border-b bg-popover py-2.5 font-semibold text-dc-strong max-md:hidden")}>
            <span />
            <span className="flex items-center gap-2">
               <T source={"Camel's app"} /> <span className="rounded-full bg-success/18 px-2 py-px text-[11px] font-bold tracking-[0.02em] text-dc-green-text uppercase"><T source={"Recommended"} /></span>
            </span>
            <span><T source={"Your own app"} /></span>
          </div>
          {shown.map((group, groupIndex) => (
            <section key={group.label} aria-label={translateText(group.label)} className={cn("pt-4", groupIndex > 0 && "mt-2")}>
              <h3 ref={groupIndex === FIRST ? next : undefined} tabIndex={-1} className="flex items-center gap-1.5 px-1 text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase outline-none">
                {group.icon}
                {translateText(group.label)}
              </h3>
              {group.note ? <p className="mt-1 max-w-[62ch] px-1 text-[13.5px] text-foreground">{group.note}</p> : null}
              {group.rows.map((row) => (
                <div key={row.label} role="group" aria-label={translateText(row.label)} className={cn(GRID, "border-t py-3 first-of-type:mt-2", row.short && "max-md:grid-cols-2")}>
                  <h4 className={cn("text-sm font-semibold text-dc-strong", row.short && "max-md:col-span-2")}>{translateText(row.label)}</h4>
                  {OPTIONS.map(([key, label]) => (
                    <div key={key} className="grid content-start gap-2">
                      {/* Under the column headers on wider screens, so screen readers still hear which option it is. */}
                      <span className="sr-only text-[11.5px] font-bold text-muted-foreground uppercase max-md:not-sr-only max-md:block">{translateText(label)}</span>
                      {row[key][0] ? <div className="flex min-h-[34px] items-center rounded-lg bg-dc-window px-2.5 py-2 text-[13.5px]">{row[key][0]}</div> : null}
                      <p className="text-[13.5px] text-foreground">{translateText(row[key][1])}</p>
                    </div>
                  ))}
                </div>
              ))}
            </section>
          ))}
          {more ? null : (
            <button type="button" onClick={() => setMore(true)} className="mt-3 mb-1 inline-flex items-center gap-1 px-1 text-sm text-dc-link hover:underline">
               {translateText("More differences ({count})", { count: hidden })} <ChevronDown className="size-3.5" />
            </button>
          )}
          <div className={cn(GRID, "mt-2 border-t pt-3 pb-1 max-md:grid-cols-2")}>
            <span className="max-md:hidden" />
            {OPTIONS.map(([key]) => (
              <Button
                key={key}
                variant="grey"
                size="sm"
                aria-current={app === key ? "true" : undefined}
                className="h-7 justify-self-start px-2.5 text-[13px]"
                onClick={() => {
                  onChoose(key);
                  onOpenChange(false);
                  setMore(false);
                }}
              >
                {app === key ? <Check className="size-3.5" /> : null}
                {key === "camel" ? translateMessage("Use Camel's app") : translateMessage("Use your own app")}
              </Button>
            ))}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
