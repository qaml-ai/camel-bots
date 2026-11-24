import { ChevronRight, Info, MessageSquare } from "lucide-react";
import { useState, type ReactNode } from "react";
import { collaborates, type Bot } from "@/api/types";
import type { BotPageSummary } from "@/api/pages";
import { Markdown } from "@/components/markdown";
import { formatMessage, useI18n } from "@/i18n";
import { SetupDetails } from "./details";
import { useSetupState } from "./hooks";
import { firstChannel, firstStep, memberPage, portal, remember, remembered, sharedKey, type OwnApp, type Setup, type Status } from "./logic";
import { Bars, External, Tick } from "./parts";
import { Launcher, Preview } from "./preview";
import { SetupWindow } from "./setup";

function VerificationNote({ app }: { app: OwnApp }) {
  const { t } = useI18n();
  const [more, setMore] = useState(false);
  const name = { App: app.name };
  return <div className="fold">
    <Info size={16} aria-hidden />
    {more ? <div className="open">
      <p>{t("Until Discord verifies {App}, only you, your app team and up to 50 testers can open it, and only in servers under 25 members.", name)}</p>
      <p>{t("Discord also shows its own Heads Up notice over the dashboard when it opens, saying {App} isn't made by Discord. Verifying removes it.", name)}</p>
      <p>{t("To open it for everyone, verify {App} in the Developer Portal, under App Verification. Discord asks you to prove who you are. Your Terms and Privacy links for it are on this tab.", name)}</p>
      <div className="flex flex-wrap items-center gap-3">
        <External tone="tile sm" href={portal(app.id)}>{t("Open Developer Portal")}</External>
        <button className="more" aria-expanded onClick={() => setMore(false)}>{t("Less")}</button>
      </div>
    </div> : <p>
      {t("For now it opens only in small servers, for you and your testers.")}{" "}
      <button className="more" aria-expanded={false} onClick={() => setMore(true)}>{t("More")}</button>
    </p>}
  </div>;
}

function DoneRows({ bot, add, onDetails }: { bot: Bot; add: ReactNode; onDetails: () => void }) {
  const { t } = useI18n();
  const name = { bot: bot.name, App: bot.app?.name ?? "camelBot" };
  return <>
    <div className="dc-head"><Tick /><div>
      <h3>{t("{bot}'s dashboard opens inside Discord", name)}</h3>
      {!bot.app && <p className="sub">{t("On camelBot. Nothing to set up.")}</p>}
    </div></div>
    <div className="dr">
      <span className="ti"><Launcher /></span>
      <div><b>{t("From the App Launcher")}</b><p><Markdown text={bot.app
        ? t("Members press it next to the message box, pick {App}, then **Launch**.")
        : t("Members press it next to the message box, pick camelBot, then **Launch**. If other camel bots there have pages too, they pick {bot} from a list first.")} plain={text => formatMessage(text, name)} /></p></div>
    </div>
    <div className="dr">
      <span className="ti"><span className="chip">{t("Open")}</span></span>
      <div><b>{t("From a button {bot} posts", name)}</b><p>{t("camel-builder can add an Open dashboard button to a channel.")}</p></div>
      <div className="dr-act">{add}</div>
    </div>
    {bot.app && <>
      <VerificationNote app={bot.app} />
      <button className="drow" onClick={onDetails}><span className="l">{t("Setup details")}</span><ChevronRight size={16} /></button>
    </>}
  </>;
}

/**
 * How far the owner is through the 4 steps, and what's next, in the words the Dashboard card and camel-builder's card
 * both use.
 */
export function setupProgress(t: (source: string, values?: Record<string, string | number>) => string, bot: Bot, status: Status[]) {
  const count = status.filter(s => s !== "todo").length;
  const needsRedirect = bot.app?.activity?.clientSecret && bot.app.activity.redirect === "none";
  const next = [
    t("Next, add camelBots' link."), t("Next, turn on Activities."),
    needsRedirect ? t("Next, add the redirect.") : t("Next, add the Client Secret."), t("Next, open it once in Discord."),
  ][firstStep(status) - 1];
  return { count, next };
}

export function SetupAction({ bot, status, onOpen }: { bot: Bot; status: Status[]; onOpen: () => void }) {
  const { t } = useI18n();
  if (collaborates(bot)) return <span className="note">{bot.sharing?.ownerName
    ? t("Only {owner} can set this up. It's 4 steps in Discord's Developer Portal.", { owner: bot.sharing.ownerName })
    : t("Only the bot's owner can set this up. It's 4 steps in Discord's Developer Portal.")}</span>;
  const { count, next } = setupProgress(t, bot, status);
  return <>
    <button className="btn blurple" onClick={onOpen}>{count ? t("Continue setup") : t("Set it up")}</button>
    <span className="note">{count ? <>
      <Bars statuses={status} mini />{t("{n} of 4 done. {next}", { n: count, next })}
    </> : t("4 steps in Discord's Developer Portal, its site for bot makers. About 5 minutes.")}</span>
  </>;
}

export function InDiscordCard({ bot, rows, sharedActivity, setup, onSetup, ask }: {
  bot: Bot; rows: BotPageSummary[]; sharedActivity?: boolean; setup: Setup | null;
  onSetup: (setup: Setup | null) => void; ask: (text: string) => void;
}) {
  const { t } = useI18n();
  const app = bot.app;
  const { status, done: ownDone, mark, lastChecks } = useSetupState(bot);
  const [settled, setSettled] = useState(() => !app && remembered(sharedKey(bot.id)));
  const [details, setDetails] = useState(false);
  if (!rows.length || (!app && !sharedActivity)) return null;

  const done = app ? ownDone : settled;
  const page = memberPage(rows);
  const admin = rows.find(row => row.access === "guildAdmin");
  const name = { bot: bot.name, App: app?.name ?? "camelBot", page: page?.title ?? "" };
  const channel = firstChannel(bot);
  const settle = () => {
    if (app || collaborates(bot)) return;
    remember(sharedKey(bot.id));
    setSettled(true);
  };
  const add = <button className={`btn ${done ? "grey" : "blurple"}`} type="button" onClick={() => {
    settle();
    ask(t('Make {bot} post an "Open dashboard" button that opens its dashboard inside Discord.', name));
  }}><MessageSquare aria-hidden />{t("Add an Open button")}</button>;

  return <section className="in-discord dc" data-testid="in-discord">
    {done ? <DoneRows bot={bot} add={add} onDetails={() => setDetails(true)} /> : <>
      <Preview bot={bot} rows={rows} />
      <div className="dc-body">
        <h3>{app ? t("Put {bot}'s dashboard inside Discord", name) : t("{bot}'s dashboard opens inside Discord", name)}</h3>
        <p>{!app ? t("Nothing to set up. Members press the App Launcher and pick camelBot. {bot}'s pages open inside Discord.", name)
          : page && admin ? t("Members press the App Launcher next to the message box and pick {App}. {page} opens inside Discord, and admins get {adminPage} too.", { ...name, adminPage: admin.generated ? t("Settings") : admin.title })
          : page ? t("Members press the App Launcher next to the message box and pick {App}. {page} opens inside Discord.", name)
          : t("People press the App Launcher next to the message box and pick {App}. {bot}'s dashboard opens inside Discord.", name)}</p>
        <div className="dc-acts">{app ? <SetupAction bot={bot} status={status} onOpen={() => onSetup({})} /> : <>
          {add}
          <External tone="grey" onClick={settle} href={channel ? `https://discord.com/channels/${channel.guildId}/${channel.channelId}` : "https://discord.com/app"}>{t("Try it in Discord")}</External>
        </>}</div>
      </div>
    </>}
    {app && details && <SetupDetails bot={bot} app={app} owner={!collaborates(bot)} onClose={() => setDetails(false)} onStep={s => { setDetails(false); onSetup(s); }} />}
    {app && !collaborates(bot) && setup && <SetupWindow bot={bot} app={app} rows={rows} initial={setup} lastChecks={lastChecks} statuses={status}
      onMark={mark} onClose={() => onSetup(null)} />}
  </section>;
}
