import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, Info, Loader2, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api, type Bot } from "@/api";
import type { BotPageSummary } from "@/api/pages";
import { keys, storeApp } from "@/api/queries";
import { Markdown } from "@/components/markdown";
import { formatMessage, useI18n } from "@/i18n";
import { GuildIcon } from "@/pages/bot/add/pickers";
import { toast } from "sonner";
import { bestServer, firstStep, memberPage, portal, type OwnApp, type Setup, type Status, type Step } from "./logic";
import { Bars, External, Line, Tick, useSetupLinks, Window } from "./parts";
import { SecretBox } from "./secret-box";
import { DiscordSketch, PortalSketch } from "./sketches";

function CopyField({ value, onCopied }: { value: string; onCopied?: () => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      onCopied?.();
    } catch { toast.error(t("Couldn't copy: select the link and copy it.")); }
  };
  return <div className="cf">
    <input className="v" value={value} aria-label={value} readOnly onFocus={e => e.target.select()} />
    <button type="button" className={`btn ${copied ? "done" : "blurple"}`} onClick={() => void copy()}>
      {copied && <Check aria-hidden size={14} />}{copied ? t("Copied") : t("Copy")}
    </button>
  </div>;
}

function Heading({ step, title, why, children }: { step: Step; title: string; why: string; children: ReactNode }) {
  const { t } = useI18n();
  return <div><div className="eyebrow">{t("Step {n} of 4", { n: step })}</div><h3 className="st-title">{title}</h3><p className="st-why">{why}</p><div className="st-act">{children}</div></div>;
}

function Mapping({ bot, app, marked, onMark }: { bot: Bot; app: OwnApp; marked: boolean; onMark: () => void }) {
  const { t } = useI18n();
  const { mapping } = useSetupLinks(app.id);
  return <><Heading step={1} title={t("Add camelBots' link")} why={t("This tells Discord where {bot}'s pages live.", { bot: bot.name })}>
    <External href={portal(app.id) + "/embedded/url-mappings"} tone={marked ? "grey" : "blurple"}>{t("Open URL Mappings")}</External></Heading>
    <PortalSketch step={1} app={app} />
    <ol className="lines"><Line letter="A"><p><Markdown text={t("In the left menu, under **Activities**, pick **URL Mappings**.")} /></p></Line>
      <Line letter="B"><p><Markdown text={t("In the row with PREFIX **/**, paste this into **TARGET**.")} /></p><CopyField value={mapping} onCopied={onMark} />
        <span className="hint">{t("Paste it as it is, with no https:// in front.")}</span></Line>
      <Line letter="C"><p><Markdown text={t("Press **Save Changes**.")} /></p></Line></ol>
    <div className="check"><Info size={16} /><span>{t("We can't see this one from here. Step 4 checks it.")}</span></div>
  </>;
}

function Activities({ app, botId, lastCheck }: { app: OwnApp; botId: string; lastCheck: { current: number } }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [result, setResult] = useState<"waiting" | "checking" | "checked" | "failed">("waiting");
  const busy = useRef(false);
  const check = useCallback(async () => {
    if (busy.current || Date.now() - lastCheck.current < 5000) return;
    lastCheck.current = Date.now();
    busy.current = true;
    setResult("checking");
    try {
      await api.refreshApp(app.id);
      await client.invalidateQueries({ queryKey: keys.bot(botId), exact: true }, { throwOnError: true });
      setResult("checked");
    } catch { setResult("failed"); }
    finally { busy.current = false; }
  }, [app.id, botId, client, lastCheck]);
  useEffect(() => {
    const focus = () => { if (document.visibilityState === "visible") void check(); };
    window.addEventListener("focus", focus);
    document.addEventListener("visibilitychange", focus);
    return () => { window.removeEventListener("focus", focus); document.removeEventListener("visibilitychange", focus); };
  }, [check]);
  const on = app.activity?.on;
  const checking = result === "checking";
  const failed = result === "failed";
  const off = !on && result === "checked";
  return <><Heading step={2} title={t("Turn on Activities")} why={t("This lets {App} open as an app inside Discord.", { App: app.name })}>
    <External href={portal(app.id) + "/embedded/settings"} tone={on ? "grey" : "blurple"}>{t("Open Activities Settings")}</External></Heading>
    <PortalSketch step={2} app={app} />
    <ol className="lines"><Line letter="A"><p><Markdown text={t("In the left menu, under **Activities**, pick **Settings**.")} /></p></Line>
      <Line letter="B"><p><Markdown text={t("Turn on **Enable Activities**. Discord asks about a Launch command. Press **Confirm**, then **Save Changes**.")} /></p>
        <span className="hint"><Markdown text={t("Can't turn it on? Do step 1 first and press **Save Changes**.")} /></span></Line>
      <Line letter="C"><p>{t("Tick iOS and Android too, so phones can open it. Leave the other boxes as they are.")}</p></Line></ol>
    <div role="status" className={`check ${failed || off ? "off" : on ? "ok" : ""}`}>
      {checking ? <Loader2 className="animate-spin" size={16} /> : failed || off ? <TriangleAlert size={16} /> : on ? <Tick /> : <span className="ring" />}
      <div className="grow">{failed ? t("Couldn't check. Try again.") : on ? <><b>{t("Activities are on for {App}.", { App: app.name })}</b><span>{t("Did you tick iOS and Android? Discord doesn't tell us those.")}</span></>
        : off ? t("Not on yet. Turn on Enable Activities, then check again.") : t("We check as soon as you come back to this tab.")}</div>
      {(!on || failed) && <button className="btn tile sm" disabled={checking} onClick={() => void check()}>{t("Check now")}</button>}
    </div></>;
}

function Secret({ app, botId, admin, replace }: { app: OwnApp; botId: string; admin: boolean; replace?: boolean }) {
  const { t } = useI18n();
  const { redirect: redirectUri } = useSetupLinks(app.id);
  const client = useQueryClient();
  const [replacing, setReplacing] = useState(!!replace);
  const [saved, setSaved] = useState(false);
  const [caught, setCaught] = useState(false);
  const vars = { App: app.name };
  const hasSecret = !!(app.activity?.clientSecret ?? app.oneScreenInstall) && !replacing && !saved;
  const redirected = app.activity?.redirect === "ours";
  const complete = hasSecret && (redirected || app.activity?.redirect === "other" || app.activity?.seen);
  const save = async (value: string) => {
    const fresh = await api.setAppClientSecret(app.id, value);
    setSaved(true);
    storeApp(client, fresh);
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    // A successful save stands even if Discord is unavailable for the separate redirect check.
    try { await api.refreshApp(app.id); }
    catch { /* Discord already accepted the secret. Keep the last known redirect. */ }
    await client.invalidateQueries({ queryKey: keys.bot(botId), exact: true });
  };
  return <><Heading step={3} title={t("Add {App}'s Client Secret", vars)} why={admin
    ? t("camelBots uses it to see who opened the dashboard, so only admins get Settings.")
    : t("camelBots uses it to see who opened the dashboard, so each person sees the right pages.")}>
    <External href={portal(app.id) + "/oauth2"} tone={saved || complete ? "grey" : "blurple"}>{t("Open OAuth2")}</External></Heading>
    <PortalSketch app={app} step={3} caughtId={caught} hasSecret={hasSecret} />
    <ol className="lines"><Line letter="A" done={redirected}>{redirected ? <p className="tick">{t("Discord has the redirect.")}</p> : <>
      <p>{app.activity?.redirect === "other" ? t("{App} has a different redirect. Add this one too, so Add to Discord takes one screen.", vars)
        : <Markdown text={t("Open **OAuth2** in the left menu. Under **Redirects**, add this link.")} />}</p>
      <CopyField value={redirectUri} /><p><Markdown text={t("Then press **Save Changes**.")} /></p></>}</Line>
      <Line letter="B" done={hasSecret}>{hasSecret ? <p><span className="tick">{t("camelBots already has {App}'s Client Secret.", vars)}</span>{" "}
        <button className="quiet" onClick={() => setReplacing(true)}>{t("Replace it")}</button></p> : <>
        <p><Markdown text={t("Under **Client Secret**, press **Reset Secret** and confirm. Copy the new secret and paste it here.")} /></p>
        {saved ? <div className="saved" role="status"><Tick />{t("{App}'s Client Secret is saved. Discord accepted it.", vars)}</div> : <>
          <span className="hint">{t("{App} keeps running. Anything else that uses the old secret stops working.", vars)}</span>
          <SecretBox appName={app.name} onSecret={save} onClientId={setCaught} /></>}</>}</Line></ol>
  </>;
}

function OpenOnce({ bot, app, go }: { bot: Bot; app: OwnApp; go: (step: Step) => void }) {
  const { t, number } = useI18n();
  const { mapping } = useSetupLinks(app.id);
  const [help, setHelp] = useState(false);
  const guilds = useQuery({ queryKey: keys.appGuilds(app.id), queryFn: () => api.appGuilds(app.id) });
  const { refetch } = useQuery({ queryKey: keys.bot(bot.id), queryFn: () => api.bot(bot.id), refetchInterval: 4000, refetchOnWindowFocus: "always" });
  useEffect(() => {
    const focus = () => { void refetch({ cancelRefetch: false }); };
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, [refetch]);
  useEffect(() => {
    if (import.meta.env.VITE_API === "mock") void import("@/api/mock").then(mock => mock.openMockActivity(bot.id));
  }, [bot.id]);
  const server = bestServer(guilds.data ?? []);
  const vars = { App: app.name };
  return <><Heading step={4} title={t("Open it once in Discord")} why={t("This shows it works, and checks step 1 too.")}>
    {server ? <div className="srv"><GuildIcon guild={{ name: server.name, iconUrl: null }} className="ini" /><div className="t"><b>{server.name}</b> <span>{t("· {n} members", { n: number(server.memberCount) })}</span></div>
      <External href={`https://discord.com/channels/${server.id}`}>{t("Open in Discord")}</External></div>
      : <div className="nosmall">{!!guilds.data?.length && guilds.data.every(g => g.memberCount !== undefined) && <span>{t("All of {App}'s servers have 25 members or more. Make a small test server, or add {App} to one.", vars)}</span>}
        <External href="https://discord.com/app">{t("Open Discord")}</External></div>}</Heading>
    <DiscordSketch bot={bot} /><ol className="lines"><Line letter="A"><p>{t("Go to a server with {App} that has fewer than 25 members.", vars)}</p></Line>
      <Line letter="B"><p className="only-d"><Markdown text={t("Press the **App Launcher** by the message box.")} /></p><p className="only-m"><Markdown text={t("Press the **App Launcher** at the left of the message box.")} /></p></Line>
      <Line letter="C"><p><Markdown text={t("Pick **{App}**, then press **Launch**. Discord shows its Heads Up notice over it at first. That's normal until Discord verifies {App}.")} plain={text => formatMessage(text, vars)} /></p></Line></ol>
    <div className="check" role="status">{app.activity?.seen ? <><Tick />{t("It opened once, so it works.")}</> : <><span className="pulse" />{t("Waiting for {App} to open in Discord. This ticks by itself.", vars)}</>}</div>
    <div className="fold2"><button className="sum" aria-expanded={help} onClick={() => setHelp(!help)}><ChevronRight size={14} className={help ? "rotate-90" : ""} />{t("Didn't open?")}</button>
      {help && <ul className="helps"><li><b>{t("{App} isn't in the App Launcher.", vars)}</b>{t("Use a server with {App} in it and fewer than 25 members. Check step 2 is still on.", vars)}{" "}<button className="link" onClick={() => go(2)}>{t("Show step 2")}</button></li>
        <li><b>{t("It opens, but shows an error or nothing.")}</b>{t("Check the TARGET from step 1 is {target}, with nothing in front.", { target: mapping })}{" "}<button className="link" onClick={() => go(1)}>{t("Show step 1")}</button></li></ul>}</div>
  </>;
}

export function SetupWindow({ bot, app, rows, initial, statuses, lastCheck, onMark, onClose }: {
  bot: Bot; app: OwnApp; rows: BotPageSummary[]; initial: Setup; statuses: Status[]; lastCheck: { current: number }; onMark: () => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const [step, setStep] = useState<Step>(() => initial.step ?? firstStep(statuses));
  const [replace, setReplace] = useState(!!initial.replace);
  const go = (nextStep: Step) => { setReplace(false); setStep(nextStep); };
  const wasSeen = useRef(!!app.activity?.seen);
  const finished = !wasSeen.current && !!app.activity?.seen;
  const page = memberPage(rows);
  const vars = { bot: bot.name, App: app.name, page: page?.title ?? "" };
  const done = statuses[step - 1] !== "todo";
  const next = () => {
    if (step === 4 || finished) { onClose(); return; }
    if (step === 1) onMark();
    go((step + 1) as Step);
  };
  return <Window bot={bot} bodyKey={step} finished={finished} title={finished ? t("It works") : t("Put {bot}'s dashboard inside Discord", vars)}
    description={finished ? t("{bot}'s dashboard just opened inside Discord, as {App}. Everything is set up.", vars)
      : page ? t("So people can open {page} without leaving Discord.", vars) : t("So people can open {bot}'s dashboard without leaving Discord.", vars)}
    progress={<Bars statuses={finished ? ["checked", "checked", "checked", "checked"] : statuses} step={step} />}
    onClose={onClose} onBack={step > 1 && !finished ? () => go((step - 1) as Step) : undefined}
    footer={<div className="right"><button className={`btn ${finished || (done && step < 4) ? "blurple" : "grey"}`} onClick={next}>
      {finished ? t("Done") : step === 4 ? t("Finish later") : t("Next")}</button></div>}>
    {step === 1 && <Mapping bot={bot} app={app} marked={done} onMark={onMark} />}
    {step === 2 && <Activities app={app} botId={bot.id} lastCheck={lastCheck} />}
    {step === 3 && <Secret app={app} botId={bot.id} admin={rows.some(r => r.access === "guildAdmin")} replace={replace} />}
    {step === 4 && <OpenOnce bot={bot} app={app} go={go} />}
  </Window>;
}
