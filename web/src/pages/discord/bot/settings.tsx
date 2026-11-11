import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRight, Download, ExternalLink, Info, Loader2, MoreHorizontal, Trash2, Upload } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { ACTIVITY_TYPES, PRESENCE_STATUSES, api, collaborates, type ActivityType, type AppPatch, type Bot, type BotPatch, type DiscordApp, type PresenceStatus } from "@/api";
import { appsUnavailable, errorText, keys, storeApp, storeBot, useApp, useApps, useBots, useCamelBot, useCheck, useServerProfile, useUpdateBot } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { ClientSecretForm } from "@/components/discord/client-secret-form";
import { AboutMeNotes, aboutMeTooLongHere } from "@/components/discord/made-with";
import { TokenField } from "@/components/discord/token-field";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { newNameRefusal } from "@shared/known-names";
import { handleProblem } from "@/lib/bot-settings";
import { commandText } from "@/lib/commands";
import { emojiPicture, imageDataUri } from "@/lib/image";
import { profileImage } from "@/lib/look";
import { slugName } from "@/lib/naming";
import { pictureColor, usedPictures } from "@/lib/create-flow";
import { PicturePicker } from "@/components/discord/picture-picker";
import { STATUS_LABELS, TYPE_LABELS, presenceForm, presenceLine, presencePatch, presenceProblem } from "@/lib/presence";
import { cn } from "@/lib/utils";
import { ABOUT_ME_MAX } from "@shared/made-with";
import { useFirstCommand } from "./channels";
import { RemoveApp, small } from "./problems";
import { ServerProfileRow } from "./server-profile";
import { MadeWithSwitch } from "./made-with-switch";
import { madeWithShown } from "@/lib/made-with";
import { useNewToken } from "./use-token";
import { VoiceRow } from "./voice";
import { SafetyRow } from "./safety";
import { WebhooksRow } from "./webhooks";
import { UseRow } from "./invite-link";
import { PublicLinkSection, publicLinkKey } from "./public-link";
import { ConfigRow } from "./config";
import { SecretsRow } from "./secrets";

import {T, useI18n} from "@/i18n";

const PORTAL = "https://discord.com/developers/applications";
const field =
  "h-8 w-full rounded-md border border-input bg-dc-field px-2.5 text-sm text-dc-strong outline-none focus:border-brand disabled:text-muted-foreground sm:w-52";
/** The APP tag Discord puts beside a bot's name. */
export const AppTag = () => <span className="rounded bg-brand px-1 text-[10px] leading-4 font-semibold text-white"><T source={"APP"} /></span>;
export const STATUS_LABEL: Record<DiscordApp["status"], string> = { ready: "Ready", needs_token: "Needs a new token", disabled: "Turned off", deleted: "Deleted on Discord" };
export function StatusChip({ status }: { status: DiscordApp["status"] }) {
  if (status === "ready") return null;
  return (
    <span className={cn("rounded-full px-2 py-px text-xs font-semibold whitespace-nowrap", status === "needs_token" || status === "deleted" ? "bg-warning/15 text-warning" : "bg-secondary text-muted-foreground")}>
      {translateText(STATUS_LABEL[status])}
    </span>
  );
}

function Row({ title, hint, error, column, children }: { title: string; hint?: ReactNode; error?: string | null; column?: boolean; children?: ReactNode }) {
  return (
    <div className={cn("flex gap-4 border-t px-4 py-3.5 first:border-t-0", column ? "flex-col" : "flex-col sm:flex-row sm:items-center")}>
      <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
        <b className="font-semibold text-dc-strong">{title}</b>
        {hint ? <span className="text-[13px] text-muted-foreground">{hint}</span> : null}
        {error ? (
          <span role="alert" className="text-[13px] text-dc-red-text">
            {error}
          </span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/**
 * Only settings (docs/discord-ui.md): the Discord app it runs on, how other people get to use it, its name and picture,
 * its look in Discord (on Camel's app) or More profile options (on its own), its voice and secrets, and Pause, download
 * or delete. What stops it answering shows above the tabs instead, with its fix. Its editors have their own tab.
 * `onInvite`: its own app's link was followed here; `onAdd`: the header's Add to Discord.
 */
export function SettingsPanel({ bot, onSwitchApp, onInvite, onAdd, adding, secret, secretHosts, secretInBody }: { bot: Bot; onSwitchApp: () => void; onInvite?: () => void; onAdd?: () => void; adding?: boolean; secret?: string | undefined; secretHosts?: string | undefined; secretInBody?: boolean }) {
  // A shared bot's collaborator (src/api/sharing.ts) changes its settings, but not its Discord app, its secrets or
  // webhooks, nor deletes it: those are its owner's.
  const collaborator = collaborates(bot);
  const app = useApp(collaborator ? null : bot.app?.id ?? null);
  if (collaborator) return (
    <div className="rounded-xl border bg-card">
      {bot.app ? null : <NameRow key={bot.name} bot={bot} />}
      {bot.app ? null : <PictureRow bot={bot} />}
      {bot.app ? null : <ServerProfileRow bot={bot} onSwitchApp={onSwitchApp} />}
      <VoiceRow bot={bot} />
      <ConfigRow bot={bot} />
      <SafetyRow bot={bot} />
    </div>
  );

  return (
    <div className="rounded-xl border bg-card">
      <AppRow bot={bot} app={app.data} onSwitchApp={onSwitchApp} />
      <LetPeopleUse bot={bot} app={app.data} onOpen={onInvite} onAdd={onAdd} adding={adding} onSwitchApp={onSwitchApp} />
      {bot.app && app.data ? <ClientSecretRow bot={bot} app={app.data} /> : null}
      {bot.app ? <OwnNameRow key={bot.app.name} bot={bot} appId={bot.app.id} /> : <NameRow key={bot.name} bot={bot} />}
      {bot.app ? <OwnPictureRow bot={bot} app={app.data} /> : <PictureRow bot={bot} />}
      {bot.app ? null : <ServerProfileRow bot={bot} onSwitchApp={onSwitchApp} />}
      <VoiceRow bot={bot} />
      <ConfigRow bot={bot} />
      <SecretsRow bot={bot} asked={secret} askedHosts={secretHosts} askedInBody={secretInBody} />
      <SafetyRow bot={bot} />
      <WebhooksRow bot={bot} />
      <MoreRow bot={bot} />
    </div>
  );
}

/**
 * "Let people use {name}" (UseRow), with what it needs to know: whether Add to Discord can start yet (a command or a
 * release, as the header's button), and whether there's an own app to move to (not on a server without them).
 */
function LetPeopleUse({ bot, app, onOpen, onAdd, adding, onSwitchApp }: { bot: Bot; app: DiscordApp | undefined; onOpen?: () => void; onAdd?: () => void; adding?: boolean; onSwitchApp: () => void }) {
  const commands = useCheck(bot.id).data?.manifest?.commands?.length ?? 0;
  const apps = useApps();
  return (
    <UseRow
      bot={bot}
      app={app}
      onOpen={onOpen}
      onAdd={onAdd}
      addReady={commands > 0 || bot.releasedVersion !== null}
      adding={adding}
      onSwitchApp={bot.app || !appsUnavailable(apps.error) ? onSwitchApp : undefined}
      publicLink={(fallback) => <PublicLinkSection bot={bot} owner={bot.sharing?.role !== "collaborator"} fallback={fallback} />}
    />
  );
}

/** The Discord app it runs on, in one line, with Change (the Switch app picker) and, for its own app, a ⋯ menu. */
function AppRow({ bot, app, onSwitchApp }: { bot: Bot; app: DiscordApp | undefined; onSwitchApp: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const command = useFirstCommand(bot);
  const check = useCheck(bot.id);
  const own = bot.app;
  const [pasting, setPasting] = useState(false);
  // Chosen from the menu: the field takes the focus, not the menu's button.
  const toField = useRef(false);
  const tokenBox = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  // The field goes once it's done with: the focus goes back to the menu's button.
  const donePasting = () => {
    setPasting(false);
    more.current?.focus();
  };
  const newToken = useNewToken(own?.id ?? "", own?.name ?? "");
  // On a server that doesn't offer people's own apps, Camel's app is the only one: nothing to change to. (A list that
  // only failed to load still offers Change: the picker says so, with Try again.)
  const apps = useApps();
  const canChange = !!own || !appsUnavailable(apps.error);
  const refresh = useMutation({
    mutationFn: () => api.refreshApp(own!.id),
    onSuccess: (fresh) => {
      storeApp(client, fresh);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    },
  });
  const content = useMutation({
    mutationFn: () => api.enableMessageContent(own!.id),
    onSuccess: (fresh) => {
      storeApp(client, fresh);
      toast.success(translateText("Message Content is on for {value1}", { value1: String(fresh.name) }));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const camel = useCamelBot();
  const commandPart = command ? (
    <>
       <T source={", with"} /> <code className="font-mono text-[13px] text-foreground">{commandText(bot, command)}</code>
    </>
  ) : null;
  const readsMessages = check.data?.handlers?.includes("message") ?? false;
  return (
    <div className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <b className="text-sm font-semibold text-dc-strong"><T source={"Discord app"} /></b>
      {/* Its picture at the top of its words where they run to several lines (a phone), centred beside one or two. */}
      <div className="flex flex-wrap items-start gap-3 max-md:gap-y-2 md:items-center">
        {own ? <BotPicture picture={own.avatarUrl} emoji={bot.avatarEmoji} className="size-10 text-[40px]" /> : <CamelBotFace camel={camel} size={40} />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-dc-strong">
            <strong className="font-semibold">{own ? own.name : camel.name}</strong>
            <AppTag />
            {own ? <StatusChip status={own.status} /> : null}
          </div>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {/* On Camel's app, its servers show its look (Look in Discord, below), or another bot's there: never "Replies as camelBot". */}
            {own ? (
              <>
                 <T source={"Your own app. Replies as"} /> {own.name}  <T source={"everywhere, DMs too"} />{commandPart}.
              </>
            ) : (
              <>
                 <T source={"Camel's app"} />{commandPart}<T source={". Its look in its servers (its name and picture there) is set in Look in Discord, below. DMs show"} /> {camel.name}.
              </>
            )}
          </p>
        </div>
        <div className="flex flex-none items-center gap-2 max-md:basis-full max-md:pl-[52px]">
          {canChange ? (
            <Button variant="grey" className={small} onClick={onSwitchApp}>
               <T source={"Change"} /></Button>
          ) : null}
          {own ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button ref={more} variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={translateMessage("More for {value1}", { value1: own.name })}>
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                align="end"
                className="min-w-[260px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]"
                onCloseAutoFocus={(event) => {
                  if (!toField.current) return;
                  toField.current = false;
                  event.preventDefault();
                  tokenBox.current?.querySelector("input")?.focus();
                }}
              >
                {/* Deleted on Discord: nothing to ask it, and no token to paste (the notice above removes it). */}
                {own.status !== "deleted" ? (
                  <>
                    <DropdownMenuItem onSelect={() => refresh.mutate()}><T source={"Update from Discord"} /></DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        toField.current = true;
                        setPasting(true);
                      }}
                    >
                       <T source={"Paste a new token"} /></DropdownMenuItem>
                  </>
                ) : null}
                <DropdownMenuItem asChild>
                  <a href={app?.portalUrl ?? `${PORTAL}/${own.id}/bot`} target="_blank" rel="noreferrer">
                     <T source={"Open Discord's developer site"} /> <ExternalLink aria-hidden className="ml-auto" />
                    <span className="sr-only">  <T source={"(opens in a new tab)"} /></span>
                  </a>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      </div>
      <div aria-live="polite" className="text-[13px] text-muted-foreground empty:hidden">
        {refresh.isPending ? (
          <span className="inline-flex items-center gap-1.5">
            <Loader2 aria-hidden className="size-3 animate-spin" />
             <T source={"Asking Discord…"} /></span>
        ) : refresh.isError ? (
          <span className="text-dc-red-text">{errorText(refresh.error)}</span>
        ) : refresh.isSuccess ? (
          translateMessage("Up to date with Discord.")
        ) : null}
      </div>
      {own && pasting ? (
        <div ref={tokenBox} className="grid gap-2">
          {/* Needing one, the notice above the tabs has said what a token is. */}
          {own.status === "ready" ? (
            <p className="text-[13px] text-muted-foreground"><T source={"A token is the key Discord gives you for your app. Paste a new one here after you reset it on Discord."} /></p>
          ) : null}
          <TokenField
            appId={own.id}
            submitLabel="Save"
            onCancel={donePasting}
            onToken={async (token) => {
              const saved = await newToken(token);
              donePasting();
              toast.success(`New token saved for ${saved.name}`);
            }}
          />
        </div>
      ) : null}
      {/* The notice above the tabs leaves Message Content to this row while Settings is open, so it shows once. */}
      {own?.status === "ready" && app && !app.messageContent && readsMessages ? (
        <div className="flex flex-wrap items-center gap-3 rounded-md border border-brand/35 bg-brand/12 px-4 py-3 text-sm">
          <Info aria-hidden className="size-[18px] shrink-0 text-dc-blurple-text" />
          <p className="min-w-[200px] flex-1">
            {own.name}  <T source={"can only read messages that mention it, reply to it, or are DMs. Discord's Message Content setting lets it read every message in its channels."} /></p>
          <Button variant="grey" className={small} disabled={content.isPending} onClick={() => content.mutate()}>
             <T source={"Turn it on"} /></Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * An own app's client secret: with it, Add to Discord is one Discord screen that picks the server (then the channel here) (its
 * code grant needs the secret, and our redirect under the app's OAuth2 Redirects). Without it, the page picks. It's
 * optional, and its steps on Discord's developer site stay behind Set it up.
 */
function ClientSecretRow({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const save = useMutation({
    mutationFn: (value: string | null) => api.setAppClientSecret(app.id, value),
    onSuccess: (fresh) => {
      storeApp(client, fresh);
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      toast.success(fresh.clientSecret ? translateText("Add to Discord is one screen for {value1} now", { value1: String(app.name) }) : translateText("{value1}'s client secret is removed", { value1: String(app.name) }));
    },
  });
  if (app.clientSecret)
    return (
      <Row title={t("Add to Discord in one screen")} hint={`On: Discord's own screen picks the server, then you pick the channel here for ${bot.name}.`} error={save.isError ? errorText(save.error) : null}>
        <Button variant="grey" className={small} disabled={save.isPending} onClick={() => save.mutate(null)}>
           <T source={"Turn off"} /></Button>
      </Row>
    );
  return (
    <Row column title={t("Add to Discord in one screen")} hint="Optional. Without it, Add to Discord still works: you pick the channel here." error={save.isError ? errorText(save.error) : null}>
      <Collapsible>
        <CollapsibleTrigger className="group inline-flex min-h-8 items-center gap-1 rounded-sm text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
           <T source={"Set it up"} /><span className="sr-only">  <T source={"(Add to Discord in one screen)"} /></span>
          <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-1 grid gap-3">
          <p className="text-[13px] text-muted-foreground"><T source={"Then Discord's own screen picks the server, and you pick the channel here. It takes two steps on Discord's developer site:"} /></p>
          <ClientSecretForm appName={app.name} oauthPortalUrl={app.oauthPortalUrl} installRedirectUri={app.installRedirectUri} busy={save.isPending} onSecret={(secret) => save.mutateAsync(secret)} />
        </CollapsibleContent>
      </Collapsible>
    </Row>
  );
}

/** Its name on Camel's app: also its command, so lowercase. The rules only show when one is broken. */
function NameRow({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const bots = useBots();
  const command = useFirstCommand(bot);
  const id = useId();
  const [typed, setTyped] = useState(bot.name);
  const next = slugName(typed);
  const others = (bots.data ?? []).filter((other) => other.id !== bot.id).map((other) => other.name);
  const problem = handleProblem(typed, others, bot.name);
  const changed = !!next && next !== bot.name;
  const rename = useMutation({
    mutationFn: () => api.updateBot(bot.id, { name: next }),
    onSuccess: (renamed) => {
      storeBot(client, renamed);
      // Whether its link can be on depends on the name too (a reserved one can't): read it again, as server-profile.tsx does.
      void client.invalidateQueries({ queryKey: publicLinkKey(bot.id) });
      toast.success(translateText("Renamed to {value1}", { value1: String(renamed.name) }));
    },
  });
  return (
    <Row
      title={t("Name")}
      hint={
        <>
           <T source={"Used in its commands ("} /><code className="font-mono text-foreground">{commandText({ ...bot, name: (newNameRefusal(next, bot.name) ? "" : next) || bot.name }, command ?? "help")}</code><T source={") and here in Camel. Lowercase, because it's also the command. The name people see in its servers is under Look in Discord, below."} /></>
      }
      error={(changed ? problem : null) ?? (rename.isError ? errorText(rename.error) : null)}
    >
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (changed && !problem) rename.mutate();
        }}
      >
        <label htmlFor={id} className="sr-only">
           <T source={"Name"} /></label>
        <input
          id={id}
          value={typed}
          maxLength={32}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          onChange={(event) => {
            setTyped(event.target.value);
            rename.reset();
          }}
          className={field}
        />
        {changed ? (
          <Button type="submit" variant="blurple" className={small} disabled={!!problem || rename.isPending}>
             <T source={"Save"} /></Button>
        ) : null}
      </form>
    </Row>
  );
}

/** Discord's own words when it says no, as the server passes them on ("Try again in 58 minutes"). */
const discordSays = (error: unknown) => errorText(error);

/** Why its own app's name and picture can't change now (its app isn't ready). */
const lockedHint = (status: DiscordApp["status"], what: "it" | "them" = "it") =>
  status === "needs_token" ? translateText("You can change {value1} after you paste a new token.", { value1: String(what) }) : status === "disabled" ? translateText("You can't change {value1} while its Discord app is turned off.", { value1: String(what) }) : translateText("You can't change {value1}: its Discord app was deleted.", { value1: String(what) });

/** On its own app the name is the app's, and changes it in Discord too; the bot's name in Camel follows. */
function OwnNameRow({ bot, appId }: { bot: Bot; appId: string }) {
  const { t } = useI18n();
  const id = useId();
  const own = bot.app!;
  const locked = own.status !== "ready";
  const [typed, setTyped] = useState(own.name);
  const update = useAppUpdate(appId, bot.id);
  const next = typed.trim();
  const changed = !!next && next !== own.name;
  // A new name that's a known one (a popular bot's, or Discord's own): said before anything is sent, and Save is off.
  const refused = changed ? (newNameRefusal(next, own.name)?.text ?? null) : null;
  return (
    <Row
      title={t("Name")}
      hint={locked ? lockedHint(own.status) : "Changes it in Discord too. Discord allows about two name changes an hour."}
      error={refused ?? (update.isError ? discordSays(update.error) : null)}
    >
      <form
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (changed && !locked && !refused) update.mutate({ name: next }, { onSuccess: (app) => toast.success(`Renamed to ${app.name}, in Discord too`) });
        }}
      >
        <label htmlFor={id} className="sr-only">
           <T source={"Name"} /></label>
        <input
          id={id}
          value={typed}
          minLength={2}
          maxLength={32}
          disabled={locked}
          autoComplete="off"
          onChange={(event) => {
            setTyped(event.target.value);
            update.reset();
          }}
          className={field}
        />
        {changed && !locked ? (
          <Button type="submit" variant="blurple" className={small} disabled={update.isPending || next.length < 2 || !!refused}>
             <T source={"Save"} /></Button>
        ) : null}
      </form>
    </Row>
  );
}

/** A change to its own app in Discord (PATCH /api/apps/{id}); its bot's name follows the app's. */
function useAppUpdate(appId: string, botId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: AppPatch) => api.updateApp(appId, patch),
    onSuccess: (app) => {
      storeApp(client, app);
      void client.invalidateQueries({ queryKey: keys.bot(botId), exact: true });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      // A rename can turn its page off (a look-alike name) or back on.
      void client.invalidateQueries({ queryKey: keys.publicLink(botId) });
    },
  });
}

/**
 * Its picture on Camel's app, the one place to change it: a picture of your own, or an emoji on a background colour
 * (picking one replaces an upload, and the other way around). Your other bots' pictures can't be picked. It saves on
 * click. One picture: with a look in Discord, it goes there too (an emoji drawn on its colour), so Camel and Discord
 * never show different ones; Look in Discord uses it.
 */
function PictureRow({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const update = useUpdateBot(bot.id);
  const bots = useBots();
  const look = useServerProfile(bot.id).data?.profile ?? null;
  const used = usedPictures((bots.data ?? []).filter((other) => other.id !== bot.id));
  // One notice at a time, however many are picked in a row.
  const saved = (where: string) => toast.success(translateText("{value1}'s picture is saved, {value2}", { value1: String(bot.name), value2: String(where) }), { id: `picture-${bot.id}` });
  const choose = (patch: BotPatch, forDiscord: () => string, quiet: boolean) =>
    update.mutate(patch, {
      onSuccess: () => {
        if (!look) return void (quiet || saved("in Camel"));
        api.saveServerProfile(bot.id, { avatar: forDiscord() }).then(
          (fresh) => {
            client.setQueryData(keys.serverProfile(bot.id), fresh);
            saved("in Camel and Discord");
          },
          (error) => toast.error(translateText("{value1}'s picture is saved in Camel, but not in Discord: {value2}", { value1: String(bot.name), value2: String(errorText(error)) })),
        );
      },
    });
  return (
    <Row title={t("Picture")} hint="Its picture here in Camel, and in its look in Discord when it has one." column>
      <PicturePicker
        label={translateMessage("Picture for {value1}", { value1: bot.name })}
        value={bot.picture ? null : { emoji: bot.avatarEmoji, color: pictureColor(bot.avatarEmoji, bot.avatarColor) ?? "#4f545c" }}
        upload={bot.picture}
        onUpload={(uri) => choose({ picture: uri }, () => uri, false)}
        used={used}
        // An emoji picked without a look says nothing: it shows at once, here and in the rail.
        onEmoji={(chosen) => choose({ avatarEmoji: chosen.emoji, avatarColor: chosen.color, ...(bot.picture ? { picture: null } : {}) }, () => emojiPicture(chosen.emoji, chosen.color), true)}
      />
    </Row>
  );
}

/** Its own app's picture and banner, in Discord too, and More profile options (About me, presence). */
function OwnPictureRow({ bot, app }: { bot: Bot; app: DiscordApp | undefined }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const own = bot.app!;
  const locked = own.status !== "ready";
  const update = useAppUpdate(own.id, bot.id);
  const file = useRef<HTMLInputElement>(null);
  const bannerFile = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const banner = app?.bannerUrl ?? null;
  return (
    <Row
      title={t("Picture and banner")}
      hint={locked ? lockedHint(own.status, "them") : "Changes them in Discord too."}
      error={problem ?? (update.isError ? discordSays(update.error) : null)}
      column
    >
      <div className="flex flex-wrap items-center gap-3">
        <BotPicture picture={own.avatarUrl} emoji={bot.avatarEmoji} className="size-16 text-[64px]" />
        <input
          ref={file}
          type="file"
          name="picture"
          accept="image/png,image/jpeg,image/gif,image/webp"
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={async (event) => {
            const picked = event.target.files?.[0];
            event.target.value = "";
            if (!picked) return;
            setProblem(null);
            try {
              const avatar = await imageDataUri(picked, 1024, 1024);
              update.mutate({ avatar }, { onSuccess: (saved) => toast.success(`${saved.name}'s picture is updated in Discord`) });
            } catch (error) {
              setProblem(errorText(error));
            }
          }}
        />
        <Button variant="grey" className={small} disabled={locked || update.isPending} onClick={() => file.current?.click()}>
          <Upload aria-hidden />
           <T source={"Upload a picture"} /></Button>
      </div>
      {/* Its banner (PATCH /users/@me, as the picture): what its profile shows above its picture. */}
      {app ? (
        <div className="flex flex-wrap items-center gap-3">
          {banner ? <img src={banner} alt={t("")} className="aspect-[5/2] h-16 rounded-md object-cover" /> : null}
          <input
            ref={bannerFile}
            type="file"
            name="banner"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={async (event) => {
              const picked = event.target.files?.[0];
              event.target.value = "";
              if (!picked) return;
              setProblem(null);
              try {
                const uri = await profileImage(picked, "banner");
                update.mutate({ banner: uri }, { onSuccess: (saved) => toast.success(`${saved.name}'s banner is updated in Discord`) });
              } catch (error) {
                setProblem(errorText(error));
              }
            }}
          />
          <Button variant="grey" className={small} disabled={locked || update.isPending} onClick={() => bannerFile.current?.click()}>
            {banner ? translateMessage("Change the banner") : translateMessage("Add a banner")}
          </Button>
          {banner ? (
            <Button
              variant="text-link"
              className={small}
              disabled={locked || update.isPending}
              onClick={() => update.mutate({ banner: null }, { onSuccess: (saved) => toast.success(`${saved.name}'s banner is removed in Discord`) })}
            >
               <T source={"Remove the banner"} /></Button>
          ) : null}
        </div>
      ) : null}
      {!locked && app ? <ProfileMore key={app.id} bot={bot} app={app} /> : null}
    </Row>
  );
}

/** About me and presence (status and activity), one click away; Save to Discord once something changed. */
function ProfileMore({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const update = useAppUpdate(app.id, bot.id);
  const [about, setAbout] = useState(app.description);
  const [presence, setPresence] = useState(() => presenceForm(app));
  const aboutId = useId();
  const aboutNotesId = useId();
  const statusId = useId();
  const typeId = useId();
  const textId = useId();
  const urlId = useId();
  const presenceChange = presencePatch(app, presence);
  const problem = presenceChange ? presenceProblem(presence) : null;
  const changed = about !== app.description || presenceChange !== null;
  // An About me that loaded longer than it takes (written in Discord's developer portal): Save shows, off, until it fits.
  const aboutTooLong = aboutMeTooLongHere(about, "ownApp");
  const field = "h-8 rounded-md border border-input bg-dc-field px-2.5 text-sm text-dc-strong outline-none focus:border-brand";
  const select = "h-8 w-full rounded-md border-input bg-dc-field text-sm text-dc-strong";
  const line = presenceLine(presence);
  return (
    <Collapsible>
      <CollapsibleTrigger className="group inline-flex min-h-8 items-center gap-1 rounded-sm text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
         <T source={"More profile options"} /> <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent className="mt-1 grid gap-3">
        <div className="grid gap-1">
          <label htmlFor={aboutId} className="grid gap-1 text-[13px] text-muted-foreground">
             <T source={"About me"} /> <textarea
              id={aboutId}
              rows={3}
              maxLength={ABOUT_ME_MAX.ownApp}
              value={about}
              placeholder={t("What it does, in a line or two.")}
              aria-describedby={aboutNotesId}
              onChange={(event) => setAbout(event.target.value)}
              className="resize-none rounded-md border border-input bg-dc-field px-2.5 py-2 text-sm text-dc-strong outline-none focus:border-brand"
            />
          </label>
          <AboutMeNotes id={aboutNotesId} text={about} app="ownApp" line={madeWithShown(bot)} />
        </div>
        <MadeWithSwitch bot={bot} />
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="grid gap-1 text-[13px] text-muted-foreground">
            <label htmlFor={statusId}><T source={"Status"} /></label>
            <Select value={presence.status} onValueChange={(status) => setPresence({ ...presence, status: status as PresenceStatus })}>
              <SelectTrigger id={statusId} className={select}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PRESENCE_STATUSES.map((status) => (
                  <SelectItem key={status} value={status}>{translateText(STATUS_LABELS[status])}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="grid gap-1 text-[13px] text-muted-foreground">
            <label htmlFor={typeId}><T source={"Activity"} /></label>
            <Select value={presence.type} onValueChange={(type) => setPresence({ ...presence, type: type as ActivityType })}>
              <SelectTrigger id={typeId} className={select}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ACTIVITY_TYPES.map((type) => (
                  <SelectItem key={type} value={type}>{translateText(TYPE_LABELS[type])}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <label htmlFor={textId} className="grid gap-1 text-[13px] text-muted-foreground">
          {presence.type === "custom" ? translateMessage("Custom status") : translateMessage("Activity text")}
          <input
            id={textId}
            maxLength={128}
            value={presence.text}
            placeholder={presence.type === "custom" ? translateMessage("🎯 Playing trivia") : translateMessage("trivia")}
            onChange={(event) => setPresence({ ...presence, text: event.target.value })}
            className={field}
          />
        </label>
        {presence.type === "streaming" ? (
          <label htmlFor={urlId} className="grid gap-1 text-[13px] text-muted-foreground">
             <T source={"Stream link"} /> <input
              id={urlId}
              type="url"
              maxLength={512}
              value={presence.url}
              placeholder={t("https://twitch.tv/…")}
              onChange={(event) => setPresence({ ...presence, url: event.target.value })}
              className={field}
            />
            <span className="text-xs"><T source={"Discord shows the live stream only for twitch.tv and youtube.com links."} /></span>
          </label>
        ) : null}
        {line ? <p className="text-xs text-muted-foreground"><T source={"On Discord:"} /> {line}</p> : null}
        {problem ? <p className="text-[13px] text-dc-red-text">{problem}</p> : null}
        {update.isError ? (
          <p role="alert" className="text-[13px] text-dc-red-text">
            {discordSays(update.error)}
          </p>
        ) : null}
        {changed || aboutTooLong ? (
          <div>
            <Button
              variant="blurple"
              className={small}
              disabled={update.isPending || problem !== null || aboutTooLong}
              onClick={() =>
                update.mutate(
                  { ...(about !== app.description ? { description: about } : {}), ...presenceChange },
                  { onSuccess: (saved) => toast.success(`${saved.name}'s profile is updated in Discord`) },
                )
              }
            >
               <T source={"Save to Discord"} /></Button>
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Pause, download or delete, behind one row. */
function MoreRow({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const update = useUpdateBot(bot.id);
  const [deleting, setDeleting] = useState(false);
  const pauseId = useId();
  const paused = bot.status === "paused";
  return (
    <div className="border-t px-4 py-2">
      <Collapsible>
        <CollapsibleTrigger className="group inline-flex min-h-8 items-center gap-1 rounded-sm py-1 text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
           <T source={"Pause, download or delete"} /> <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
        </CollapsibleTrigger>
        <CollapsibleContent className="grid">
          {bot.releasedVersion !== null || paused ? (
            <div className="flex items-center gap-4 py-3">
              <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
                <label htmlFor={pauseId} className="font-semibold text-dc-strong">
                   <T source={"Pause"} /></label>
                <span className="text-[13px] text-muted-foreground">{paused ? translateMessage("{value1} is paused: it ignores messages and commands.", { value1: bot.name }) : translateMessage("Stop answering in Discord for now. Nothing is lost.")}</span>
              </div>
              <Switch
                id={pauseId}
                checked={paused}
                className="data-[state=checked]:bg-brand"
                onCheckedChange={(next) => update.mutate({ paused: next }, { onSuccess: (saved) => toast(next ? `${saved.name} is paused` : `${saved.name} is answering again`) })}
              />
            </div>
          ) : null}
          <div className="flex flex-col gap-3 border-t py-3 sm:flex-row sm:items-center">
            <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
              <b className="font-semibold text-dc-strong"><T source={"Download its data"} /></b>
              <span className="text-[13px] text-muted-foreground"><T source={"A copy of everything"} /> {bot.name}  <T source={"has saved."} /></span>
            </div>
            <Button asChild variant="grey" className={small}>
              <a href={api.exportUrl(bot.id)} download>
                <Download aria-hidden />
                 <T source={"Download"} /></a>
            </Button>
          </div>
          <div className="flex flex-col gap-3 border-t py-3 sm:flex-row sm:items-center">
            <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
              <b className="font-semibold text-dc-red-text"><T source={"Delete bot"} /></b>
              <span className="text-[13px] text-muted-foreground"><T source={"Removes it from Discord and erases its versions and data for good."} /></span>
            </div>
            <Button variant="ghost" className={cn(small, "border border-destructive text-dc-red-text hover:bg-destructive hover:text-white")} onClick={() => setDeleting(true)}>
              <Trash2 aria-hidden />
               <T source={"Delete"} /></Button>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <DeleteDialog bot={bot} open={deleting} onOpenChange={setDeleting} />
    </div>
  );
}

/**
 * Deleting erases it for good: a copy first if you want one, then its name typed to confirm. While its own app can't be
 * used (needs a new token, or deleted on Discord), Remove app is offered first: often what was meant, and it keeps the
 * bot's code and versions.
 */
function DeleteDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [typed, setTyped] = useState("");
  // Phone keyboards capitalize the first letter and add spaces: the name matches ignoring case and outer whitespace.
  const confirmed = typed.trim().toLowerCase() === bot.name.toLowerCase();
  const inputId = useId();
  const remove = useMutation({
    mutationFn: () => api.deleteBot(bot.id),
    onSuccess: () => {
      client.setQueryData<Bot[]>(keys.bots, (bots) => bots?.filter((candidate) => candidate.id !== bot.id));
      client.removeQueries({ queryKey: keys.bot(bot.id) });
      toast(translateText("{value1} is deleted", { value1: String(bot.name) }));
      void navigate({ to: "/" });
    },
  });
  const change = (next: boolean) => {
    onOpenChange(next);
    setTyped("");
    remove.reset();
  };
  return (
    <AlertDialog open={open} onOpenChange={change}>
      <AlertDialogContent className="border-input bg-popover">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-dc-strong"><T source={"Delete"} /> {bot.name}?</AlertDialogTitle>
          <AlertDialogDescription>
            {bot.bindings.length ? translateMessage("{value1} leaves every server it's in, and its", { value1: bot.name }) : `${bot.name}'s`}  <T source={"versions and saved data are gone for good. This can't be undone."} /></AlertDialogDescription>
        </AlertDialogHeader>
        {bot.app && (bot.app.status === "needs_token" || bot.app.status === "deleted") ? (
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-warning/35 bg-warning/10 px-3 py-2.5 text-[13px]">
            <p className="min-w-[200px] flex-1">
              {bot.app.status === "deleted" ? translateMessage("{value1} was deleted on Discord.", { value1: bot.app.name }) : translateMessage("Discord stopped accepting {value1}'s token.", { value1: bot.app.name })}  <T source={"Deleting"} /> {bot.name}  <T source={"also erases its code and versions. To keep them, remove the app instead:"} /> {bot.name}  <T source={"moves to Camel's app, ready for another app or server."} /></p>
            <RemoveApp bot={bot} appId={bot.app.id} app={bot.app.name} onRemoved={() => change(false)} label={t("Remove app instead…")} />
          </div>
        ) : null}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md bg-muted px-3 py-2.5">
          <span className="text-[13px] text-muted-foreground"><T source={"Want to keep its data?"} /></span>
          <Button asChild variant="grey" className={small}>
            <a href={api.exportUrl(bot.id)} download>
               <T source={"Download a copy first"} /></a>
          </Button>
        </div>
        <form
          id="delete-bot"
          className="grid gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (confirmed) remove.mutate();
          }}
        >
          <label htmlFor={inputId} className="text-[13px] text-muted-foreground">
             <T source={"Type"} /> <strong className="text-dc-strong">{bot.name}</strong>  <T source={"to confirm"} /></label>
          <input id={inputId} value={typed} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus onChange={(event) => setTyped(event.target.value)} className={cn(field, "sm:w-full")} />
        </form>
        {remove.isError ? (
          <p role="alert" className="text-[13px] text-dc-red-text">
            {errorText(remove.error)}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel asChild>
            <Button variant="text-link"><T source={"Cancel"} /></Button>
          </AlertDialogCancel>
          <Button type="submit" form="delete-bot" variant="danger" disabled={!confirmed || remove.isPending}>
             <T source={"Delete"} /> {bot.name}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
