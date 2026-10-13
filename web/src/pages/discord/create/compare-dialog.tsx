import { Check, ChevronDown, KeyRound, Link as LinkIcon, Lock } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import type { AppChoice, KindInfo } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { AppTag, clock, Pill } from "./discord-bits";
import { BotFace, type Look } from "./scenes";

interface Who {
  /** The command name (`mochi`), and its own app's name (`Mochi`) and look. */
  name: string;
  appName: string;
  look: Look;
  /** Its look on Camel's app: in its servers, camel takes on its name and this picture. */
  camelLook: Look;
}

/** How it shows in a server: its look on Camel's app, or its own app. */
const face = (own: boolean, who: Who, size: number) => <BotFace look={own ? who.look : who.camelLook} size={size} />;
/** The app itself, as DMs and Discord's add screen show it: camel, or its own app. */
const appFace = (own: boolean, who: Who, size: number) => (own ? <BotFace look={who.look} size={size} /> : <CamelAvatar style={{ width: size, height: size }} />);

/** Who's talking in a server: picture, name, APP and the time. */
function MiniAuthor({ own, who }: { own: boolean; who: Who }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-dc-strong">
      {face(own, who, 24)}
      <strong className="font-semibold">{own ? who.appName : who.name}</strong>
      <AppTag />
      <span className="text-xs text-muted-foreground">{clock()}</span>
    </span>
  );
}

/** The app as a member row, as in DMs or Discord's add screen. */
function MiniRow({ own, who }: { own: boolean; who: Who }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 text-foreground">
      {appFace(own, who, 24)}
      <span>{own ? who.appName : "camel"}</span>
      <AppTag />
    </span>
  );
}

/** A small profile card, as it opens in a server: on Camel's app, its look with camel (its username) in small print. */
function MiniProfile({ own, who, kind }: { own: boolean; who: Who; kind: KindInfo }) {
  return (
    <span className="grid w-[190px] overflow-hidden rounded-lg bg-[#111214]">
      <span className={cn("h-[26px]", own ? "bg-[#4e5058]" : "bg-brand")} style={own || !who.camelLook.color ? undefined : { background: who.camelLook.color }} />
      <span className="-mt-4 ml-2.5 w-fit rounded-full outline-[3px] outline-[#111214]">{face(own, who, 32)}</span>
      <span className="flex items-center gap-1 px-2.5 pt-0.5 font-bold text-dc-strong">
        <span className="min-w-0 truncate">{own ? who.appName : who.name}</span> <AppTag />
      </span>
      <span className="px-2.5 pb-2 text-xs text-muted-foreground">{own ? kind.profile.status : "camel"}</span>
    </span>
  );
}

/** A small grey chip with an icon: "Bot token", "Only you". */
const Chip = ({ children }: { children: ReactNode }) => (
  <span className="inline-flex items-center gap-1.5 rounded-full bg-secondary px-2 py-0.5 text-[12.5px] text-foreground [&_svg]:size-3.5">{children}</span>
);

const Text = ({ children }: { children: ReactNode }) => <span className="inline-flex flex-wrap items-center gap-1.5 text-dc-strong">{children}</span>;

interface Row {
  label: string;
  camel: [ReactNode, string];
  own: [ReactNode, string];
}

function rows(who: Who, kind: KindInfo): Row[] {
  const { name, appName } = who;
  const command = kind.command.name;
  const dms = (own: boolean) => (
    <span className="grid gap-1">
      <span className="text-[11px] font-bold text-muted-foreground uppercase">Direct Messages</span>
      <MiniRow own={own} who={who} />
    </span>
  );
  return [
    {
      label: "Who replies",
      camel: [<MiniAuthor own={false} who={who} />, "In its servers, replies show its own name and picture. In DMs, it's camel."],
      own: [<MiniAuthor own who={who} />, `${appName} replies with its own name and picture everywhere, DMs too.`],
    },
    {
      label: "Its profile",
      camel: [<MiniProfile own={false} who={who} kind={kind} />, "In its servers, clicking it shows its picture, banner, name and About me, with camel in small print."],
      own: [<MiniProfile own who={who} kind={kind} />, "Its own profile everywhere: picture, About me and status."],
    },
    {
      label: "Slash commands",
      camel: [<Pill>{`/${name} ${command}`}</Pill>, "Commands start with your bot's name, so several Camel bots can share a server. Discord lists them under camel."],
      own: [<Pill>/{command}</Pill>, "Commands are just the command, like any other Discord bot."],
    },
    {
      label: "Setup and upkeep",
      camel: [
        <span className="inline-flex items-center gap-1.5 rounded-full bg-success/18 px-2 py-0.5 text-[12.5px] text-dc-green-text">
          <Check className="size-3.5" /> Ready now
        </span>,
        "Nothing to set up or look after.",
      ],
      own: [
        <Chip>
          <KeyRound /> Bot token
        </Chip>,
        "Create it on Discord's developer site and paste its token (about 5 minutes). If you reset the token there, paste the new one here.",
      ],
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
      camel: [dms(false), "DMs show camel, not its look: camel passes each message to the Camel bot they used last."],
      own: [dms(true), `People message ${appName} directly, and only ${appName} answers.`],
    },
    {
      label: "Adding it to a server",
      camel: [
        <Text>
          <MiniRow own={false} who={who} /> <Pill>#{kind.channel}</Pill>
        </Text>,
        "Discord's add screen shows camel. camel joins a server once, then you pick a channel for each bot.",
      ],
      own: [
        <Text>
          <MiniRow own who={who} /> <Pill>#{kind.channel}</Pill>
        </Text>,
        `${appName} joins each server you add it to, with your approval.`,
      ],
    },
    {
      label: "Letting others add it",
      camel: [
        <Chip>
          <Lock /> Only you
        </Chip>,
        "Only you can add it to servers. It can't be listed in Discord's App Directory.",
      ],
      own: [
        <Chip>
          <LinkIcon /> Its invite link
        </Chip>,
        "Anyone with its invite link can add it to a server they manage (camel-builder can give you the link). You can also apply to list it in Discord's App Directory.",
      ],
    },
    {
      label: "Sharing a server with other Camel bots",
      camel: [
        <Text>
          {[name, ...["mochi", "penny", "quizzy"].filter((other) => other !== name).slice(0, 2)].map((other) => (
            <Pill key={other}>/{other}</Pill>
          ))}
        </Text>,
        "Camel bots in one server share one look: the first one added there that has one. Each still needs its own name there.",
      ],
      own: [<MiniRow own who={who} />, `${appName} is its own member, so its name, look and commands never clash with Camel bots.`],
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
 * label, and for each option a small Discord-style example and one sentence. The column headers stick while it scrolls.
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
  const [more, setMore] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  // "More differences" moves focus to the first of the rest.
  const fifth = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (more) fifth.current?.focus();
  }, [more]);
  const all = rows(who, kind);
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
            Camel's app or your own?
          </DialogTitle>
          <DialogDescription className="sr-only">What changes between Camel's app and your own Discord app.</DialogDescription>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-5">
          <div data-slot="compare-head" aria-hidden className={cn(GRID, "sticky top-0 z-10 border-b bg-popover py-2.5 font-semibold text-dc-strong max-md:hidden")}>
            <span />
            <span className="flex items-center gap-2">
              Camel's app <span className="rounded-full bg-success/18 px-2 py-px text-[11px] font-bold tracking-[0.02em] text-dc-green-text uppercase">Recommended</span>
            </span>
            <span>Your own app</span>
          </div>
          {shown.map((row, index) => (
            <section key={row.label} aria-label={row.label} className={cn(GRID, "py-3.5", index > 0 && "border-t")}>
              <h3 ref={index === 4 ? fifth : undefined} tabIndex={-1} className="text-sm font-semibold text-dc-strong outline-none">
                {row.label}
              </h3>
              {OPTIONS.map(([key, label]) => (
                <div key={key} className="grid content-start gap-2">
                  {/* Under the column headers on wider screens, so screen readers still hear which option it is. */}
                  <span className="sr-only text-[11.5px] font-bold text-muted-foreground uppercase max-md:not-sr-only max-md:block">{label}</span>
                  <div className="flex min-h-[34px] items-center rounded-lg bg-dc-window px-2.5 py-2 text-[13.5px]">{row[key][0]}</div>
                  <p className="text-[13.5px] text-foreground">{row[key][1]}</p>
                </div>
              ))}
            </section>
          ))}
          {more ? null : (
            <button type="button" onClick={() => setMore(true)} className="mt-2.5 mb-1 inline-flex items-center gap-1 text-sm text-dc-link hover:underline">
              More differences ({all.length - 4}) <ChevronDown className="size-3.5" />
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
                {key === "camel" ? "Use Camel's app" : "Use your own app"}
              </Button>
            ))}
          </div>
          <p className="mt-3 text-[13px] text-muted-foreground">What the bot can do is the same either way.</p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
