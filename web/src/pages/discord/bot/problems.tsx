import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Info, Loader2, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { knownNameRefusal } from "@shared/known-names";
import { api, type Bot, type DiscordApp } from "@/api";
import { errorText, keys, useApp, useUpdateBot } from "@/api/queries";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { botProblem, notAddedNames, tokenResetSoon } from "@/lib/bot-problem";
import { useConfirmFocus } from "./confirm-focus";
import { ReachNotice } from "./reach";
import { useNewToken } from "./use-token";

import {T, useI18n} from "@/i18n";

/** A notice's small button, like the prototype's. */
export const small = "h-7 gap-1.5 px-2.5 text-[13px]";

/** Said to screen readers after a link that opens a new tab. */
const NewTab = () => <span className="sr-only">  <T source={"(opens in a new tab)"} /></span>;

export function Notice({ icon = "warn", text, children, ref }: { icon?: "warn" | "info"; text: string; children: ReactNode; ref?: RefObject<HTMLDivElement | null> }) {
  const Icon = icon === "warn" ? TriangleAlert : Info;
  return (
    // Focusable from script only, for when a fix replaces what had focus.
    <div ref={ref} tabIndex={-1} className="flex flex-wrap items-center gap-3 rounded-md border border-warning/35 bg-warning/10 px-4 py-3 text-sm text-foreground outline-none">
      <Icon aria-hidden className="size-[18px] shrink-0 text-warning" />
      <p className="min-w-[200px] flex-1">{text}</p>
      {children}
    </div>
  );
}

/**
 * What stops the bot answering, with the fix right in the notice (docs/discord-ui.md): above the tabs, so every tab
 * shows it, one at a time (`botProblem`). `servers` are its own app's servers, once known, and `waiting` those whose
 * Discord page was opened (`useAppServers`). Once a fix makes the notice go, focus moves to the next notice, or to
 * `onFixed`'s choice when there's none. The same goes when what had the focus in it goes by itself (its "Waiting for
 * Discord…" once the app joins, say), so the focus never falls to the page. `openToken` (a link's `fix=token`: the
 * offline notices') opens the token card's field at once. With none of these, `ReachNotice` says why messages may not
 * reach it (a channel it can't see, one its owner wrote in that it isn't added to, Message Content off: not while
 * `settingsOpen`, where Settings says that).
 */
export function BotProblems({ bot, servers, waiting, onWait, onSwitchApp, onFixed, openToken = false, settingsOpen = false }: {
  bot: Bot;
  servers: string[] | undefined;
  waiting: string[];
  onWait: (serverId: string) => void;
  onSwitchApp: () => void;
  onFixed: () => void;
  openToken?: boolean;
  settingsOpen?: boolean;
}) {
  const resume = useUpdateBot(bot.id);
  const problem = botProblem(bot, servers);
  const notice = useRef<HTMLDivElement>(null);
  const fixed = useRef(false);
  // What in the notice has the focus, if anything does.
  const focused = useRef<Element | null>(null);
  const toNext = () => {
    if (notice.current) notice.current.focus();
    else onFixed();
  };
  useEffect(() => {
    if (!fixed.current || problem?.kind === "token") return;
    fixed.current = false;
    toNext();
  }, [problem?.kind, onFixed]);
  // What had the focus was taken off the page by this render (not left by the person): the focus fell to the page.
  useEffect(() => {
    const was = focused.current;
    if (!was || was.isConnected) return;
    focused.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    toNext();
  });
  // Nothing stops it answering: whether messages reach it where they should.
  if (!problem) return <><SchedulePauses bot={bot} /><ReachNotice bot={bot} settingsOpen={settingsOpen} /></>;

  let shown: ReactNode;
  if (problem.kind === "deleted")
    shown = (
      <DeletedNotice
        key={bot.app!.id}
        ref={notice}
        bot={bot}
        appId={bot.app!.id}
        app={problem.app}
        onRemoved={() => {
          fixed.current = true;
        }}
      />
    );
  else if (problem.kind === "token")
    shown = (
      <TokenNotice
        key={bot.app!.id}
        ref={notice}
        bot={bot}
        appId={bot.app!.id}
        app={problem.app}
        open={openToken}
        onSaved={() => {
          fixed.current = true;
        }}
        onRemoved={() => {
          fixed.current = true;
        }}
      />
    );
  else if (problem.kind === "app_off")
    shown = (
      <Notice ref={notice} text={`Its Discord app is turned off, so ${bot.name} isn't answering. Switch to another app to keep it going.`}>
        <Button variant="blurple" className={small} onClick={onSwitchApp}>
           <T source={"Switch app"} /> </Button>
      </Notice>
    );
  else if (problem.kind === "disconnected")
    shown = (
      <Notice ref={notice} text={`${bot.name} isn't hearing messages right now: ${problem.app} lost its connection to Discord, and camel bots is reconnecting it by itself. Its slash commands still work.`}>
        {null}
      </Notice>
    );
  else if (problem.kind === "commands")
    shown = (
      <Notice ref={notice} text={problem.detail}>
        {problem.fixUrl ? (
          <Button asChild variant="blurple" className={small}>
            <a href={problem.fixUrl} target="_blank" rel="noreferrer">
               <T source={"Open the Developer Portal"} /> <ExternalLink aria-hidden className="size-3.5" />
              <NewTab />
            </a>
          </Button>
        ) : null}
      </Notice>
    );
  else if (problem.kind === "paused")
    shown = (
      <Notice ref={notice} icon="info" text={`${bot.name} is paused. It ignores messages and commands until you resume it.`}>
        <Button
          variant="blurple"
          className={small}
          disabled={resume.isPending}
          onClick={() => {
            fixed.current = true;
            resume.mutate({ paused: false }, { onSuccess: (next) => toast(`${next.name} is answering again`) });
          }}
        >
           <T source={"Resume"} /> </Button>
      </Notice>
    );
  else if (problem.kind === "not_added")
    shown = (
      <Notice
        ref={notice}
        text={`${bot.name} tried to post in ${notAddedNames(problem.channels)} but isn't added there, so ${problem.failures === 1 ? "an event" : `${problem.failures} events`} failed in the last day. Add it to that channel, or ask camel-builder to post in one of its own channels.`}
      >
        {null}
      </Notice>
    );
  else
    shown = (
      <Notice ref={notice} text={`${problem.app} isn't in ${problem.servers.map((server) => server.name).join(" or ")} yet, so it can't answer there.`}>
        <AddToServers appId={bot.app!.id} servers={problem.servers} waiting={waiting} onWait={onWait} />
      </Notice>
    );
  return (
    <div
      className="contents"
      onFocus={(event) => {
        focused.current = event.target;
      }}
      onBlur={(event) => {
        // Moved elsewhere on the page. (Removed, it has no next element: the effect above sees to that.)
        if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null;
      }}
    >
      <SchedulePauses bot={bot} />
      {shown}
    </div>
  );
}

/**
 * Its own app was deleted on Discord, so it can't come back: remove it right here (`RemoveApp`), and the app stops
 * counting toward the 5.
 */
function DeletedNotice({ bot, appId, app, onRemoved, ref }: { bot: Bot; appId: string; app: string; onRemoved: () => void; ref: RefObject<HTMLDivElement | null> }) {
  return (
    <Notice ref={ref} text={`${app} was deleted on Discord, so ${bot.name} can't answer under it. Remove it here: ${bot.name} keeps its code and history, and the app no longer counts toward your 5.`}>
      <RemoveApp bot={bot} appId={appId} app={app} onRemoved={onRemoved} />
    </Notice>
  );
}

/**
 * Remove its own app (DELETE /api/apps/{id}), after a question: the bot moves to Camel's app in no server, keeping its
 * code, versions and data. Offered once the app is deleted on Discord, and while it needs a new token (Discord may take
 * minutes to say it's deleted, and its owner shouldn't reach for Delete bot meanwhile). `label`: its button's words.
 */
export function RemoveApp({ bot, appId, app, onRemoved, label = "Remove app…", variant = "blurple" }: {
  bot: Bot;
  appId: string;
  app: string;
  onRemoved: () => void;
  label?: string;
  variant?: "blurple" | "grey";
}) {
  const client = useQueryClient();
  const [sure, setSure] = useState(false);
  const focus = useConfirmFocus();
  const question = useId();
  const remove = useMutation({
    mutationFn: () => api.disconnectApp(appId),
    onSuccess: async () => {
      client.setQueryData<DiscordApp[]>(keys.apps, (list) => list?.filter((candidate) => candidate.id !== appId));
      onRemoved();
      await Promise.all([client.invalidateQueries({ queryKey: keys.bot(bot.id), exact: true }), client.invalidateQueries({ queryKey: keys.bots, exact: true })]);
      // A name from its app that's a well-known bot's gives way to another on Camel's app, where it's the command: say so.
      const now = client.getQueryData<Bot>(keys.bot(bot.id))?.name ?? bot.name;
      const known = now === bot.name ? null : knownNameRefusal(bot.name);
      toast.success(
        known
          ? `${app} is removed. ${bot.name} is ${known.is}, so on Camel's app your bot is now ${now}, and its command is /${now}. You can change it in Settings, and add it to Discord to use it again.`
          : `${app} is removed. ${now} is on Camel's app now, in no server yet: add it to Discord to use it again.`,
      );
    },
  });
  if (!sure)
    return (
      <Button ref={focus.asker} variant={variant} className={small} onClick={() => setSure(true)}>
        {label}
      </Button>
    );
  return (
    <div role="group" aria-label={`Remove ${app}?`} className="grid basis-full gap-2 rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2.5 text-sm">
      <p id={question}>
        <strong className="text-dc-strong"><T source={"Remove"} /> {app}  <T source={"from Camel?"} /></strong> {bot.name}  <T source={"keeps its code and versions, and moves to Camel's app, in no server: add it to Discord again, or switch it to another of your apps."} /> </p>
      {remove.isError ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {errorText(remove.error)}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" className={small} disabled={remove.isPending} onClick={() => remove.mutate()}>
           <T source={"Remove it"} /> </Button>
        <Button
          ref={focus.safe}
          variant="text-link"
          className={small}
          aria-describedby={question}
          onClick={() => {
            focus.return();
            remove.reset();
            setSure(false);
          }}
        >
           <T source={"Keep it"} /> </Button>
      </div>
    </div>
  );
}

/**
 * Discord stopped accepting its app's token: a new one, pasted into the private token field right here. Or, when the app
 * was deleted on Discord (which looks the same until Discord's lookup says so), the app removed, keeping the bot.
 */
function TokenNotice({ bot, appId, app, open, onSaved, onRemoved, ref }: {
  bot: Bot;
  appId: string;
  app: string;
  open: boolean;
  onSaved: () => void;
  onRemoved: () => void;
  ref: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useI18n();
  // Refused soon after it was added: say why and how, with the field open, since that's the one thing to do.
  const soon = tokenResetSoon(app, bot.app?.tokenLastedMinutes);
  const [pasting, setPasting] = useState(open || !!soon);
  const newToken = useNewToken(appId, app);
  const save = async (token: string) => {
    await newToken(token);
    onSaved();
    setPasting(false);
    toast.success(
      `${bot.status === "paused" ? `New token saved. ${bot.name} stays paused until you resume it.` : `New token saved. ${bot.name} is answering again.`} Keep it private: don't reset it again.`,
    );
  };
  return (
    <Notice
      ref={ref}
      text={`${soon ?? `${app} isn't answering because Discord stopped accepting its token, the key Discord gives you for your app. Paste a new one to fix it. It keeps its channels.`} Deleted the app on Discord? Remove it instead: ${bot.name} keeps its code and versions.`}
    >
      {soon ? (
        <Button asChild variant="grey" className={small}>
          <a href={`https://discord.com/developers/applications/${appId}/bot`} target="_blank" rel="noreferrer">
             <T source={"Open its Bot page"} /> <ExternalLink aria-hidden className="size-3.5" />
            <NewTab />
          </a>
        </Button>
      ) : null}
      {pasting ? (
        <TokenField className="basis-full" appId={appId} submitLabel="Save" autoFocus onToken={save} onCancel={() => setPasting(false)} />
      ) : (
        <Button variant="blurple" className={small} onClick={() => setPasting(true)}>
           <T source={"Paste a new token"} /> </Button>
      )}
      <RemoveApp bot={bot} appId={appId} app={app} onRemoved={onRemoved} label={t("Remove app (keeps the bot)…")} variant="grey" />
    </Notice>
  );
}

/**
 * "Add to server ↗": Discord's page for adding the app to that server, in a new tab. Then "Waiting for Discord…", with
 * Try again (the page again) in case it was closed or cancelled; after a few minutes the link comes back.
 */
function AddToServers({ appId, servers, waiting, onWait }: { appId: string; servers: Array<{ id: string; name: string }>; waiting: string[]; onWait: (id: string) => void }) {
  const app = useApp(appId);
  const links = useQuery({
    queryKey: [...keys.app(appId), "install", servers.map((server) => server.id).join(",")],
    queryFn: () => Promise.all(servers.map((server) => api.appInstallUrl(app.data!, server.id))),
    enabled: !!app.data,
  });
  // The link that was clicked is replaced: its wait takes the focus, so it isn't lost.
  const opened = useRef<string | null>(null);
  const open = (id: string) => {
    opened.current = id;
    onWait(id);
  };
  return servers.map((server, index) => {
    const label = servers.length > 1 ? `Add to ${server.name}` : "Add to server";
    const href = links.data?.[index];
    if (waiting.includes(server.id))
      return (
        <span key={server.id} className="inline-flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px] text-muted-foreground">
          {/* It takes the focus from the link it replaced, which is how it's heard (no live region as well). */}
          <span
            data-slot="waiting"
            tabIndex={-1}
            ref={(element) => {
              if (element && opened.current === server.id) {
                opened.current = null;
                element.focus();
              }
            }}
            className="inline-flex items-center gap-1.5 outline-none"
          >
            <Loader2 aria-hidden className="size-3 animate-spin" />
             <T source={"Waiting for Discord"} />{servers.length > 1 ? ` (${server.name})` : ""}…
          </span>
          {href ? (
            <a href={href} target="_blank" rel="noreferrer" onClick={() => onWait(server.id)} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
               <T source={"Try again"} /> <NewTab />
            </a>
          ) : null}
        </span>
      );
    return href ? (
      <Button key={server.id} asChild variant="blurple" className={small}>
        <a href={href} target="_blank" rel="noreferrer" onClick={() => open(server.id)}>
          {label}
          <ExternalLink aria-hidden className="size-3.5" />
          <NewTab />
        </a>
      </Button>
    ) : (
      <Button key={server.id} variant="blurple" className={small} disabled>
        {label}
        <ExternalLink aria-hidden className="size-3.5" />
      </Button>
    );
  });
}

/** Always shown, including beside unrelated bot problems; Resume only changes the named schedule. */
function SchedulePauses({ bot }: { bot: Bot }) {
  const resume = useUpdateBot(bot.id);
  return <>{bot.pausedSchedules?.map(schedule => <Notice key={schedule.name}
    text={`Schedule “${schedule.name}” is paused after ${schedule.failures} failures in a day: ${schedule.reason}. Other features keep working. Ask camel-builder to fix it, or resume it.`}>
    <Button variant="blurple" className={small} disabled={resume.isPending}
      onClick={() => resume.mutate({ resumeSchedule: schedule.name }, { onSuccess: () => toast(`Schedule “${schedule.name}” resumed`), onError: error => toast.error(errorText(error)) })}>
       <T source={"Resume"} /> </Button>
  </Notice>)}</>;
}
