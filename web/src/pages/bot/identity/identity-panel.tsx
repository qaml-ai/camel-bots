import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, ImagePlus, Loader2, RefreshCw, Undo2, X } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type AppPatch, type Bot, type DiscordApp } from "@/api";
import { errorText, keys, storeApp, storeBot, useApp, useApps, useUpdateApp } from "@/api/queries";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { imageDataUri } from "@/lib/image";
import { cn } from "@/lib/utils";
import { AppServers } from "./app-servers";
import { ConnectAppDialog } from "./connect-dialog";
import { CopyField } from "./copy-field";
import { ProfilePreview } from "./profile-preview";

/**
 * Who the bot is on Discord. Under the shared app: a personality of camel bots, with the way to its own app. Under its
 * own app: that app's profile (name, avatar, banner, about, status) to edit, with a live preview, what needs its owner
 * (a new token, the Message Content intent), its servers, and the way back.
 */
export function IdentityPanel({ bot }: { bot: Bot }) {
  // Kept here, not in the shared view: the dialog's last step (adding servers) shows after the bot has moved.
  const [connecting, setConnecting] = useState(false);
  return (
    <>
      {bot.app ? <OwnApp bot={bot} appId={bot.app.id} /> : <SharedApp bot={bot} onConnect={() => setConnecting(true)} />}
      <ConnectAppDialog bot={bot} open={connecting} onOpenChange={setConnecting} />
    </>
  );
}

function SharedApp({ bot, onConnect }: { bot: Bot; onConnect: () => void }) {
  const apps = useApps();
  const client = useQueryClient();
  const free = (apps.data ?? []).filter((app) => !app.botId && app.status === "ready");
  const use = useMutation({
    mutationFn: (app: DiscordApp) => api.setBotApp(bot.id, app.id),
    onSuccess: (next, app) => {
      storeBot(client, next);
      storeApp(client, { ...app, botId: bot.id });
      toast.success(`${bot.name} now runs as ${app.name}`);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  return (
    <section aria-labelledby="identity-heading" className="space-y-4">
      <div className="overflow-hidden rounded-2xl border bg-card">
        <div className="grid gap-6 p-5 sm:grid-cols-[1fr_auto] sm:items-center">
          <div>
            <h3 id="identity-heading" className="font-semibold">On Discord, {bot.name} is part of camel bots</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              Its replies come from the camel bots app, and its commands live under <code className="text-foreground">/{bot.name}</code>. Give it its own
              Discord app for its own name, avatar and profile, and top-level commands.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <Button onClick={onConnect} className="gap-2 bg-brand text-brand-foreground hover:bg-brand/90">Use your own Discord app</Button>
              {free.map((app) => (
                <Button key={app.id} variant="outline" className="gap-2" disabled={use.isPending} onClick={() => use.mutate(app)}>
                  {app.avatarUrl ? <img src={app.avatarUrl} alt="" className="size-5 rounded-full" /> : null}
                  Use {app.name}
                </Button>
              ))}
            </div>
          </div>
          <Comparison bot={bot} />
        </div>
      </div>
    </section>
  );
}

/** Before and after, as a command looks in Discord's command picker. */
function Comparison({ bot }: { bot: Bot }) {
  return (
    <div aria-hidden className="hidden w-56 space-y-2 rounded-xl bg-(--dc-bg) p-3 text-xs text-(--dc-text) ring-1 ring-border sm:block">
      <div className="flex items-center gap-2">
        <span className="grid size-6 place-items-center rounded-full bg-brand-soft">🐫</span>
        <span className="font-mono">/{bot.name} roll</span>
        <span className="ml-auto text-(--dc-muted)">now</span>
      </div>
      <div className="flex items-center gap-2">
        <span className="grid size-6 place-items-center rounded-full bg-brand-soft">{bot.avatarEmoji}</span>
        <span className="font-mono">/roll</span>
        <span className="ml-auto text-brand">own app</span>
      </div>
    </div>
  );
}

function OwnApp({ bot, appId }: { bot: Bot; appId: string }) {
  const app = useApp(appId);
  if (!app.data) return app.isError ? <p className="text-sm text-destructive">{errorText(app.error)}</p> : <Skeleton className="h-96 w-full rounded-2xl" />;
  return <AppEditor bot={bot} app={app.data} />;
}

type Draft = { name: string; description: string; activity: string; avatar: string | null | undefined; banner: string | null | undefined };

function AppEditor({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const initial = (): Draft => ({ name: app.name, description: app.description, activity: app.activity ?? "", avatar: undefined, banner: undefined });
  const [draft, setDraft] = useState<Draft>(initial);
  // A saved change (or a refresh) resets the form to what Discord now says.
  useEffect(() => setDraft(initial()), [app.updatedAt]);
  const update = useUpdateApp(app.id);
  const ids = { name: useId(), about: useId(), status: useId() };

  const patch: AppPatch = {};
  if (draft.name.trim() !== app.name) patch.name = draft.name.trim();
  if (draft.description !== app.description) patch.description = draft.description;
  if ((draft.activity.trim() || null) !== app.activity) patch.activity = draft.activity.trim() || null;
  if (draft.avatar !== undefined) patch.avatar = draft.avatar;
  if (draft.banner !== undefined) patch.banner = draft.banner;
  const changed = Object.keys(patch).length > 0;
  const shown = {
    avatar: draft.avatar === undefined ? app.avatarUrl : draft.avatar,
    banner: draft.banner === undefined ? app.bannerUrl : draft.banner,
  };

  return (
    <section aria-label={`${bot.name}'s Discord app`} className="space-y-4">
      <AppAlerts bot={bot} app={app} />
      <div className="grid gap-6 rounded-2xl border bg-card p-5 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (changed) update.mutate(patch, { onSuccess: (next) => toast.success(`${next.name} is updated on Discord`) });
          }}
        >
          <div>
            <h3 className="font-semibold">Profile on Discord</h3>
            <p className="mt-0.5 text-sm text-muted-foreground">What people see when they click {app.name}. Changes go to Discord when you save.</p>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <ImageField label="Avatar" hint="Square, at least 256 px" value={shown.avatar} round onPick={(avatar) => setDraft({ ...draft, avatar })} width={512} height={512} />
            <ImageField label="Banner" hint="About 3:1, 680×240 or larger" value={shown.banner} onPick={(banner) => setDraft({ ...draft, banner })} width={1360} height={480} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={ids.name}>Name</Label>
            <Input id={ids.name} value={draft.name} minLength={2} maxLength={32} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            <p className="text-xs text-muted-foreground">Discord allows about two name changes an hour. Its name in camel bots follows this one.</p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={ids.status}>Custom status</Label>
            <Input id={ids.status} value={draft.activity} maxLength={128} placeholder="Rolling dice for the party" onChange={(event) => setDraft({ ...draft, activity: event.target.value })} />
          </div>
          <div className="space-y-1.5">
            <div className="flex items-baseline justify-between">
              <Label htmlFor={ids.about}>About me</Label>
              <span className="text-xs text-muted-foreground tabular-nums">{draft.description.length}/400</span>
            </div>
            <Textarea id={ids.about} value={draft.description} maxLength={400} rows={3} onChange={(event) => setDraft({ ...draft, description: event.target.value })} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" disabled={!changed || update.isPending || app.status !== "ready"} className="gap-2">
              {update.isPending ? <Loader2 className="animate-spin" /> : null}
              Save to Discord
            </Button>
            {changed ? <Button type="button" variant="ghost" onClick={() => setDraft(initial())}>Discard</Button> : null}
          </div>
        </form>
        <div className="order-first lg:sticky lg:top-4 lg:order-none lg:self-start">
          <ProfilePreview name={draft.name.trim() || app.name} avatarUrl={shown.avatar} bannerUrl={shown.banner} description={draft.description} activity={draft.activity.trim() || null} emoji={bot.avatarEmoji} />
          <p className="mt-2 text-center text-xs text-muted-foreground">Preview</p>
        </div>
      </div>
      <div className="rounded-2xl border bg-card p-5">
        <h3 className="font-semibold">Servers</h3>
        <p className="mt-0.5 mb-3 text-sm text-muted-foreground">{app.name} has to be in a server for {bot.name} to work there.</p>
        <AppServers bot={bot} app={app} />
      </div>
      <Details app={app} />
      <MoveBack bot={bot} app={app} />
    </section>
  );
}

/** A picked image, scaled down in the browser before it is sent; "Remove" sends null. */
function ImageField({ label, hint, value, round, width, height, onPick }: {
  label: string; hint: string; value: string | null; round?: boolean; width: number; height: number; onPick: (value: string | null) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const id = useId();
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={() => input.current?.click()}
          aria-label={`Choose ${label.toLowerCase()}`}
          className={cn("grid shrink-0 place-items-center overflow-hidden border border-dashed bg-muted/50 text-muted-foreground transition-colors hover:border-brand hover:text-brand", round ? "size-14 rounded-full" : "h-14 w-28 rounded-lg")}
        >
          {value ? <img src={value} alt="" className="size-full object-cover" /> : <ImagePlus className="size-5" />}
        </button>
        <div className="min-w-0 text-xs text-muted-foreground">
          <p>{hint}</p>
          {value ? (
            <button type="button" className="mt-1 inline-flex items-center gap-1 font-medium text-foreground hover:text-destructive" onClick={() => onPick(null)}>
              <X className="size-3" />Remove
            </button>
          ) : null}
        </div>
      </div>
      <input
        ref={input}
        id={id}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="sr-only"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          try {
            onPick(await imageDataUri(file, width, height));
          } catch (error) {
            toast.error((error as Error).message);
          }
        }}
      />
    </div>
  );
}

/** What needs the owner: a token Discord stopped taking, or the Message Content intent being off. */
function AppAlerts({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const client = useQueryClient();
  const [token, setToken] = useState("");
  const tokenId = useId();
  const replace = useMutation({
    mutationFn: () => api.replaceAppToken(app.id, token),
    onSuccess: (next) => {
      storeApp(client, next);
      setToken("");
      toast.success(`${next.name} is connected again`);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const content = useMutation({
    mutationFn: () => api.enableMessageContent(app.id),
    onSuccess: (next) => {
      storeApp(client, next);
      toast.success(`${bot.name} can read messages in its channels now`);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const refresh = useMutation({
    mutationFn: () => api.refreshApp(app.id),
    onSuccess: (next) => storeApp(client, next),
    onError: (error) => toast.error(errorText(error)),
  });

  if (app.status !== "ready") {
    return (
      <div role="alert" className="rounded-2xl border border-destructive/30 bg-destructive/5 p-5">
        <div className="flex gap-3">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-destructive" />
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold">{bot.name} is offline: {app.name} needs a new bot token</h3>
            <p className="mt-1 text-sm text-muted-foreground">{app.statusDetail ?? "Discord stopped accepting its token."} Reset it on the Bot page and paste the new one.</p>
            <form className="mt-3 flex flex-col gap-2 sm:flex-row" onSubmit={(event) => { event.preventDefault(); if (token.trim()) replace.mutate(); }}>
              <Label htmlFor={tokenId} className="sr-only">New bot token</Label>
              <Input id={tokenId} type="password" autoComplete="off" spellCheck={false} placeholder="Paste the new token" value={token} onChange={(event) => setToken(event.target.value)} className="font-mono text-sm sm:flex-1" />
              <Button type="submit" disabled={!token.trim() || replace.isPending} className="gap-2">{replace.isPending ? <Loader2 className="animate-spin" /> : null}Reconnect</Button>
              <Button asChild variant="outline" className="gap-2"><a href={app.portalUrl} target="_blank" rel="noreferrer">Bot page<ExternalLink /></a></Button>
            </form>
          </div>
        </div>
      </div>
    );
  }
  if (!app.messageContent) {
    return (
      <div className="rounded-2xl border border-warning/30 bg-warning/10 p-5">
        <div className="flex gap-3">
          <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" />
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold">{bot.name} can't read messages in its channels</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {app.name}'s <strong className="text-foreground">Message Content</strong> intent is off, so {bot.name} only sees messages that mention it, reply to it, or
              are DMs. Commands and buttons work either way.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              <Button size="sm" onClick={() => content.mutate()} disabled={content.isPending} className="gap-2">{content.isPending ? <Loader2 className="animate-spin" /> : null}Turn it on</Button>
              <Button size="sm" variant="ghost" onClick={() => refresh.mutate()} disabled={refresh.isPending} className="gap-2"><RefreshCw className={cn(refresh.isPending && "animate-spin")} />I turned it on in the portal</Button>
            </div>
          </div>
        </div>
      </div>
    );
  }
  return null;
}

function Details({ app }: { app: DiscordApp }) {
  return (
    <Collapsible className="rounded-2xl border bg-card">
      <CollapsibleTrigger asChild>
        <button type="button" className="flex w-full items-center justify-between px-5 py-4 text-left text-sm font-semibold">
          Connection details
          <span className="text-xs font-normal text-muted-foreground">Application ID, endpoint, links</span>
        </button>
      </CollapsibleTrigger>
      <CollapsibleContent className="grid gap-3 px-5 pb-5 sm:grid-cols-2">
        <CopyField label="Application ID" value={app.id} />
        <CopyField label="Interactions endpoint URL" value={app.interactionsUrl} />
        <CopyField label="Add-to-server link" value={app.installUrl} />
        <div className="flex items-end">
          <Button asChild variant="outline" className="w-full gap-2"><a href={app.portalUrl} target="_blank" rel="noreferrer">Open in the developer portal<ExternalLink /></a></Button>
        </div>
        <p className="text-xs text-muted-foreground sm:col-span-2">camel bots set the endpoint for you when you connected. The bot token is encrypted and never shown again.</p>
      </CollapsibleContent>
    </Collapsible>
  );
}

function MoveBack({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const [open, setOpen] = useState(false);
  const client = useQueryClient();
  const move = useMutation({
    mutationFn: () => api.setBotApp(bot.id, null),
    onSuccess: (next) => {
      storeBot(client, next);
      storeApp(client, { ...app, botId: null });
      void client.invalidateQueries({ queryKey: keys.apps });
      setOpen(false);
      toast(`${bot.name} is back in camel bots`);
    },
    onError: (error) => toast.error(errorText(error)),
  });
  return (
    <div className="flex flex-col gap-3 rounded-2xl border bg-card p-5 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <h3 className="text-sm font-semibold">Move back to camel bots</h3>
        <p className="mt-0.5 text-sm text-muted-foreground">Its commands go back under /{bot.name}. {app.name} stays connected, ready for this or another bot.</p>
      </div>
      <Button variant="outline" className="gap-2" onClick={() => setOpen(true)}><Undo2 />Move back</Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move {bot.name} back to camel bots?</AlertDialogTitle>
            <AlertDialogDescription>
              {app.name}'s commands are removed, and {bot.name} answers as camel bots again, under /{bot.name}, in the servers camel bots is in.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <Button onClick={() => move.mutate()} disabled={move.isPending} className="gap-2">{move.isPending ? <Loader2 className="animate-spin" /> : null}Move back</Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
