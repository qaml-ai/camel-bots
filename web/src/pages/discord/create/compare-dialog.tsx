import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import { Check, ChevronDown, KeyRound, Link as LinkIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CamelBotProfile } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { AppChoice, KindInfo } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { AppTag, clock, Pill } from "./discord-bits";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { BotFace, camelBanner, type Look } from "./scenes";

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

/**
 * A small profile card, as it opens in a server. On Camel's app: its picture and name, camelBot's tag in small print,
 * and camelBot's banner, which a look without one of its own shows.
 */
function MiniProfile({ own, who, kind }: { own: boolean; who: Who; kind: KindInfo }) {
  return (
    <span className="grid w-[190px] overflow-hidden rounded-lg bg-[#111214]">
      <span className={cn("h-[26px]", own ? "bg-[#4e5058]" : "bg-brand")} style={own ? undefined : camelBanner(who.camel)} />
      <span className="-mt-4 ml-2.5 w-fit rounded-full outline-[3px] outline-[#111214]">{face(own, who, 32)}</span>
      <span className="flex items-center gap-1 px-2.5 pt-0.5 font-bold text-dc-strong">
        <span className="min-w-0 truncate">{own ? who.appName : who.name}</span> <AppTag />
      </span>
      <span className="px-2.5 pb-2 text-xs text-muted-foreground">{own ? kind.profile.status : who.camel.tag}</span>
    </span>
  );
}

/** A small grey chip with an icon: "Token", "Only you". */
const Chip = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5 text-[12.5px] text-foreground [&_svg]:size-3.5">{children}</span>
);

const Text = ({ children }: { children: ReactNode }) => <span className="inline-flex flex-wrap items-center gap-1.5 text-dc-strong">{children}</span>;

/** A row's label, and for each option a small Discord-style example (null: nothing to show) and one sentence. */
interface Row {
  label: string;
  camel: [ReactNode, string];
  own: [ReactNode, string];
}

/** Camel's app's DM, invite and kick limits (src/shared/camel-app-rules.ts): words only, nothing to picture. */
function limitRows(): Row[] {
  const rules = CAMEL_APP_RULES;
  return [
    {
      label: "DMs",
      camel: [null, translateText("To you, the server's owner, and people who used the bot in the last {days} days. Up to {perHour} an hour.", { days: rules.dmUsedWithinDays, perHour: rules.dmPerHour })],
      own: [null, "To anyone in your servers"],
    },
    { label: "Invite links in DMs", camel: [null, "Not allowed"], own: [null, "Allowed"] },
    {
      label: "Kicks and bans",
      camel: [null, translateText("Up to {perHour} an hour and {perDay} a day", { perHour: rules.kickBanPerHour, perDay: rules.kickBanPerDay })],
      own: [null, "No extra limit"],
    },
  ];
}

/** Every row, in order: the first four show at first, the rest under "More differences". */
export function compareRows(who: Who, kind: KindInfo): Row[] {
  const { name, appName } = who;
  const command = kind.command.name;
  const camelBot = who.camel.name;
  const dms = (own: boolean) => (
    <span className="grid gap-1">
      <span className="text-[11px] font-bold text-muted-foreground uppercase"><T source={"Direct Messages"} /></span>
      <MiniRow own={own} who={who} />
    </span>
  );
  // Camel bots sharing a server: this one and two others, by their commands.
  const sharing = [name, ...["mochi", "penny", "quizzy"].filter((other) => other !== name).slice(0, 2)];
  return [
    {
      label: "Who replies",
      camel: [<MiniAuthor own={false} who={who} />, translateText("In its servers, replies show its own name and picture. In a server with several Camel bots that have a look, the one added there first shows its look, even if it's another person's bot. In DMs, it's {value1}.", { value1: String(camelBot) })],
      own: [<MiniAuthor own who={who} />, translateText("{value1} replies with its own name and picture everywhere, DMs too.", { value1: String(appName) })],
    },
    {
      label: "Its profile",
      camel: [
        <MiniProfile own={false} who={who} kind={kind} />,
        translateText("In its servers, clicking it shows its own picture, name and About me, with {value1} in small print. Its banner is {value2}'s unless you add one in Settings or ask camel-builder. Camel adds a short “Made with camelAI” line to its About me.", { value1: String(who.camel.tag), value2: String(camelBot) }),
      ],
      own: [<MiniProfile own who={who} kind={kind} />, "Its own profile everywhere: picture, About me and status. Camel adds a short “Made with camelAI” line to its About me."],
    },
    {
      label: "Letting others add it",
      camel: [
        <Chip>
          <LinkIcon />  <T source={"Its link"} /></Chip>,
        "Turn on its link in Settings, and anyone can add it to a server they manage. It can't be listed in Discord's App Directory.",
      ],
      own: [
        <Chip>
          <LinkIcon />  <T source={"Its link"} /></Chip>,
        "Anyone with its link can add it to a server they manage (camel-builder can give you the link), unless you turn off Public Bot on Discord's developer site. You can also apply to list it in Discord's App Directory.",
      ],
    },
    {
      label: "Setting it up",
      camel: [
        <span className="inline-flex items-center gap-1.5 rounded-full bg-success/18 px-2 py-0.5 text-[12.5px] text-dc-green-text">
          <Check className="size-3.5" />  <T source={"Ready now"} /></span>,
        "Nothing to set up or look after.",
      ],
      own: [
        <Chip>
          <KeyRound />  <T source={"Token"} /></Chip>,
        "Make it on Discord's developer site (about 5 minutes), then paste its token here once. A token is the key Discord gives you for your app. If you ever make a new one there, paste that too.",
      ],
    },
    // First under "More differences": what Camel's app limits and your own app doesn't.
    ...limitRows(),
    {
      label: "Slash commands",
      camel: [<Pill>{`/${name} ${command}`}</Pill>, "Commands start with your bot's name, so several Camel bots can share a server."],
      own: [<Pill>/{command}</Pill>, "Commands are just the command, like any other Discord bot."],
    },
    {
      label: "Talking to it",
      camel: [
        <Text>
          <span className="rounded shadow-[0_0_0_2px_rgb(88_101_242/0.7)]">{name},</span> {command}
        </Text>,
        "People start a message with its name, or reply to one of its messages.",
      ],
      own: [
        <Text>
          <Pill>@{appName}</Pill> {command}
        </Text>,
        "People @mention it or reply to one of its messages.",
      ],
    },
    {
      label: "Direct messages",
      camel: [
        dms(false),
        translateText("DMs show {value1}, with {value2}'s name on each message. Other DMs to {value3} go to camel-builder.", { value1: String(camelBot), value2: String(name), value3: String(camelBot) }),
      ],
      own: [dms(true), translateText("People message {value1} directly, and only {value2} answers.", { value1: String(appName), value2: String(appName) })],
    },
    {
      label: "Adding it to a server",
      camel: [
        <Text>
          <MiniRow own={false} who={who} /> <Pill>#{kind.channel}</Pill>
        </Text>,
        translateText("Discord's add screen shows {value1}. {value2} joins each server once, for every Camel bot there, yours or not.", { value1: String(camelBot), value2: String(camelBot) }),
      ],
      own: [
        <Text>
          <MiniRow own who={who} /> <Pill>#{kind.channel}</Pill>
        </Text>,
        translateText("You add {value1} to each server yourself, on Discord's add screen.", { value1: String(appName) }),
      ],
    },
    {
      label: "Sharing a server with other Camel bots",
      camel: [
        <Text>
          {sharing.map((other) => (
            <Pill key={other}>/{other}</Pill>
          ))}
        </Text>,
        translateText("In one server, all Camel bots show the same name and picture. If several have a look, the one added there first shows its look. Their commands keep their own names, like /{value1} and /{value2}.", { value1: String(sharing[0]), value2: String(sharing[1]) }),
      ],
      own: [<MiniRow own who={who} />, translateText("{value1} always shows its own name and picture, and its commands never clash with Camel bots.", { value1: String(appName) })],
    },
    {
      label: "Voice calls",
      camel: [
        <Text>
          <Pill>/{name}  <T source={"join"} /></Pill>
        </Text>,
        "Discord gives an app one voice connection per server, so one Camel bot at a time can be in a server's voice calls: another has to leave first.",
      ],
      own: [<Text>
        <Pill><T source={"/join"} /></Pill>
      </Text>, translateText("{value1} has its own voice connection: it joins calls whatever other bots are in voice.", { value1: String(appName) })],
    },
  ];
}

const OPTIONS: Array<[AppChoice, string]> = [
  ["camel", "Camel's app"],
  ["own", "Your own app"],
];
/** The label column, then one column per option; one column on phones. */
const GRID = "grid grid-cols-[150px_minmax(0,1fr)_minmax(0,1fr)] gap-5 px-1 max-md:grid-cols-1 max-md:gap-2.5";

/**
 * "See every difference": the four differences that matter most, then the rest one click away. Each row has a plain
 * label, and for each option a small Discord-style example and one sentence (Camel's app's limits: the sentence only).
 * The column headers stick while it scrolls.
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
  // "More differences" moves focus to the first of the rest.
  const fifth = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (more) fifth.current?.focus();
  }, [more]);
  const all = compareRows(who, kind);
  const shown = more ? all : all.slice(0, 4);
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
          {shown.map((row, index) => (
            <section key={row.label} aria-label={translateText(row.label)} className={cn(GRID, "py-3.5", index > 0 && "border-t")}>
              <h3 ref={index === 4 ? fifth : undefined} tabIndex={-1} className="text-sm font-semibold text-dc-strong outline-none">
                {translateText(row.label)}
              </h3>
              {OPTIONS.map(([key, label]) => (
                <div key={key} className="grid content-start gap-2">
                  {/* Under the column headers on wider screens, so screen readers still hear which option it is. */}
                  <span className="sr-only text-[11.5px] font-bold text-muted-foreground uppercase max-md:not-sr-only max-md:block">{translateText(label)}</span>
                  {row[key][0] ? <div className="flex min-h-[34px] items-center rounded-lg bg-dc-window px-2.5 py-2 text-[13.5px]">{row[key][0]}</div> : null}
                  <p className="text-[13.5px] text-foreground">{translateText(row[key][1])}</p>
                </div>
              ))}
            </section>
          ))}
          {more ? null : (
            <button type="button" onClick={() => setMore(true)} className="mt-2.5 mb-1 inline-flex items-center gap-1 text-sm text-dc-link hover:underline">
               {translateText("More differences ({count})", { count: all.length - 4 })} <ChevronDown className="size-3.5" />
            </button>
          )}
          <div className={cn(GRID, "mt-1 border-t pt-3 pb-1 max-md:grid-cols-2")}>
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
          <p className="mt-3 text-[13px] text-muted-foreground"><T source={"What the bot can do is the same either way."} /></p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
