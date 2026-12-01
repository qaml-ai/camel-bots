import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Loader2, Lock, Plus } from "lucide-react";
import { useEffect, useId, useReducer, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot, type DiscordApp } from "@/api";
import { appsUnavailable, errorText, keys, storeApp, storeBot, useAppGuilds, useApps, useBots, useCamelBot, useGuilds, useMe, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelLimitsNote } from "@/components/discord/camel-limits-note";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { PlanBadge, useOwnAppPlanLine } from "@/components/discord/own-app-plan";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MAX_APPS } from "@/lib/app-setup";
import { switchPlan } from "@/lib/bot-settings";
import { commandText } from "@/lib/commands";
import { otherLooks } from "@/lib/look-shown";
import { openOwnAppPaywall, ownAppLimit } from "@/lib/own-app-room";
import { cn } from "@/lib/utils";
import { useFirstCommand } from "./channels";
import { useConfirmFocus } from "./confirm-focus";
import { small } from "./problems";
import { AppTag, StatusChip } from "./settings";
import { useNewToken } from "./use-token";

import {T, useI18n} from "@/i18n";

/**
 * Why a switch didn't go through, plainly: the server's own words for a conflict (409: the app runs another bot, or
 * needs a new token, or a name clashes), and for a move that stands although a step after it failed (502, 422).
 */
const switchError = (error: unknown) => (error instanceof ApiError && [409, 422, 502].includes(error.status) ? error.message : errorText(error));

/**
 * A switch that went through although syncing its commands after it didn't (src/api/bots.ts `refused`): the server's
 * message starts "The bot moved", and says when moving it there again retries (a 502 from Discord; not a 422, its
 * commands themselves, nor its old app's commands).
 */
function movedAnyway(error: unknown): { retry: boolean } | null {
  if (!(error instanceof ApiError) || (error.status !== 502 && error.status !== 422) || !error.message.startsWith("The bot moved")) return null;
  return { retry: error.status === 502 && error.message.includes("Move it there again to retry") };
}

/**
 * What the last step says after a move that stands but can't be retried: the server's words, and for its commands
 * (a 422 `manifest_invalid`) the usual next step, as `errorText` gives it.
 */
function incompleteText(error: unknown): string {
  const said = switchError(error).replace(/([^.])$/, "$1.");
  return error instanceof ApiError && error.code === "manifest_invalid" ? translateText("{value1} Ask camel-builder to fix its commands.", { value1: String(said) }) : said;
}

/**
 * What the switch changes, said before it: who its replies come from, what happens to its look in Discord (Look in
 * Discord, Camel's app only), and back on Camel's app, what it gives up. A server shows a bot's look only while the bot
 * is on Camel's app, so on its own app the look is kept but unused, and back on Camel's app it's used again
 * (src/discord/server-profiles.ts, `desired`). `camelBot`: Camel's app's own Discord user's name.
 */
function switchNotes(from: Bot["app"], to: DiscordApp | null, hasLook: boolean, camelBot: string): string[] {
  const was = from?.name ?? camelBot;
  if (!from && to)
    return hasLook
      ? [translateText("Replies come from {value1}, with its name and picture everywhere, DMs too.", { value1: String(to.name) }), "Its look in Discord stays saved: switch back to Camel's app and it's used again."]
      : [translateText("Replies come from {value1} instead of {value2}, everywhere, DMs too.", { value1: String(to.name), value2: String(camelBot) })];
  if (from && !to)
    return [
      hasLook ? translateText("Replies come from {value1} instead of {value2}, with its saved look in its servers. DMs show {value3}.", { value1: String(camelBot), value2: String(was), value3: String(camelBot) }) : translateText("Replies come from {value1} instead of {value2}.", { value1: String(camelBot), value2: String(was) }),
      ...(hasLook ? [] : ["You can give it its own look in its servers in Settings, under Look in Discord."]),
      "Other people can't add it to their servers anymore: only you can.",
      "In a server with other Camel bots, they all show one look: the first one added there with a look of its own.",
    ];
  return [translateText("Replies come from {value1} instead of {value2}.", { value1: String(to?.name ?? camelBot), value2: String(was) })];
}

const CAMEL = "camel";
const NEW = "new";
const PORTAL = "https://discord.com/developers/applications";

/** The bot as it was when the switch was asked for. */
type Before = { name: string; app: Bot["app"] };

/**
 * The Switch app picker (docs/discord-ui.md): which Discord app a bot runs on, Camel's or one of the person's, one app
 * per bot. It opens on the app it uses now ("Current"), so a careless tap changes nothing; then what switching changes, and
 * the servers its new app still needs adding to (PUT /api/bots/{id}/app). Another app is connected right in its row.
 */
export function SwitchAppDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open ? <Picker bot={bot} onClose={() => onOpenChange(false)} /> : null}
    </Dialog>
  );
}

function Picker({ bot, onClose }: { bot: Bot; onClose: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const apps = useApps();
  const bots = useBots();
  const me = useMe().data;
  const planLine = useOwnAppPlanLine();
  const command = useFirstCommand(bot);
  // Its look on Camel's app (Look in Discord): kept while it's on its own app, and used again back on Camel's app
  // (src/discord/server-profiles.ts: its servers only show a Camel's-app bot's look). Read again after the switch.
  const lookQuery = useServerProfile(bot.id);
  const hasLook = !!lookQuery.data?.profile;
  const camel = useCamelBot();
  const current = bot.app?.id ?? CAMEL;
  const [step, setStep] = useState<"app" | "confirm" | "done">("app");
  const [choice, setChoice] = useState(current);
  // Picked with a click (or Space): a token field under it takes the focus. Arrowing through the rows only selects.
  const [grab, setGrab] = useState(false);
  // An unused app's Disconnect asks in its row; the footer waits meanwhile.
  const [confirming, setConfirming] = useState<string | null>(null);
  // What the confirm and the last step say: the bot as it was when Continue was pressed, which stays so even once it
  // has moved (a move that stands although a step after it failed changes the bot under them).
  const [before, setBefore] = useState<Before | null>(null);
  // A move that stands, with something after it that moving again won't fix: the last step says what.
  const [incomplete, setIncomplete] = useState<string | null>(null);
  const [retryingApps, setRetryingApps] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  const group = useRef<HTMLDivElement>(null);
  // Each step's first line, which takes the focus when the step changes (so a second Enter can't act on the next step).
  const lead = useRef<HTMLDivElement>(null);
  const confirmFocus = useConfirmFocus();
  const question = useId();
  // Focus to move once what it's for is on screen: tried after each render until it can be (it says false till then).
  const next = useRef<(() => boolean) | null>(null);
  const [, rendered] = useReducer((count: number) => count + 1, 0);
  const later = (focus: () => boolean) => {
    next.current = focus;
    rendered();
  };
  useEffect(() => {
    if (next.current?.() !== false) next.current = null;
  });

  const all = apps.data ?? [];
  // Apps deleted on Discord don't count toward the limit.
  const counted = all.filter((app) => app.status !== "deleted").length;
  const full = counted >= MAX_APPS;
  // No room on their plan for another app: Connect your own app shows the plan it comes with, and opens the paywall.
  // Their apps that run no bot are rows of their own.
  const planFull = ownAppLimit(me, apps.data);
  const max = Math.min(me?.ownApps?.limit ?? MAX_APPS, MAX_APPS);
  // Own apps aren't offered here: Camel's app is the only one, and there's nothing to connect.
  const noOwnApps = appsUnavailable(apps.error);
  const appsFailed = (apps.isError && !noOwnApps) || retryingApps;
  const picked = all.find((app) => app.id === choice);
  const target = choice === CAMEL ? null : picked ?? null;
  const usedBy = (app: DiscordApp) => (bots.data ?? []).find((candidate) => candidate.app?.id === app.id) ?? null;
  // An unused app that needs a new token says what a token is in its row; else Connect your own app does.
  const tokenSaid = all.some((app) => app.status === "needs_token" && !usedBy(app));
  const others = (bots.data ?? []).filter((candidate) => candidate.id !== bot.id).map((candidate) => candidate.name);

  const radio = (id: string) => group.current?.querySelector<HTMLElement>(`[role="radio"][data-row="${id}"]`);
  const focusOn = (element: HTMLElement | null | undefined) => {
    element?.focus();
    return !!element;
  };
  const focusPicked = () => focusOn(group.current?.querySelector<HTMLElement>('[role="radio"][tabindex="0"]') ?? content.current);
  // Opened before its apps were known: the app it uses now takes the focus once they are.
  useEffect(() => {
    if (apps.data && document.activeElement === content.current) focusPicked();
  }, [apps.data]);
  const shown = useRef(step);
  useEffect(() => {
    if (shown.current === step) return;
    shown.current = step;
    if (step === "app") focusPicked();
    else lead.current?.focus();
  }, [step]);

  const pick = (id: string, byClick: boolean) => {
    setChoice(id);
    setGrab(byClick);
  };
  const toConfirm = () => {
    setBefore({ name: bot.name, app: bot.app });
    move.reset();
    setStep("confirm");
  };
  const move = useMutation({
    mutationFn: () => api.setBotApp(bot.id, choice === CAMEL ? null : choice),
    onSuccess: (moved) => {
      storeBot(client, moved);
      void client.invalidateQueries({ queryKey: keys.apps });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      // Which of its servers show its look now (none while it's on its own app).
      void client.invalidateQueries({ queryKey: keys.serverProfile(bot.id) });
      // Its page: on its own app it has one at a fixed address, on Camel's app only while its link is on.
      void client.invalidateQueries({ queryKey: keys.publicLink(bot.id) });
      setIncomplete(null);
      setStep("done");
    },
    // A move that stands: what's shown follows the server (waited for, so the bot shown is the moved one).
    onError: async (error) => {
      const stands = movedAnyway(error);
      await Promise.all([
        client.invalidateQueries({ queryKey: keys.bot(bot.id), exact: true }),
        client.invalidateQueries({ queryKey: keys.publicLink(bot.id) }),
        stands ? client.invalidateQueries({ queryKey: keys.apps }) : null,
        stands ? client.invalidateQueries({ queryKey: keys.bots, exact: true }) : null,
      ]);
      if (stands && !stands.retry) {
        setIncomplete(incompleteText(error));
        setStep("done");
      }
    },
  });
  const disconnect = useMutation({
    mutationFn: (app: DiscordApp) => api.disconnectApp(app.id),
    onSuccess: (_result, app) => {
      client.setQueryData<DiscordApp[]>(keys.apps, (list) => list?.filter((candidate) => candidate.id !== app.id));
      setConfirming(null);
      pick(current, false);
      later(focusPicked);
    },
  });
  /** Another app, connected right here with its token; then it's picked, and switching to it is the next step. */
  const connect = async (token: string) => {
    const app = await api.connectApp(token);
    storeApp(client, app);
    void client.invalidateQueries({ queryKey: keys.apps, exact: true });
    toast.success(translateText("{value1} is connected", { value1: String(app.name) }));
    const free = (!app.botId || app.botId === bot.id) && app.status === "ready";
    if (app.id === current || !free) {
      // Already this bot's, or running another bot: it's in the list, with what it's doing.
      pick(current, false);
      later(() => focusOn(radio(app.id)));
      return;
    }
    pick(app.id, false);
    toConfirm();
  };
  const retryApps = async () => {
    setRetryingApps(true);
    const result = await apps.refetch();
    setRetryingApps(false);
    if (result.data) later(focusPicked);
  };

  let body: ReactNode;
  let footer: ReactNode;
  if (step === "app") {
    const cmd = command ?? "help";
    const rows = [
      // Back on Camel's app it keeps its name, and its commands go under it.
      {
        id: CAMEL,
        picture: <CamelAvatar className="size-10" />,
        name: <><T source={"Camel's app"} /></>,
        sub: translateText("Custom name and picture in your servers. Commands like {value1}.", { value1: String(commandText({ name: bot.name, app: null }, cmd)) }),
        pickable: true,
        app: null as DiscordApp | null,
        upsell: false,
      },
      ...all.map((app) => {
        const user = usedBy(app);
        const sub =
          app.status === "deleted"
            ? translateText("Deleted on Discord, so it can't be used again{value1}. Removing it frees its place.", { value1: String((user ? translateText(" ({value1} app)", { value1: String((user.id === bot.id ? translateText("this bot's") : translateText("your {value1} bot's", { value1: String(user.name) }))) }) : "")) })
            : user?.id === bot.id
            ? translateText("Your own app, used by this bot. Replies as {value1} everywhere, DMs too. Commands like /{value2}.", { value1: String(app.name), value2: String(cmd) })
            : user
              ? translateText("Your own app, used by your {value1} bot. One app runs one bot.", { value1: String(user.name) })
              : app.status === "needs_token"
                ? "Your own app, not used by a bot. Discord stopped accepting its token, the key Discord gives you for your app. Paste a new one to use it."
                : app.status === "disabled"
                  ? "Your own app, not used by a bot. It's turned off right now."
                  : translateText("Your own app, not used by a bot. Replies as {value1} everywhere, DMs too. Commands like /{value2}.", { value1: String(app.name), value2: String(cmd) });
        return {
          id: app.id,
          picture: <BotPicture picture={app.avatarUrl} emoji={app.name.slice(0, 1).toUpperCase()} className="size-10 text-[32px]" />,
          name: (
            <>
              {app.name} <AppTag />
              <StatusChip status={app.status} />
            </>
          ),
          sub,
          pickable: user?.id === bot.id || (!user && app.status !== "disabled" && app.status !== "deleted"),
          app,
          upsell: false,
        };
      }),
      ...(apps.data
        ? [
            {
              id: NEW,
              picture: (
                <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full border border-dashed border-input text-success">
                  <Plus className="size-5" />
                </span>
              ),
              name: <><T source={"Connect your own app"} />{planFull?.upgradeTier ? <PlanBadge tier={planFull.upgradeTier} /> : null}</>,
              sub: planFull ? planLine(planFull) : !full
                ? translateText("Custom name and picture everywhere, DMs too, and its own commands. You make it in Discord (about 5 minutes). {value1} of {value2} apps connected.", { value1: String(counted), value2: String(max) })
                : all.some((app) => !usedBy(app))
                  ? translateText("You have {value1} of {value2} apps, the most one account can have. Disconnect one you don't use first.", { value1: String(MAX_APPS), value2: String(MAX_APPS) })
                  : translateText("You have {value1} of {value2} apps, the most one account can have.", { value1: String(MAX_APPS), value2: String(MAX_APPS) }),
              pickable: !full && !planFull,
              app: null,
              upsell: !full && !!planFull,
            },
          ]
        : []),
    ];
    // One Tab stop for the rows: the picked one (or the first that can be picked); arrows move between them.
    const pickable = rows.filter((row) => row.pickable).map((row) => row.id);
    const stop = pickable.includes(choice) ? choice : pickable[0];
    const arrows = (event: KeyboardEvent<HTMLButtonElement>, id: string) => {
      const delta = ({ ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 } as Record<string, number>)[event.key];
      if (!delta || confirming || !pickable.length) return;
      event.preventDefault();
      // From any row (one that can't be picked has the focus after it's connected), to the next one that can be.
      const order = rows.map((row) => row.id);
      let at = order.indexOf(id);
      do at = (at + delta + order.length) % order.length;
      while (!pickable.includes(order[at]));
      pick(order[at], false);
      radio(order[at])?.focus();
    };
    body = (
      <>
        <div ref={lead} tabIndex={-1} className="text-sm outline-none">
           <T source={"Which Discord app should"} /> {bot.name}  <T source={"use?"} /></div>
        <div ref={group} role="radiogroup" aria-label={t("Discord app")} className="grid gap-2">
          {rows.map((row) => {
            const on = choice === row.id;
            const unused = row.app && !usedBy(row.app) ? row.app : null;
            return (
              <div key={row.id} className="grid gap-2">
                <button
                  type="button"
                  role="radio"
                  data-row={row.id}
                  aria-checked={on}
                  tabIndex={row.id === stop || row.upsell ? 0 : -1}
                  // Can't be picked: still focusable, so connecting one another bot uses can put the focus on it.
                  aria-disabled={(!row.pickable && !row.upsell) || undefined}
                  disabled={!!confirming}
                  onClick={(event) => (row.upsell && planFull ? openOwnAppPaywall(planFull, "switch_app", event.currentTarget) : row.pickable && pick(row.id, true))}
                  onKeyDown={(event) => arrows(event, row.id)}
                  className={cn(
                    "flex items-center gap-3 rounded-[10px] border px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                    on ? "border-brand bg-brand/12" : cn("border-input bg-muted", row.pickable && "enabled:hover:border-[#46474f]"),
                    !row.pickable && !row.upsell && "opacity-55",
                    row.upsell && "enabled:hover:border-[#46474f]",
                  )}
                >
                  {row.picture}
                  <span className="grid min-w-0 gap-0.5">
                    <span className="flex flex-wrap items-center gap-1.5 font-semibold text-dc-strong">
                      {row.name}
                      {row.id === current ? <span className="rounded bg-secondary px-1.5 py-px text-[11px] font-bold"><T source={"Current"} /></span> : null}
                    </span>
                    <span className="text-[13px] text-muted-foreground">{row.sub}</span>
                    {/* What Camel's app limits and an own app doesn't (docs/operations/camel-app-rules.md). */}
                    {row.id === CAMEL ? <CamelLimitsNote className="mt-0.5" /> : null}
                  </span>
                </button>
                {on && row.app && row.id !== current && row.app.status === "needs_token" ? (
                  <NewToken key={row.app.id} app={row.app} autoFocus={grab} onSaved={() => later(() => focusOn(radio(row.id)))} />
                ) : null}
                {on && row.id === NEW && !full ? (
                  <div className="grid gap-2 sm:pl-[64px]">
                    <p className="text-[13px] text-muted-foreground">
                       <T source={"Make one on"} />{" "}
                      <a href={PORTAL} target="_blank" rel="noreferrer" className="text-dc-link hover:underline">
                         <T source={"Discord's developer site"} /> <ExternalLink aria-hidden className="ml-0.5 inline size-3 align-[-1px]" />
                        <span className="sr-only">  <T source={"(opens in a new tab)"} /></span>
                      </a>{" "}
                       <T source={"(click New Application), then paste its token here."} />{tokenSaid ? "" : translateMessage(" A token is the key Discord gives you for your app.")}
                    </p>
                    <TokenField submitLabel="Connect" autoFocus={grab} onToken={connect} />
                  </div>
                ) : null}
                {/* Unused: it can be disconnected, under the row when it's picked, or always when it can't be used now. */}
                {unused && confirming !== unused.id && (on || unused.status !== "ready") ? (
                  <div className="pl-[64px] max-sm:pl-0">
                    <Button ref={confirmFocus.asker} variant="grey" className={small} disabled={!!confirming} onClick={() => setConfirming(unused.id)}>
                       <T source={"Disconnect"} /> {unused.name}…
                    </Button>
                  </div>
                ) : null}
                {unused && confirming === unused.id ? (
                  <div role="group" aria-label={translateMessage("Disconnect {value1}?", { value1: unused.name })} className="grid gap-2 rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2.5 text-sm">
                    <p id={question}>
                      <strong className="text-dc-strong"><T source={"Disconnect"} /> {unused.name}  <T source={"from Camel?"} /></strong>  <T source={"Its commands are cleared. You can connect it again with its token."} /></p>
                    {disconnect.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(disconnect.error)}</p> : null}
                    <div className="flex flex-wrap gap-2">
                      <Button variant="danger" className={small} disabled={disconnect.isPending} onClick={() => disconnect.mutate(unused)}>
                         <T source={"Disconnect"} /></Button>
                      <Button
                        ref={confirmFocus.safe}
                        variant="text-link"
                        className={small}
                        aria-describedby={question}
                        onClick={() => {
                          confirmFocus.return();
                          disconnect.reset();
                          setConfirming(null);
                        }}
                      >
                         <T source={"Keep it"} /></Button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
        {apps.isPending && !retryingApps ? (
          <p className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
            <Loader2 aria-hidden className="size-3 animate-spin" />
             <T source={"Loading your apps…"} /></p>
        ) : null}
        {appsFailed ? (
          <div className="flex flex-wrap items-center gap-2.5 rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2 text-[13px]">
            <p role="alert" className="min-w-[180px] flex-1 text-dc-red-text">
               <T source={"Your Discord apps didn't load."} /></p>
            <Button variant="grey" className={cn(small, "aria-disabled:opacity-60")} aria-disabled={retryingApps || undefined} onClick={() => !retryingApps && void retryApps()}>
              {retryingApps ? translateMessage("Trying again…") : translateMessage("Try again")}
            </Button>
          </div>
        ) : null}
      </>
    );
    footer = (
      <>
        <Button variant="text-link" size="sm" disabled={!!confirming} onClick={onClose}>
           <T source={"Cancel"} /></Button>
        <Button
          variant="blurple"
          size="sm"
          className="px-3.5"
          disabled={!!confirming || choice === current || choice === NEW || !pickable.includes(choice) || (!!picked && picked.status !== "ready")}
          onClick={toConfirm}
        >
           <T source={"Continue"} /></Button>
      </>
    );
  } else if (step === "confirm") {
    const was = before ?? { name: bot.name, app: bot.app };
    const plan = switchPlan(was, target, command, others);
    const notes = switchNotes(was.app, target, hasLook, camel.name);
    // Its name stays the app's back on Camel's app: its old name doesn't come back (src/api/bots.ts, `move`).
    const back = command ? commandText({ name: plan.name, app: null }, command) : null;
    const stands = move.isError ? movedAnyway(move.error) : null;
    body = (
      <>
        <div ref={lead} tabIndex={-1} className="text-sm outline-none">
          <strong className="text-dc-strong">
            {stands ? translateMessage("{value1} moved to {value2}, but not everything went through.", { value1: was.name, value2: target ? target.name : "Camel's app" }) : translateMessage("Switch {value1} to {value2}?", { value1: was.name, value2: target ? target.name : "Camel's app" })}
          </strong>
        </div>
        <ul className="grid list-disc gap-2 pl-5 text-sm">
          {plan.renamed ? (
            <li>
              {stands ? (
                <>
                  {was.name}  <T source={"is now called"} /> <strong className="text-dc-strong">{plan.name}</strong><T source={", after its Discord app's name. It follows the app's name from now on."} /></>
              ) : (
                <>
                  {was.name}  <T source={"will be renamed"} /> <strong className="text-dc-strong">{plan.name}</strong><T source={", after its Discord app's name. It follows the app's name from then on."} /></>
              )}
              {target ? (
                <>
                  {" "}
                   <T source={"If you switch back to Camel's app later, it stays"} /> {plan.name}
                  {back ? (
                    <>
                      {" "}
                      (<code className="font-mono text-[13px] text-dc-strong">{back}</code>)
                    </>
                  ) : null}{" "}
                   <T source={"unless you rename it in Settings."} /></>
              ) : null}
            </li>
          ) : null}
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
          {plan.command ? (
            <li>
               <T source={"Commands change from"} /> <code className="font-mono text-[13px] text-dc-strong">{plan.command.before}</code>  <T source={"to"} />{" "}
              <code className="font-mono text-[13px] text-dc-strong">{plan.command.after}</code>.
            </li>
          ) : null}
          {bot.bindings.length ? <KeepsChannels bot={bot} target={target} /> : null}
          {was.app ? <li><T source={"Its old Discord app stays connected, free for another bot."} /></li> : null}
        </ul>
        {move.isError ? (
          <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2 text-[13px] text-dc-red-text">
            {switchError(move.error)}
          </p>
        ) : null}
      </>
    );
    footer = (
      <>
        {/* Once it has moved, there's no going back a step: leave it for now, or try the rest again. */}
        {stands ? (
          <Button key="later" variant="text-link" size="sm" disabled={move.isPending} onClick={onClose}>
             <T source={"Not now"} /></Button>
        ) : (
          <Button
            key="back"
            variant="text-link"
            size="sm"
            disabled={move.isPending}
            onClick={() => {
              move.reset();
              setBefore(null);
              setStep("app");
            }}
          >
             <T source={"Back"} /></Button>
        )}
        {/* Stays focusable while it works (so the focus isn't lost), and says so. */}
        <Button key="go" variant="blurple" size="sm" className="px-3.5 aria-disabled:opacity-70" aria-disabled={move.isPending || undefined} onClick={() => !move.isPending && move.mutate()}>
          {move.isPending ? translateMessage("Switching…") : stands ? translateMessage("Try again") : translateMessage("Switch to {value1}", { value1: target ? target.name : "Camel's app" })}
        </Button>
      </>
    );
  } else {
    // Moved off one of the person's apps: it's free now.
    const freed = before?.app && before.app.id !== bot.app?.id ? before.app : undefined;
    // Its look in Discord: kept while it's on its own app, used again back on Camel's app, where a server that shows
    // another bot's look (added there first) is named once its servers are read again.
    const elsewhere = lookQuery.data && !lookQuery.isFetching ? otherLooks(lookQuery.data.servers, bot.id) : null;
    const lookAfter =
      !hasLook || !before || !before.app === !bot.app
        ? ""
        : bot.app
          ? " Its look on Camel's app stays saved."
          : lookQuery.isFetching
            ? ""
            : translateText(" Its servers show its saved look again{value1}.", { value1: String((elsewhere ? translateText(", except in {value1}", { value1: String(elsewhere) }) : "")) });
    body = (
      <>
        <div
          ref={lead}
          tabIndex={-1}
          className={cn("grid gap-1 rounded-md border px-3 py-2 text-sm outline-none", incomplete ? "border-warning/40 bg-warning/10" : "border-success/40 bg-success/10")}
        >
          {incomplete ? <p>{incomplete}</p> : null}
          <p>
            {/* The bot by its name, the app by its own, never both in one sentence ("pebble" beside "Pebble"). */}
            {incomplete ? "" : translateMessage("Done. ")}<T source={"It now uses"} /> {bot.app ? translateMessage("your own app, {value1}", { value1: bot.app.name }) : translateMessage("Camel's app")}.
            {before && before.name !== bot.name ? translateMessage(" The bot is called {value1} now.", { value1: bot.name }) : ""}  <T source={"It keeps its channels."} />{lookAfter}
          </p>
        </div>
        <ServersToAdd bot={bot} />
        {freed ? <Freed app={freed} /> : null}
      </>
    );
    footer = (
      <Button variant="blurple" size="sm" className="px-3.5" onClick={onClose}>
         <T source={"Done"} /></Button>
    );
  }

  return (
    // Its top edge stays put while rows open below (it grows downward), and only its middle scrolls.
    <DialogContent
      ref={content}
      onOpenAutoFocus={(event) => {
        // The app it uses now has the focus (once its apps are known).
        event.preventDefault();
        focusPicked();
      }}
      className="top-4 flex max-h-[calc(100dvh-2rem)] translate-y-0 flex-col gap-0 border-input bg-popover p-0 sm:top-[8vh] sm:max-h-[84vh] sm:max-w-lg"
    >
      <DialogHeader className="border-b px-5 py-4 text-left">
        <DialogTitle className="text-dc-strong"><T source={"Switch"} /> {before?.name ?? bot.name}<T source={"'s app"} /></DialogTitle>
        <DialogDescription className="sr-only"><T source={"Pick the Discord app it runs on, see what changes, then switch."} /></DialogDescription>
      </DialogHeader>
      <div className="grid min-h-0 gap-3 overflow-y-auto px-5 py-4">{body}</div>
      {/* A new footer for each step: a button that had the focus doesn't become the next step's (Enter twice). */}
      <DialogFooter key={step} className="flex-row justify-end gap-2 border-t px-5 py-3">
        {footer}
      </DialogFooter>
    </DialogContent>
  );
}

/** A new token for an app that needs one, right in its row: once Discord takes it, it can be picked. */
function NewToken({ app, autoFocus, onSaved }: { app: DiscordApp; autoFocus: boolean; onSaved: () => void }) {
  const save = useNewToken(app.id, app.name);
  return (
    <div className="sm:pl-[64px]">
      <TokenField
        appId={app.id}
        submitLabel="Save"
        autoFocus={autoFocus}
        onToken={async (token) => {
          const saved = await save(token);
          toast.success(`New token saved. ${saved.name} can be used now.`);
          onSaved();
        }}
      />
    </div>
  );
}

/**
 * "It keeps its channels.", and, said before the switch, the servers where it won't answer until its new app is added
 * there: by you next, or by someone who manages one you don't.
 */
function KeepsChannels({ bot, target }: { bot: Bot; target: DiscordApp | null }) {
  const { t: translateMessage } = useMessageTranslation();
  const camel = useCamelBot();
  const missing = (useServers(bot, target?.id ?? null) ?? []).filter((server) => !server.added);
  const name = target ? target.name : camel.name;
  const names = (servers: Server[], joiner: string) => servers.map((server) => server.name).join(joiner);
  const addable = missing.filter((server) => server.canAdd);
  const blocked = missing.filter((server) => !server.canAdd);
  const until = translateText(" but it won't answer in {value1} until {value2} is added there", { value1: String(names(missing, " or ")), value2: String(name) });
  const others = blocked.length === 1 ? translateText("{value1} needs someone who manages it to add {value2}", { value1: String(names(blocked, "")), value2: String(name) }) : translateText("{value1} need someone who manages them to add {value2}", { value1: String(names(blocked, " and ")), value2: String(name) });
  return (
    <li>
      {!missing.length
        ? translateMessage("It keeps its channels.")
        : !blocked.length
          ? translateMessage("It keeps its channels,{value1}. You'll add it next.", { value1: until })
          : !addable.length
            ? translateMessage("It keeps its channels,{value1}. {value2}.", { value1: until, value2: others })
            : translateMessage("It keeps its channels,{value1}. You'll add it to {value2} next. {value3}.", { value1: until, value2: names(addable, " and "), value3: others })}
    </li>
  );
}

type Server = { id: string; name: string; added: boolean; canAdd: boolean };

/**
 * Its channels' servers, and whether an app (Camel's, when null) is in each: Camel's as camel last heard (its bindings
 * say; from an older server that doesn't, GET /api/guilds does for the servers it lists), the person's own app's as
 * Discord says now. Adding an app to a server needs Manage Server there, so `canAdd`:
 * one the person manages (GET /api/guilds lists only those; a bot can be in others, put there with /camel add), or any
 * when that list doesn't load. Null until it's all known.
 */
function useServers(bot: Bot, appId: string | null, poll = false): Server[] | null {
  const own = useAppGuilds(appId, poll);
  const managed = useGuilds();
  if ((appId && !own.data) || (!managed.data && !managed.isError)) return null;
  const inOwn = new Set((own.data ?? []).map((guild) => guild.id));
  const servers = new Map<string, Server>();
  for (const binding of bot.bindings) {
    if (servers.has(binding.guildId)) continue;
    const added = appId ? inOwn.has(binding.guildId) : (binding.camelInstalled ?? !!managed.data?.find((guild) => guild.id === binding.guildId)?.botInstalled);
    servers.set(binding.guildId, { id: binding.guildId, name: binding.guildName, added, canAdd: !managed.data || managed.data.some((guild) => guild.id === binding.guildId && guild.canManage) });
  }
  return [...servers.values()];
}

/** After the switch: the servers its app still needs adding to, each on Discord's page in a new tab. */
function ServersToAdd({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const appId = bot.app?.id ?? null;
  const [opened, setOpened] = useState(false);
  const servers = useServers(bot, appId, opened);
  // Whether Camel's app is in them comes with the bot: ask for it again meanwhile (useServers does an own app's).
  useQuery({ queryKey: keys.bot(bot.id), queryFn: () => api.bot(bot.id), enabled: opened && !appId, refetchInterval: 3000 });
  const app = useQuery({ queryKey: keys.app(appId ?? ""), queryFn: () => api.app(appId!), enabled: !!appId });
  const ids = [...new Set(bot.bindings.map((binding) => binding.guildId))];
  const links = useQuery({
    queryKey: ["switch-install", appId ?? CAMEL, ...ids],
    queryFn: () => Promise.all(ids.map((id) => (appId ? api.appInstallUrl(app.data!, id) : api.installUrl(bot.id, id)))),
    enabled: !appId || !!app.data,
  });
  // Ask again every few seconds while Discord's page is open, until it's in all those the person can add it to; the
  // list stays, with each one marked Added.
  const known = !!servers;
  const missing = (servers ?? []).filter((server) => !server.added);
  const addable = missing.filter((server) => server.canAdd).length;
  const [listed, setListed] = useState(false);
  useEffect(() => {
    if (missing.length) setListed(true);
    if (opened && known && !addable) setOpened(false);
  }, [opened, known, missing.length, addable]);
  const camel = useCamelBot();
  const name = bot.app?.name ?? camel.name;
  if (!servers?.length) return null;
  if (!missing.length && !listed) return <p className="text-sm text-muted-foreground">{name}  <T source={"is already in all its servers."} /></p>;
  return (
    <div className="grid gap-2 text-sm">
      <p>{missing.length && !addable ? translateMessage("Someone who manages these servers needs to add {value1} so it can answer there:", { value1: name }) : translateMessage("Add {value1} to these servers so it can answer there:", { value1: name })}</p>
      <ul className="grid gap-1.5">
        {servers.map((server) => {
          const link = links.data?.[ids.indexOf(server.id)];
          return (
            <li key={server.id} className="flex items-center gap-3 rounded-md bg-muted px-3 py-2">
              <span className="min-w-0 flex-1 truncate font-medium text-dc-strong">{server.name}</span>
              {server.added ? (
                <span className="inline-flex items-center gap-1 text-[13px] font-medium text-success">
                  <Check aria-hidden className="size-3.5" />
                   <T source={"Added"} /></span>
              ) : !server.canAdd ? (
                // Discord's page wouldn't offer it: someone who manages it adds the app.
                <span className="inline-flex items-center gap-1 text-[13px] text-muted-foreground">
                  <Lock aria-hidden className="size-3" />
                   <T source={"Needs Manage Server"} /></span>
              ) : link ? (
                <Button asChild variant="blurple" className={small}>
                  <a href={link} target="_blank" rel="noreferrer" onClick={() => setOpened(true)}>
                     <T source={"Add to server"} /> <ExternalLink aria-hidden className="size-3.5" />
                    <span className="sr-only"> {server.name}  <T source={"(opens in a new tab)"} /></span>
                  </a>
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** After moving off one of the person's apps: it's free now, and can be disconnected right here. */
function Freed({ app }: { app: Pick<DiscordApp, "id" | "name"> }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const [sure, setSure] = useState(false);
  const focus = useConfirmFocus();
  const question = useId();
  const disconnect = useMutation({
    mutationFn: () => api.disconnectApp(app.id),
    onSuccess: () => client.setQueryData<DiscordApp[]>(keys.apps, (list) => list?.filter((candidate) => candidate.id !== app.id)),
  });
  if (disconnect.isSuccess)
    return (
      // Takes the focus from the button that did it.
      <p ref={(element) => element?.focus()} tabIndex={-1} className="text-[13px] text-muted-foreground outline-none">
        {app.name}  <T source={"is disconnected."} /></p>
    );
  if (!sure)
    return (
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-[13px] text-muted-foreground"><T source={"Its old Discord app,"} /> {app.name}<T source={", is free now."} /></span>
        <Button ref={focus.asker} variant="grey" className={small} onClick={() => setSure(true)}>
           <T source={"Disconnect"} /> {app.name}…
        </Button>
      </div>
    );
  return (
    <div role="group" aria-label={translateMessage("Disconnect {value1}?", { value1: app.name })} className="grid gap-2 rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2.5 text-sm">
      <p id={question}>
        <strong className="text-dc-strong"><T source={"Disconnect"} /> {app.name}  <T source={"from Camel?"} /></strong>  <T source={"Its commands are cleared. You can connect it again with its token."} /></p>
      {disconnect.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(disconnect.error)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" className={small} disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
           <T source={"Disconnect"} /></Button>
        <Button
          ref={focus.safe}
          variant="text-link"
          className={small}
          aria-describedby={question}
          onClick={() => {
            focus.return();
            disconnect.reset();
            setSure(false);
          }}
        >
           <T source={"Keep it"} /></Button>
      </div>
    </div>
  );
}
