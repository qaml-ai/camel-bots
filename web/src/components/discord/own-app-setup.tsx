import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronRight, ExternalLink, Info, Loader2, RotateCw, TriangleAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api, type DiscordApp } from "@/api";
import { errorText, keys, storeApp, useApp, useAppGuilds, useApps } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { checksDone, PORTAL, portalPage, setupChecks, type SetupCheck } from "@/lib/app-setup";
import { cn } from "@/lib/utils";
import { CopyButton } from "./copy-button";
import {T, useI18n} from "@/i18n";

export { CopyButton } from "./copy-button";

/**
 * The guided setup for your own Discord app (docs/discord-ui.md, "Your own app"): what to click on Discord's developer
 * site, step by step, then live checks on the connected app (its token, endpoint, Code Grant, the intents, a server),
 * each with the one click that fixes it. The create flow, camel-builder's token card and /apps/new all show it.
 * The token itself is pasted in TokenField, which never keeps it.
 */

const strong = "font-semibold text-dc-strong";
/** How long Add to server waits for the bot to arrive before it offers the link again (as the bot page's does). */
const INVITE_WAIT_MS = 5 * 60_000;

/** One step: a number (a check once done) on a line down to the next. */
export function SetupStep({ n, state, title, last, keepBody, children }: {
  n: number;
  state: "done" | "todo" | "current";
  title: string;
  last?: boolean;
  /** Its body stays once it's done (the step that shows what was found). */
  keepBody?: boolean;
  children: ReactNode;
}) {
  return (
    <li className={cn("relative flex gap-3.5", !last && "pb-5")}>
      <span
        aria-hidden
        className={cn(
          "relative z-[1] grid size-7 flex-none place-items-center rounded-full bg-secondary text-[13px] font-bold text-foreground transition-colors",
          state === "current" && "bg-brand text-white",
          state === "done" && "bg-dc-green text-white",
        )}
      >
        {state === "done" ? <Check className="size-3.5" strokeWidth={3} /> : n}
      </span>
      <div className="grid min-w-0 flex-1 gap-1.5 pt-[3px]">
        <span className={cn("text-[15px] font-semibold text-dc-strong", state === "done" && "font-medium text-muted-foreground")}>
          {title}
          {state === "done" ? <span className="sr-only">  <T source={"(done)"} /></span> : null}
        </span>
        {state !== "done" || keepBody ? <div className="grid min-w-0 gap-2 text-sm text-foreground">{children}</div> : null}
      </div>
      {last ? null : <span aria-hidden className={cn("absolute top-8 bottom-1 left-[13.5px] w-px bg-input", state === "done" && "bg-success/50")} />}
    </li>
  );
}

const Portal = ({ href = PORTAL, children }: { href?: string; children: ReactNode }) => (
  <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-dc-link hover:underline">
    {children}
    <ExternalLink aria-hidden className="size-3" />
    <span className="sr-only">  <T source={"(opens in a new tab)"} /></span>
  </a>
);

/** Clicks, one per line, numbered. */
const Clicks = ({ children }: { children: ReactNode }) => <ol className="grid list-[lower-alpha] gap-1 pl-5 text-[13.5px] marker:text-muted-foreground">{children}</ol>;

/** Step 1's body: make the application, named `appName` (with a Copy button). */
export function CreateAppHelp({ appName }: { appName?: string }) {
  const { t } = useI18n();
  return (
    <Clicks>
      <li>
         <T source={"Open the"} /> <Portal><T source={"Discord Developer Portal"} /></Portal>  <T source={"and sign in with your Discord account."} /> </li>
      <li>
         <T source={"Click"} /> <b className={strong}><T source={"New Application"} /></b>  <T source={"(top right)."} /> </li>
      <li>
        {appName ? (
          <span className="inline-flex flex-wrap items-center gap-1.5">
             <T source={"Name it"} /> <b className={strong}>{appName}</b> <CopyButton text={appName} label={t("name")} />
          </span>
        ) : (
          <><T source={"Name it what people should see in Discord (you can change it later)."} /></>
        )}
      </li>
      <li>
         <T source={"Tick the box agreeing to Discord's terms, then click"} /> <b className={strong}><T source={"Create"} /></b><T source={". Discord may ask you to prove you're human."} /> </li>
    </Clicks>
  );
}

/** Step 2's body: reset and copy its bot token, and the two settings on that page to leave as they are. */
export function TokenHelp() {
  return (
    <>
      <Clicks>
        <li>
           <T source={"Click"} /> <b className={strong}><T source={"Bot"} /></b>  <T source={"in the menu on the left."} /> </li>
        <li>
           <T source={"Click"} /> <b className={strong}><T source={"Reset Token"} /></b><T source={", then"} /> <b className={strong}><T source={"Yes, do it!"} /></b>  <T source={"(Discord may ask for your password or 2FA code)."} /> </li>
        <li>
           <T source={"Click"} /> <b className={strong}><T source={"Copy"} /></b>  <T source={"under the new token. Discord shows it only once."} /> </li>
      </Clicks>
      <p className="text-[13px] text-muted-foreground">
         <T source={"On that page, leave"} /> <b className="text-foreground"><T source={"Public Bot"} /></b>  <T source={"on and"} /> <b className="text-foreground"><T source={"Requires OAuth2 Code Grant"} /></b>  <T source={"off. Skip the intent switches: we check them for you next."} /> </p>
    </>
  );
}

/**
 * Before the token field of a token request (camel-builder's card, or its page at /connect/<id>): the steps on Discord's
 * developer site, open for someone who has connected no app yet, folded away (one click) for someone who has. The whole
 * guide, with checks as they go, is /apps/new.
 */
export function NewAppSteps() {
  const { t } = useI18n();
  const apps = useApps();
  if (apps.isPending) return null;
  return (
    <Collapsible defaultOpen={!apps.data?.length}>
      <CollapsibleTrigger className="group inline-flex items-center gap-1 rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
         <T source={"Step by step on Discord's developer site"} /> <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-2">
        <ol className="grid">
          <SetupStep n={1} state="todo" title={t("Create an application")}>
            <CreateAppHelp />
          </SetupStep>
          <SetupStep n={2} state="todo" title={t("Copy its bot token")}>
            <TokenHelp />
          </SetupStep>
          <SetupStep n={3} state="current" title={t("Paste it below")} last>
            <span className="text-[13px] text-muted-foreground"><T source={"Then we check its settings and switch on what it needs."} /></span>
          </SetupStep>
        </ol>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** A token request's new app once connected: its live checks (intents one click each) and the button adding it to a server. */
export function LiveAppChecks({ app, codeGrant }: { app: DiscordApp; codeGrant: boolean }) {
  const live = useApp(app.id).data ?? app;
  return <AppChecks app={live} codeGrant={codeGrant} invite />;
}

/**
 * The live checks on a connected app: each row says what it is and, when something's left, the one click for it.
 * Intents switch on here, with the app's own token, as the portal's switches do; once an app needs Discord's review
 * for them (100 servers), the server says to use the portal, and a link goes there. Check again reads the app from
 * Discord again (a change made in the portal). `invite`: it also asks for a server, with an Add to server button that
 * opens Discord's screen in a new tab, then watches for the bot to arrive.
 */
export function AppChecks({ app, codeGrant, reads, invite }: {
  app: DiscordApp;
  /** Its bot reads ordinary messages: without Message Content it misses them, so that's a warning. */
  reads?: boolean;
  /** Its token check found Requires OAuth2 Code Grant on (only a token check reads it: fixed, the token is pasted again). */
  codeGrant?: boolean;
  invite?: boolean;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  // Since Add to server was clicked: Discord is asked every few seconds until the bot is there, for a few minutes.
  const [waiting, setWaiting] = useState(false);
  const guilds = useAppGuilds(invite ? app.id : null, waiting);
  const servers = invite ? guilds.data?.length : undefined;
  useEffect(() => {
    if (servers) setWaiting(false);
  }, [servers]);
  useEffect(() => {
    if (!waiting) return;
    const stop = window.setTimeout(() => setWaiting(false), INVITE_WAIT_MS);
    return () => window.clearTimeout(stop);
  }, [waiting]);
  // Ready before it's clicked: a tab opened after a wait would be a popup the browser blocks.
  const inviteLink = useQuery({ queryKey: [...keys.app(app.id), "install"], queryFn: () => api.appInstallUrl(app), enabled: !!invite });
  const checks = setupChecks(app, { codeGrant, reads, servers });
  const { done, of } = checksDone(checks);
  const turnOn = useMutation({
    mutationFn: (which: "message-content" | "server-members") => (which === "message-content" ? api.enableMessageContent(app.id) : api.enableServerMembers(app.id)),
    onSuccess: (updated) => storeApp(client, updated),
  });
  const recheck = useMutation({
    mutationFn: () => api.refreshApp(app.id),
    onSuccess: (updated) => {
      storeApp(client, updated);
      if (invite) void guilds.refetch();
    },
  });
  const both = checks.filter((check) => check.state !== "ok" && (check.action === "message-content" || check.action === "server-members"));

  const action = (check: SetupCheck) => {
    if (check.action === "message-content" || check.action === "server-members") {
      const busy = turnOn.isPending && turnOn.variables === check.action;
      return (
        <Button variant="blurple" size="sm" className="h-7 px-2.5 text-[13px]" disabled={turnOn.isPending} onClick={() => turnOn.mutate(check.action as "message-content" | "server-members")}>
          {busy ? <Loader2 className="animate-spin" /> : null}
           <T source={"Turn on"} /> </Button>
      );
    }
    if (check.action === "bot-page")
      return (
        <Button asChild variant="grey" size="sm" className="h-7 px-2.5 text-[13px]">
          <a href={portalPage(app.id)} target="_blank" rel="noreferrer">
             <T source={"Open Bot page"} /> </a>
        </Button>
      );
    if (check.action === "invite") {
      const href = inviteLink.data;
      if (waiting)
        return (
          <span className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-muted-foreground">
            <span data-slot="waiting" className="inline-flex items-center gap-1.5">
              <Loader2 aria-hidden className="size-3 animate-spin" />
               <T source={"Waiting for Discord…"} /> </span>
            {href ? (
              <a href={href} target="_blank" rel="noreferrer" className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
                 <T source={"Try again"} /><span className="sr-only">  <T source={"(opens in a new tab)"} /></span>
              </a>
            ) : null}
          </span>
        );
      return href ? (
        <Button asChild variant="blurple" size="sm" className="h-7 gap-1 px-2.5 text-[13px]">
          <a href={href} target="_blank" rel="noreferrer" onClick={() => setWaiting(true)}>
             <T source={"Add to server"} /> <ExternalLink aria-hidden className="size-3" />
            <span className="sr-only">  <T source={"(opens in a new tab)"} /></span>
          </a>
        </Button>
      ) : (
        <Button variant="blurple" size="sm" className="h-7 px-2.5 text-[13px]" disabled>
           <T source={"Add to server"} /> </Button>
      );
    }
    return null;
  };

  return (
    <div data-slot="app-checks" className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-muted-foreground" aria-live="polite">
          {done === of ? translateMessage("Everything's set up") : translateMessage("{value1} of {value2} set up", { value1: done, value2: of })}
        </span>
        <span className="flex flex-wrap items-center gap-2">
          {both.length === 2 ? (
            <Button
              variant="grey"
              size="sm"
              className="h-7 px-2.5 text-[13px]"
              disabled={turnOn.isPending}
              onClick={() => void turnOn.mutateAsync("message-content").then(() => turnOn.mutate("server-members"), () => undefined)}
            >
               <T source={"Turn both on"} /> </Button>
          ) : null}
          <Button variant="text-link" size="sm" className="h-7 gap-1 px-1.5 text-[13px] text-dc-link" disabled={recheck.isPending} onClick={() => recheck.mutate()}>
            <RotateCw aria-hidden className={cn("size-3.5", recheck.isPending && "animate-spin")} />
             <T source={"Check again"} /> </Button>
        </span>
      </div>
      <ul className="grid divide-y divide-border overflow-hidden rounded-lg border bg-card">
        {checks.map((check) => (
          <li key={check.id} data-check={check.id} data-state={check.state} className="flex items-start gap-3 px-3.5 py-2.5 max-md:flex-wrap max-md:gap-y-2 max-md:px-3">
            <span
              className={cn(
                "mt-0.5 grid size-5 flex-none place-items-center rounded-full",
                check.state === "ok" && "bg-dc-green text-white",
                check.state === "todo" && "bg-brand/18 text-dc-blurple-text",
                check.state === "warn" && "bg-warning text-[#1a1a1e]",
                check.state === "info" && "text-muted-foreground",
              )}
            >
              {check.state === "ok" ? <Check aria-label={t("Done")} className="size-3.5" strokeWidth={3} />
                : check.state === "todo" ? <span aria-label={t("To do")} className="size-2 rounded-full bg-current" />
                  : check.state === "warn" ? <TriangleAlert aria-label={t("Needs fixing")} className="size-3.5" />
                    : <Info aria-label={t("Nothing to do")} className="size-3.5" />}
            </span>
            <span className="grid min-w-0 flex-1 gap-0.5">
              <span className="text-sm font-medium text-dc-strong">{check.title}</span>
              <span className="text-[13px] text-muted-foreground">{check.detail}</span>
            </span>
            {action(check) ? <span className="flex-none self-center max-md:basis-full max-md:pl-8">{action(check)}</span> : null}
          </li>
        ))}
      </ul>
      {turnOn.isError ? (
        <p role="alert" className="text-sm text-dc-red-text">
          {errorText(turnOn.error)} <Portal href={portalPage(app.id)}><T source={"Open its Bot page"} /></Portal>
        </p>
      ) : null}
      {recheck.isError ? (
        <p role="alert" className="text-sm text-dc-red-text">
          {errorText(recheck.error)}
        </p>
      ) : null}
      {inviteLink.isError ? (
        <p role="alert" className="text-sm text-dc-red-text">
          {errorText(inviteLink.error)}
        </p>
      ) : null}
    </div>
  );
}
