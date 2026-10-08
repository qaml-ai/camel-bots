import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Plus } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, type Bot, type DiscordApp } from "@/api";
import { errorText, keys, storeBot, useAppGuilds, useApps, useBots, useGuilds } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { TokenField } from "@/components/discord/token-field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { switchPlan } from "@/lib/bot-settings";
import { commandText } from "@/lib/commands";
import { cn } from "@/lib/utils";
import { ConnectAppDialog } from "../../bot/identity/connect-dialog";
import { useFirstCommand } from "./channels";
import { small } from "./problems";
import { AppTag, StatusChip } from "./settings";
import { useNewToken } from "./use-token";

/**
 * Why a switch didn't go through, plainly: the server's own words for a conflict (409: the app runs another bot, or
 * needs a new token, or a name clashes) and for Discord refusing part of it (502: what moved and what to do).
 */
const switchError = (error: unknown) => (error instanceof ApiError && (error.status === 409 || error.status === 502) ? error.message : errorText(error));

const CAMEL = "camel";
const NEW = "new";
/** The most Discord apps one account can connect (the server's limit). */
const MAX_APPS = 5;

/**
 * The Switch app picker (docs/discord-ui.md): which Discord app a bot runs on, Camel's or one of the person's, one app
 * per bot. It opens on the app it uses now ("Now"), so a careless tap changes nothing; then what switching changes, and
 * the servers its new app still needs adding to (PUT /api/bots/{id}/app).
 */
export function SwitchAppDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  const [connecting, setConnecting] = useState(false);
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        {open ? (
          <Picker
            bot={bot}
            onClose={() => onOpenChange(false)}
            onConnect={() => {
              onOpenChange(false);
              setConnecting(true);
            }}
          />
        ) : null}
      </Dialog>
      {/* For now, connecting another app is the current dialog. */}
      <ConnectAppDialog bot={bot} open={connecting} onOpenChange={setConnecting} />
    </>
  );
}

function Picker({ bot, onClose, onConnect }: { bot: Bot; onClose: () => void; onConnect: () => void }) {
  const client = useQueryClient();
  const apps = useApps();
  const bots = useBots();
  const command = useFirstCommand(bot);
  const current = bot.app?.id ?? CAMEL;
  const [step, setStep] = useState<"app" | "confirm" | "done">("app");
  const [choice, setChoice] = useState(current);
  // An unused app's Disconnect asks in its row; the footer waits meanwhile.
  const [confirming, setConfirming] = useState<string | null>(null);
  // What it was before switching, for the last step.
  const [from, setFrom] = useState<{ app: DiscordApp | null; name: string } | null>(null);
  const all = apps.data ?? [];
  const full = all.length >= MAX_APPS;
  const picked = all.find((app) => app.id === choice);
  const move = useMutation({
    mutationFn: () => api.setBotApp(bot.id, choice === CAMEL ? null : choice),
    onSuccess: (moved) => {
      // The app it moved off, as it was: it stays on the last step even once it's disconnected there.
      setFrom({ app: all.find((app) => app.id === bot.app?.id) ?? null, name: bot.name });
      storeBot(client, moved);
      void client.invalidateQueries({ queryKey: keys.apps });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      setStep("done");
    },
    // A move that Discord only partly took (a 502) still moved: what's shown follows the server.
    onError: () => void client.invalidateQueries({ queryKey: keys.bot(bot.id), exact: true }),
  });
  const disconnect = useMutation({
    mutationFn: (app: DiscordApp) => api.disconnectApp(app.id),
    onSuccess: (_result, app) => {
      client.setQueryData<DiscordApp[]>(keys.apps, (list) => list?.filter((candidate) => candidate.id !== app.id));
      setConfirming(null);
      setChoice(current);
    },
  });
  const usedBy = (app: DiscordApp) => (bots.data ?? []).find((candidate) => candidate.app?.id === app.id) ?? null;
  const target = choice === CAMEL ? null : picked ?? null;
  const others = (bots.data ?? []).filter((candidate) => candidate.id !== bot.id).map((candidate) => candidate.name);

  let body: ReactNode;
  let footer: ReactNode;
  if (step === "app") {
    const cmd = command ?? "help";
    const rows = [
      // Back on Camel's app it keeps its name, and its commands go under it.
      { id: CAMEL, picture: <CamelAvatar className="size-10" />, name: <>Camel's app</>, sub: `Replies as camel, with ${commandText({ name: bot.name, app: null }, cmd)}.`, pickable: true, app: null as DiscordApp | null },
      ...all.map((app) => {
        const user = usedBy(app);
        const sub =
          user?.id === bot.id
            ? `This bot's own app. Replies as ${app.name}, with /${cmd}.`
            : user
              ? `Used by your ${user.name} bot. One app runs one bot.`
              : app.status === "needs_token"
                ? "Not used by a bot. Discord stopped accepting its token: paste a new token to use it."
                : app.status === "disabled"
                  ? "Not used by a bot. It's turned off right now."
                  : `Not used by a bot. Replies as ${app.name}, with /${cmd}.`;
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
          pickable: user?.id === bot.id || (!user && app.status !== "disabled"),
          app,
        };
      }),
      {
        id: NEW,
        picture: (
          <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full border border-dashed border-input text-success">
            <Plus className="size-5" />
          </span>
        ),
        name: <>Connect another app</>,
        sub: !full
          ? "Its own name, picture and commands. You make it in Discord (about 5 minutes)."
          : all.some((app) => !usedBy(app))
            ? `You have ${MAX_APPS} apps, the most one account can have. Disconnect one you don't use first.`
            : `You have ${MAX_APPS} apps, the most one account can have.`,
        pickable: !full,
        app: null,
      },
    ];
    body = (
      <>
        <p className="text-sm">Which Discord app should {bot.name} use?</p>
        <div role="radiogroup" aria-label="Discord app" className="grid gap-2">
          {rows.map((row) => {
            const on = choice === row.id;
            const unused = row.app && !usedBy(row.app) ? row.app : null;
            return (
              <div key={row.id} className="grid gap-2">
                <button
                  type="button"
                  role="radio"
                  aria-checked={on}
                  disabled={!row.pickable || !!confirming}
                  onClick={() => setChoice(row.id)}
                  className={cn(
                    "flex items-center gap-3 rounded-[10px] border px-3 py-2.5 text-left outline-none focus-visible:outline-2 focus-visible:outline-ring",
                    on ? "border-brand bg-brand/12" : "border-input bg-muted enabled:hover:border-[#46474f]",
                    !row.pickable && "opacity-55",
                  )}
                >
                  {row.picture}
                  <span className="grid min-w-0 gap-0.5">
                    <span className="flex flex-wrap items-center gap-1.5 font-semibold text-dc-strong">
                      {row.name}
                      {row.id === current ? <span className="rounded bg-secondary px-1.5 py-px text-[11px] font-bold uppercase">Now</span> : null}
                    </span>
                    <span className="text-[13px] text-muted-foreground">{row.sub}</span>
                  </span>
                </button>
                {on && row.app && row.id !== current && row.app.status === "needs_token" ? <NewToken app={row.app} /> : null}
                {on && unused && confirming !== unused.id ? (
                  <div className="pl-[64px] max-sm:pl-0">
                    <Button variant="grey" className={small} onClick={() => setConfirming(unused.id)}>
                      Disconnect {unused.name}…
                    </Button>
                  </div>
                ) : null}
                {unused && confirming === unused.id ? (
                  <div role="group" aria-label={`Disconnect ${unused.name}?`} className="grid gap-2 rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2.5 text-sm">
                    <p>
                      <strong className="text-dc-strong">Disconnect {unused.name} from Camel?</strong> Its commands are cleared. You can connect it again with its
                      token.
                    </p>
                    {disconnect.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(disconnect.error)}</p> : null}
                    <div className="flex flex-wrap gap-2">
                      <Button variant="danger" className={small} disabled={disconnect.isPending} onClick={() => disconnect.mutate(unused)}>
                        Disconnect
                      </Button>
                      <Button variant="text-link" className={small} onClick={() => setConfirming(null)}>
                        Keep it
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </>
    );
    footer = (
      <>
        <Button variant="text-link" size="sm" disabled={!!confirming} onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant="blurple"
          size="sm"
          className="px-3.5"
          disabled={!!confirming || choice === current || (!!picked && picked.status !== "ready") || (choice === NEW && full)}
          onClick={() => (choice === NEW ? onConnect() : setStep("confirm"))}
        >
          Continue
        </Button>
      </>
    );
  } else if (step === "confirm") {
    const plan = switchPlan(bot, target, command, others);
    body = (
      <>
        <p className="text-sm">
          <strong className="text-dc-strong">
            Switch {bot.name} to {target ? target.name : "Camel's app"}?
          </strong>
        </p>
        <ul className="grid list-disc gap-2 pl-5 text-sm">
          {plan.renamed ? (
            <li>
              {bot.name} will be renamed <strong className="text-dc-strong">{plan.name}</strong>, after its Discord app's name. It follows the app's name from then on.
            </li>
          ) : null}
          <li>
            Replies come from {plan.to} instead of {bot.app ? bot.app.name : "camel"}.
          </li>
          {plan.command ? (
            <li>
              Commands change from <code className="font-mono text-[13px] text-dc-strong">{plan.command.before}</code> to{" "}
              <code className="font-mono text-[13px] text-dc-strong">{plan.command.after}</code>.
            </li>
          ) : null}
          {bot.bindings.length ? <KeepsChannels bot={bot} target={target} /> : null}
          {bot.app ? <li>Its old Discord app stays connected, free for another bot.</li> : null}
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
        <Button variant="text-link" size="sm" disabled={move.isPending} onClick={() => setStep("app")}>
          Back
        </Button>
        <Button variant="blurple" size="sm" className="px-3.5" disabled={move.isPending} onClick={() => move.mutate()}>
          Switch to {target ? target.name : "Camel's app"}
        </Button>
      </>
    );
  } else {
    // Moved off one of the person's apps: it's free now.
    const was = from?.app && from.app.id !== bot.app?.id ? from.app : undefined;
    body = (
      <>
        <p role="status" className="rounded-md border border-success/40 bg-success/10 px-3 py-2 text-sm">
          Done. It now uses {bot.app ? "its own Discord app" : "Camel's app"}
          {from && from.name !== bot.name ? `, so it's called ${bot.name}` : ""}. It keeps its channels.
        </p>
        <ServersToAdd bot={bot} />
        {was ? <Freed app={was} /> : null}
      </>
    );
    footer = (
      <Button variant="blurple" size="sm" className="px-3.5" onClick={onClose}>
        Done
      </Button>
    );
  }

  return (
    // Its top edge stays put while rows open below (it grows downward), and only its middle scrolls.
    <DialogContent className="top-4 flex max-h-[calc(100dvh-2rem)] translate-y-0 flex-col gap-0 border-input bg-popover p-0 sm:top-[8vh] sm:max-h-[84vh] sm:max-w-lg">
      <DialogHeader className="border-b px-5 py-4 text-left">
        <DialogTitle className="text-dc-strong">Switch {from?.name ?? bot.name}'s app</DialogTitle>
        <DialogDescription className="sr-only">Pick the Discord app it runs on, see what changes, then switch.</DialogDescription>
      </DialogHeader>
      <div className="grid min-h-0 gap-3 overflow-y-auto px-5 py-4">{body}</div>
      <DialogFooter className="flex-row justify-end gap-2 border-t px-5 py-3">{footer}</DialogFooter>
    </DialogContent>
  );
}

/** A new token for an app that needs one, right in its row: once Discord takes it, it can be picked. */
function NewToken({ app }: { app: DiscordApp }) {
  const save = useNewToken(app.id, app.name);
  return (
    <div className="sm:pl-[64px]">
      <TokenField
        appId={app.id}
        submitLabel="Save"
        autoFocus
        onToken={async (token) => {
          await save(token);
        }}
      />
    </div>
  );
}

/** "It keeps its channels." and the servers it'll need adding to, where its new app isn't yet. */
function KeepsChannels({ bot, target }: { bot: Bot; target: DiscordApp | null }) {
  const missing = useMissingServers(bot, target?.id ?? null);
  return (
    <li>
      It keeps its channels.
      {missing.length ? ` ${target ? target.name : "camel"} isn't in ${missing.map((server) => server.name).join(" or ")} yet: you'll add it next.` : ""}
    </li>
  );
}

/** Its channels' servers that an app (or Camel's, when null) isn't in yet. */
function useMissingServers(bot: Bot, appId: string | null): Array<{ id: string; name: string }> {
  const own = useAppGuilds(appId);
  const camel = useGuilds(appId === null);
  const inServer = new Set(appId ? (own.data ?? []).map((guild) => guild.id) : (camel.data ?? []).filter((guild) => guild.botInstalled).map((guild) => guild.id));
  const known = appId ? !!own.data : !!camel.data;
  const servers = new Map(bot.bindings.map((binding) => [binding.guildId, binding.guildName]));
  return known ? [...servers].filter(([id]) => !inServer.has(id)).map(([id, name]) => ({ id, name })) : [];
}

/** After the switch: the servers its app still needs adding to, each on Discord's page in a new tab. */
function ServersToAdd({ bot }: { bot: Bot }) {
  const appId = bot.app?.id ?? null;
  const [opened, setOpened] = useState(false);
  const own = useAppGuilds(appId, opened);
  const camel = useGuilds(appId === null);
  const app = useQuery({ queryKey: keys.app(appId ?? ""), queryFn: () => api.app(appId!), enabled: !!appId });
  const servers = [...new Map(bot.bindings.map((binding) => [binding.guildId, binding.guildName]))].map(([id, name]) => ({ id, name }));
  const inServer = new Set(appId ? (own.data ?? []).map((guild) => guild.id) : (camel.data ?? []).filter((guild) => guild.botInstalled).map((guild) => guild.id));
  const links = useQuery({
    queryKey: ["switch-install", appId ?? CAMEL, ...servers.map((server) => server.id)],
    queryFn: () => Promise.all(servers.map((server) => (appId ? api.appInstallUrl(app.data!, server.id) : api.installUrl(bot.id, server.id)))),
    enabled: !appId || !!app.data,
  });
  // Ask again every few seconds while Discord's page is open, until it's in all of them; the list stays, with each one
  // marked Added.
  const known = appId ? !!own.data : !!camel.data;
  const missing = known ? servers.filter((server) => !inServer.has(server.id)) : [];
  const [listed, setListed] = useState(false);
  useEffect(() => {
    if (missing.length) setListed(true);
    if (opened && known && !missing.length) setOpened(false);
  }, [opened, known, missing.length]);
  const name = bot.app?.name ?? "camel";
  if (!servers.length || !known) return null;
  if (!missing.length && !listed) return <p className="text-sm text-muted-foreground">{bot.app ? "Its own Discord app" : "camel"} is already in all its servers.</p>;
  return (
    <div className="grid gap-2 text-sm">
      <p>Add {name} to these servers so it can answer there:</p>
      <ul className="grid gap-1.5">
        {servers.map((server, index) => (
          <li key={server.id} className="flex items-center gap-3 rounded-md bg-muted px-3 py-2">
            <span className="min-w-0 flex-1 truncate font-medium text-dc-strong">{server.name}</span>
            {inServer.has(server.id) ? (
              <span className="inline-flex items-center gap-1 text-[13px] font-medium text-success">
                <Check aria-hidden className="size-3.5" />
                Added
              </span>
            ) : links.data ? (
              <Button asChild variant="blurple" className={small}>
                <a href={links.data[index]} target="_blank" rel="noreferrer" onClick={() => setOpened(true)}>
                  Add to server
                  <ExternalLink aria-hidden className="size-3.5" />
                  <span className="sr-only"> {server.name} (opens in a new tab)</span>
                </a>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** After moving off one of the person's apps: it's free now, and can be disconnected right here. */
function Freed({ app }: { app: DiscordApp }) {
  const client = useQueryClient();
  const [sure, setSure] = useState(false);
  const disconnect = useMutation({
    mutationFn: () => api.disconnectApp(app.id),
    onSuccess: () => client.setQueryData<DiscordApp[]>(keys.apps, (list) => list?.filter((candidate) => candidate.id !== app.id)),
  });
  if (disconnect.isSuccess) return <p className="text-[13px] text-muted-foreground">{app.name} is disconnected.</p>;
  if (!sure)
    return (
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="text-[13px] text-muted-foreground">Its old Discord app, {app.name}, is free now.</span>
        <Button variant="grey" className={small} onClick={() => setSure(true)}>
          Disconnect {app.name}…
        </Button>
      </div>
    );
  return (
    <div role="group" aria-label={`Disconnect ${app.name}?`} className="grid gap-2 rounded-md border border-destructive/40 bg-destructive/8 px-3 py-2.5 text-sm">
      <p>
        <strong className="text-dc-strong">Disconnect {app.name} from Camel?</strong> Its commands are cleared. You can connect it again with its token.
      </p>
      {disconnect.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(disconnect.error)}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" className={small} disabled={disconnect.isPending} onClick={() => disconnect.mutate()}>
          Disconnect
        </Button>
        <Button variant="text-link" className={small} onClick={() => setSure(false)}>
          Keep it
        </Button>
      </div>
    </div>
  );
}
