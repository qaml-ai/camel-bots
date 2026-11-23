import { useI18n as useMessageTranslation } from "@/i18n";
import { MoreHorizontal, Plus, SquareSlash } from "lucide-react";
import type { CSSProperties, ReactNode } from "react";
import type { CamelBotProfile, Me } from "@/api";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { AboutMeText } from "@/components/discord/made-with";
import { Markdown } from "@/components/markdown";
import { Tip } from "@/components/ui/tooltip";
import type { KindInfo } from "@/lib/create-flow";
import { chattingTimes, commandsTimes, dmsTimes, profileTimes, typed, type SceneId } from "@/lib/scene-tour";
import { cn } from "@/lib/utils";
import { AppTag, Callout, clock, Pill, Tag, UserFace } from "./discord-bits";

import {T, useI18n} from "@/i18n";

/**
 * Step 2's four scenes, each the same moment in Discord with Camel's app or the bot's own app (docs/discord-ui.md):
 * Commands, Chatting, Profile and DMs. A scene is drawn at time `t`; past its end, it's its last frame. On Camel's app
 * the bot has its look as Create makes it (the name step's "Use this name and picture in Discord", on by default): its
 * name and picture in the server, its command list included; camelBot's own banner and About me where it has none of
 * its own; and camelBot in DMs. As checked in Discord (desktop) in October 2026.
 */

/** How the bot looks: its picture, or its emoji until it has one (on a round tile of `color`, as it's drawn for Discord). */
export interface Look {
  emoji: string;
  avatarUrl?: string | null;
  color?: string;
}

export interface SceneProps {
  own: boolean;
  /** The command name (`mochi`), and its own app's name (`Mochi`) and look. */
  name: string;
  appName: string;
  look: Look;
  /** Its look on Camel's app: in its servers, camelBot takes on its name (`name`) and this picture. */
  camelLook: Look;
  /** camelBot, Camel's app's own Discord user: DMs show it, and a look falls back to its banner and About me. */
  camel: CamelBotProfile;
  kind: KindInfo;
  me: Me;
  t: number;
}

/** A bot's own picture, `size` px: its app's avatar, or its emoji on a round tile. */
export function BotFace({ look, size }: { look: Look; size: number }) {
  const { t } = useI18n();
  if (look.avatarUrl) return <img src={look.avatarUrl} alt={t("")} className="shrink-0 rounded-full object-cover" style={{ width: size, height: size }} />;
  return (
    <span
      aria-hidden
      className="grid shrink-0 place-items-center rounded-full bg-[#2b2d31] leading-none select-none"
      style={{ width: size, height: size, fontSize: size * 0.58, ...(look.color ? { background: look.color } : {}) }}
    >
      {look.emoji}
    </span>
  );
}

/** camelBot's banner as a style: its Discord banner, or Camel's blue while that isn't known. */
export const camelBanner = (camel: CamelBotProfile): CSSProperties | undefined =>
  camel.bannerUrl ? { backgroundImage: `url("${camel.bannerUrl}")`, backgroundSize: "cover", backgroundPosition: "center" } : undefined;

/** Who replies in a server, and their picture at `size` px: the bot's look on Camel's app, or its own app. */
export function author(props: Pick<SceneProps, "own" | "name" | "appName" | "look" | "camelLook">, size = 28) {
  return {
    name: props.own ? props.appName : props.name,
    face: <BotFace look={props.own ? props.look : props.camelLook} size={size} />,
  };
}

/** The app itself, as DMs and the command list's heading name it: camelBot, or the bot's own app. */
export function appAuthor(props: Pick<SceneProps, "own" | "appName" | "look" | "camel">, size = 28) {
  return {
    name: props.own ? props.appName : props.camel.name,
    face: props.own ? <BotFace look={props.look} size={size} /> : <CamelBotFace camel={props.camel} size={size} />,
  };
}

const Kit = () => (
  <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-[#3ba55c] text-xs font-bold text-white">
    K
  </span>
);

/** One message in the window: picture, name, time and label, an optional "used <command>" line above it. */
function SceneMessage({ face, name, app, used, tag, enter, children }: { face: ReactNode; name: ReactNode; app?: boolean; used?: ReactNode; tag?: ReactNode; enter?: boolean; children: ReactNode }) {
  const { locale } = useI18n();
  return (
    <div className={cn("pt-1", enter && "animate-in duration-300 fade-in slide-in-from-bottom-2")}>
      {used ? (
        <div className="relative mb-0.5 ml-[38px] flex items-center gap-1 text-[11.5px] whitespace-nowrap text-muted-foreground">
          <span aria-hidden className="absolute top-1/2 -left-[25px] h-[11px] w-[21px] rounded-tl-md border-t-2 border-l-2 border-[#4e5058]" />
          {used}
        </div>
      ) : null}
      <div className="flex gap-2.5">
        {face}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5 font-semibold whitespace-nowrap text-dc-strong">
            {name}
            {app ? <AppTag /> : null}
            <span className="text-[11px] font-normal text-muted-foreground">{clock(locale)}</span>
            {tag}
          </div>
          <div className="text-foreground [&_strong]:font-semibold [&_strong]:text-dc-strong">{children}</div>
        </div>
      </div>
    </div>
  );
}

function Typing({ who }: { who: string }) {
  return (
    <div className="flex items-center gap-1.5 text-[12.5px] text-muted-foreground">
      <span aria-hidden className="inline-flex gap-[3px]">
        {[0, 150, 300].map((delay) => (
          <i key={delay} className="size-[5px] animate-pulse rounded-full bg-foreground" style={{ animationDelay: `${delay}ms` }} />
        ))}
      </span>
      <strong className="text-foreground">{who}</strong>  <T source={"is typing…"} /></div>
  );
}

/** The message box at the bottom, with what's being typed and any popup above it. */
function SceneInput({ placeholder, value, caret, children }: { placeholder: string; value: ReactNode; caret: boolean; children?: ReactNode }) {
  return (
    <div className="relative flex-none px-2.5 pb-2">
      {children}
      <div className="flex h-8 items-center gap-2.5 rounded-lg border border-[#2c2d32] bg-[#222327] px-2.5">
        <span aria-hidden className="grid size-5 flex-none place-items-center rounded-full bg-[#b5bac1] text-[#222327]">
          <Plus className="size-3" strokeWidth={3} />
        </span>
        <span className="min-w-0 flex-1 overflow-hidden whitespace-nowrap text-dc-strong">
          {value ? (
            <span className={cn(caret && "after:ml-px after:inline-block after:h-4 after:w-[1.5px] after:bg-dc-strong after:align-[-3px] after:content-['']")}>{value}</span>
          ) : (
            <span className="text-dc-faint">{placeholder}</span>
          )}
        </span>
      </div>
    </div>
  );
}

/** A popup above the message box: Discord's command picker, or its member suggestions. */
function Popup({ children }: { children: ReactNode }) {
  return (
    <div className="absolute inset-x-2.5 bottom-[calc(100%-6px)] grid animate-in gap-0.5 rounded-lg border border-[#2f3036] bg-[#222327] p-1 shadow-[0_8px_24px_rgb(0_0_0/0.5)] duration-250 fade-in slide-in-from-bottom-2">
      {children}
    </div>
  );
}

const Log = ({ children }: { children: ReactNode }) => <div className="flex min-h-0 flex-1 flex-col justify-end gap-0.5 overflow-hidden px-3 pb-1.5">{children}</div>;

/** A command as Discord's "used" line shows it: a blue pill with a command icon, no "/". */
function UsedCommand({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-0.5 rounded-[3px] bg-dc-mention px-1 font-medium text-dc-mention-text">
      <SquareSlash aria-hidden className="size-3" />
      {children}
    </span>
  );
}

/**
 * 1. Commands: "/" opens the command list. Its heading is the app's name (camelBot, or the bot's own app) with the
 * bot's picture; the command's row has its picture, the command over its description, and its name. The reply comes
 * with the bot's look, under a "used" line.
 */
function Commands(props: SceneProps) {
  const { t: translateMessage } = useMessageTranslation();
  const { own, name, kind, me } = props;
  const { start, sent, done, len } = commandsTimes({ name, appName: props.appName, command: kind.command.name });
  const t = Math.min(props.t, len);
  const command = own ? `/${kind.command.name}` : `/${name} ${kind.command.name}`;
  const text = t < sent ? typed(command, t, start) : "";
  const who = author(props);
  const finished = t >= done;
  return (
    <>
      <Log>
        <SceneMessage face={<Kit />} name="kit">
          {kind.earlier}
        </SceneMessage>
        {t >= sent ? (
          <SceneMessage
            enter
            face={who.face}
            name={<Callout on={finished}>{who.name}</Callout>}
            app
            tag={<Tag on={finished}>{own ? "its own name and picture" : "its name and picture in this server"}</Tag>}
            used={
              <>
                <UserFace me={me} className="size-4 text-[16px]" />
                <span className="font-medium text-dc-strong">{me.name}</span>  <T source={"used"} />{" "}
                <Callout on={finished}>
                  <UsedCommand>{command.slice(1)}</UsedCommand>
                </Callout>
              </>
            }
          >
            <Markdown text={kind.reply} />
            {kind.button ? (
              <div className="mt-2">
                <span className="inline-flex h-[30px] items-center rounded-md bg-brand px-3 text-[13px] font-medium text-white">{kind.button}</span>
              </div>
            ) : null}
          </SceneMessage>
        ) : null}
      </Log>
      <SceneInput placeholder={translateMessage("Message #{value1}", { value1: kind.channel })} value={text} caret={!!text}>
        {text ? (
          <Popup>
            <div className="flex items-center gap-1.5 px-2 pt-0.5 text-[11.5px] font-semibold text-muted-foreground">
              {author(props, 14).face}
              <Callout on={t >= start + 500}>
                <span>{appAuthor(props).name}</span>
              </Callout>
              {/* Why its heading says camelBot (or its own app). */}
              <Tag on={t >= start + 500}><T source={"listed under"} /> {appAuthor(props).name}</Tag>
            </div>
            <div className="flex items-center gap-2.5 rounded-md bg-[#2e2f35] px-2 py-1">
              {author(props, 22).face}
              <span className="grid min-w-0 flex-1 leading-tight">
                <b className="truncate text-dc-strong">{command}</b>
                <span className="truncate text-[12px] text-muted-foreground">{kind.command.description}</span>
              </span>
              <span className="flex-none text-[12px] text-muted-foreground">{who.name}</span>
            </div>
          </Popup>
        ) : null}
      </SceneInput>
    </>
  );
}

/** 2. Chatting: on Camel's app people start with its name; on its own app they @mention it. */
function Chatting(props: SceneProps) {
  const { t: translateMessage } = useMessageTranslation();
  const { own, name, appName, kind, me } = props;
  const word = kind.command.name;
  const { start, mention, pick, rest, sent, reply, len } = chattingTimes({ name, appName, command: word });
  const t = Math.min(props.t, len);
  const who = author(props);
  let composer: ReactNode = "";
  let popup: ReactNode = null;
  if (t < sent) {
    if (!own) composer = typed(`${name}, ${word}`, t, start);
    else if (t < pick) {
      composer = typed(mention, t, start);
      // Discord's member suggestions: its picture and name, its username on the right, and no APP tag.
      if (t >= start + 2 * 60)
        popup = (
          <Popup>
            <div className="flex items-center gap-2 rounded-md bg-[#2e2f35] px-2 py-1 text-dc-strong">
              <BotFace look={props.look} size={18} />
              <b className="min-w-0 flex-1 truncate">{appName}</b>
              <span className="flex-none text-[12px] text-muted-foreground">{appName}</span>
            </div>
          </Popup>
        );
    } else
      composer = (
        <>
          <Pill>@{appName}</Pill>
          {typed(` ${word}`, t, rest)}
        </>
      );
  }
  return (
    <>
      <Log>
        <SceneMessage face={<Kit />} name="kit">
          {kind.earlier}
        </SceneMessage>
        {t >= sent ? (
          <SceneMessage enter face={<UserFace me={me} className="size-7 text-[28px]" />} name={me.name} tag={<Tag>{own ? "@mention it" : "starts with its name"}</Tag>}>
            <Callout on>{own ? <Pill>@{appName}</Pill> : <span>{name},</span>}</Callout> {word}
          </SceneMessage>
        ) : null}
        {t >= sent + 200 && t < reply ? <Typing who={who.name} /> : null}
        {t >= reply ? (
          <SceneMessage enter face={who.face} name={<Callout on={t >= reply + 500}>{who.name}</Callout>} app>
            <Markdown text={kind.reply} />
          </SceneMessage>
        ) : null}
      </Log>
      <SceneInput placeholder={translateMessage("Message #{value1}", { value1: kind.channel })} value={composer} caret={!!composer}>
        {popup}
      </SceneInput>
    </>
  );
}

/**
 * 3. Profile: clicking its name opens its profile in this server. On Camel's app: its picture and name, camelBot's tag
 * (camelBot#8972) with the commands badge in small print, and camelBot's banner, which a look without one of its own
 * shows; no status of its own. On its own app, its own profile everywhere. Either way its About me, then the greyed
 * line Camel adds after every bot's (AboutMeText, @shared/made-with). Mutual servers and roles are left out.
 */
function Profile(props: SceneProps) {
  const { t: translateMessage } = useMessageTranslation();
  const { t: tr } = useI18n();
  const { own, kind, camel } = props;
  const { start, open, len } = profileTimes();
  const t = Math.min(props.t, len);
  const who = author(props);
  return (
    <>
      <Log>
        <SceneMessage face={<Kit />} name="kit">
          {kind.earlier}
        </SceneMessage>
        <SceneMessage face={who.face} name={<span className={cn(t >= start && "underline")}>{who.name}</span>} app>
          <Markdown text={kind.reply} />
        </SceneMessage>
      </Log>
      {t >= open ? (
        <div className="absolute top-12 right-3.5 z-10 w-[min(250px,calc(100%-28px))] animate-in rounded-[10px] bg-[#111214] shadow-[0_10px_30px_rgb(0_0_0/0.6)] duration-300 fade-in slide-in-from-bottom-2">
          <Tag on={t >= open + 500} className="absolute -top-2.5 right-2.5 z-10 bg-[#3c45a5] text-white">
            {own ? translateMessage("its profile everywhere") : translateMessage("its profile in this server: {value1} in small print", { value1: camel.name })}
          </Tag>
          <div className={cn("relative h-10 rounded-t-[10px]", own ? "bg-[#4e5058]" : "bg-brand")} style={own ? undefined : camelBanner(camel)}>
            <span aria-hidden className="absolute top-3 right-2 grid size-5 place-items-center rounded-full bg-black/55 text-white">
              <MoreHorizontal className="size-3" />
            </span>
          </div>
          <div className="relative -mt-6 ml-2.5 w-fit rounded-full outline-[5px] outline-[#111214]">
            {author(props, 44).face}
            <span aria-hidden className="absolute right-0 bottom-0 size-3 rounded-full bg-[#23a55a] outline-[3px] outline-[#111214]" />
          </div>
          <div className="grid gap-[3px] px-3 pt-1 pb-2.5">
            <div className="flex items-center gap-1.5 text-[15px] font-bold text-dc-strong">
              <span className="min-w-0 truncate">{who.name}</span> <AppTag />
            </div>
            {own ? (
              <div className="text-[13px] text-foreground">{kind.profile.status}</div>
            ) : (
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                {camel.tag}
                <Tip text={tr("Supports commands")}>
                  <span className="rounded-[4px] bg-[#23a55a]/20 px-1 font-mono text-[10px] leading-4 font-bold text-[#3ec27b]">
                    {"{/}"}
                  </span>
                </Tip>
              </div>
            )}
            {/* Its About me, then the greyed made-with line (just the line without one), as Discord shows it. */}
            <AboutMeText text={kind.profile.about} app={own ? "ownApp" : "camelApp"} className="text-[13px] text-foreground" />
            <div className="mt-1 truncate rounded-md bg-[#1e1f22] px-2 py-1 text-[12px] text-dc-faint"><T source={"Message @"} />{who.name}</div>
          </div>
        </div>
      ) : null}
    </>
  );
}

/**
 * 4. DMs: straight to the bot, or to camelBot (never its look: a look is per server), where each of the bot's messages
 * starts with its name (src/discord/dm-line.ts) and other DMs go to camel-builder (src/discord/messages.ts, dmRoute).
 */
function Dms(props: SceneProps) {
  const { t: translateMessage } = useMessageTranslation();
  const { own, name, appName, kind, me } = props;
  const word = kind.command.name;
  const { start, sent, reply, len } = dmsTimes({ name, appName, command: word });
  const t = Math.min(props.t, len);
  const who = appAuthor(props);
  return (
    <>
      <Log>
        <SceneMessage face={who.face} name={who.name} app>
           <T source={"👋 Hi"} /> {me.name}<T source={"! Ask me anything."} /></SceneMessage>
        {t >= sent ? (
          <SceneMessage enter face={<UserFace me={me} className="size-7 text-[28px]" />} name={me.name}>
            {word}
          </SceneMessage>
        ) : null}
        {t >= sent + 200 && t < reply ? <Typing who={who.name} /> : null}
        {t >= reply ? (
          <SceneMessage
            enter
            face={who.face}
            name={<Callout on={t >= reply + 500}>{who.name}</Callout>}
            app
            tag={<Tag on={t >= reply + 500}>{own ? `straight to ${appName}` : `${who.name} shows its name on top`}</Tag>}
          >
            <Markdown text={kind.reply} />
          </SceneMessage>
        ) : null}
      </Log>
      <SceneInput placeholder={translateMessage("Message @{value1}", { value1: who.name })} value={t < sent ? typed(word, t, start) : ""} caret={t >= start && t < sent} />
    </>
  );
}

export const SCENE_VIEWS: Record<SceneId, (props: SceneProps) => ReactNode> = { commands: Commands, chatting: Chatting, profile: Profile, dms: Dms };
