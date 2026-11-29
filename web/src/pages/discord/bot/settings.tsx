import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Download, ExternalLink, Info, Loader2, MoreHorizontal, Trash2, Upload } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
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
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { fieldLabel, Select, Switch } from "@/components/discord/controls";
import { useConfirm } from "@/components/discord/confirm";
import { PresenceIcon } from "@/components/discord/presence-icon";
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
import { publicLinkKey } from "./public-link";
import { ConfigRow } from "./config";
import { SecretsRow, YourSecretsRow } from "./secrets";
import { UnsavedBar } from "./page/unsaved-bar";
import { useLinkedRow } from "./linked-place";
import { SettingsWindow, WindowRow, type WindowOpening } from "./settings-window";
import { TransferRow } from "./transfer";
import { UnsavedDock, useUnsavedBlock } from "./unsaved-tabs";

import {T, useI18n} from "@/i18n";

const PORTAL = "https://discord.com/developers/applications";
/**
 * A row's text field: the app's small field (index.css, `.dc-field`), a narrow one beside its words on a wider screen.
 * Brought into view (as the unsaved changes bar appears under it), it stops above the tab's docked bar.
 */
const field = "dc-field is-sm sm:w-52 scroll-mb-24";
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

function Row({ place, title, hint, error, column, children }: { place: "name" | "picture" | "one-screen"; title: string; hint?: ReactNode; error?: string | null; column?: boolean; children?: ReactNode }) {
  const id = useLinkedRow(place);
  return (
    <div id={id} className={cn("flex scroll-mt-20 gap-4 border-t px-4 py-3.5 first:border-t-0", column ? "flex-col" : "flex-col sm:flex-row sm:items-center")}>
      <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
        <b data-row-title tabIndex={-1} className="font-semibold text-dc-strong outline-none">{title}</b>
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
 * Only settings (docs/discord-ui.md): the Discord app it runs on, its name and picture, its look in Discord (on
 * Camel's app) or More profile options (on its own), its voice and secrets, and Pause, download or delete. What stops
 * it answering shows above the tabs instead, with its fix. How other people get to use it is the Share tab's
 * (share.tsx), and its editors have their own tab.
 */
export function SettingsPanel({ bot, onSwitchApp, secret }: { bot: Bot; onSwitchApp: () => void; secret?: string | undefined }) {
  // A shared bot's collaborator (src/api/sharing.ts) changes its settings, but not its Discord app, its secrets or
  // webhooks, nor deletes it: those are its owner's. Secrets they set themselves stay theirs to remove.
  const collaborator = collaborates(bot);
  const app = useApp(collaborator ? null : bot.app?.id ?? null);
  // One Discord settings list: each block saves at once, or is a row that opens a window with its own unsaved changes
  // bar (settings-window.tsx). Name is the one exception: its bar docks under the card at the bottom of the screen
  // (unsaved-tabs.tsx), so the tab never shows two.
  if (collaborator) return (
    <UnsavedDock>
      <div className="rounded-xl border bg-card">
        {bot.app ? null : <NameRow key={bot.name} bot={bot} />}
        {bot.app ? null : <PictureRow bot={bot} />}
        {bot.app ? null : <ServerProfileRow bot={bot} onSwitchApp={onSwitchApp} />}
        <VoiceRow bot={bot} />
        <ConfigRow bot={bot} />
        <SafetyRow bot={bot} />
        {/* Their own keys (after a transfer, the old owner's): theirs to remove. */}
        <YourSecretsRow bot={bot} />
      </div>
    </UnsavedDock>
  );

  return (
    <UnsavedDock>
      <div className="rounded-xl border bg-card">
        <AppRow bot={bot} app={app.data} onSwitchApp={onSwitchApp} />
        {bot.app && app.data ? <ClientSecretRow bot={bot} app={app.data} /> : null}
        {bot.app ? <OwnNameRow key={bot.app.name} bot={bot} appId={bot.app.id} /> : <NameRow key={bot.name} bot={bot} />}
        {bot.app ? <OwnPictureRow bot={bot} app={app.data} /> : <PictureRow bot={bot} />}
        {bot.app && bot.app.status === "ready" && app.data ? <ProfileRow key={app.data.id} bot={bot} app={app.data} /> : null}
        {bot.app ? null : <ServerProfileRow bot={bot} onSwitchApp={onSwitchApp} />}
        <VoiceRow bot={bot} />
        <ConfigRow bot={bot} />
        <SecretsRow key={secret} bot={bot} asked={secret} />
        <SafetyRow bot={bot} />
        <WebhooksRow bot={bot} />
        {/* Just above Delete bot (in Pause, download or delete), as quiet as it: a grey button, never a primary one. */}
        <TransferRow bot={bot} />
        <MoreRow bot={bot} />
      </div>
    </UnsavedDock>
  );
}

/** The Discord app it runs on, in one line, with Change (the Switch app picker) and, for its own app, a ⋯ menu. */
function AppRow({ bot, app, onSwitchApp }: { bot: Bot; app: DiscordApp | undefined; onSwitchApp: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const client = useQueryClient();
  const command = useFirstCommand(bot);
  const check = useCheck(bot.id);
  const id = useLinkedRow("app");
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
    <div id={id} className="flex scroll-mt-20 flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <b data-row-title tabIndex={-1} className="text-sm font-semibold text-dc-strong outline-none"><T source={"Discord app"} /></b>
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
 * optional: a row that opens its steps on Discord's developer site in a window, which closes once the secret is saved.
 */
function ClientSecretRow({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const [open, setOpen] = useState<WindowOpening | null>(null);
  const [confirm, confirmDialog] = useConfirm();
  // Saved, the window goes with the row's button that opened it: the focus goes to Turn off, which took its place.
  const turnOff = useRef<HTMLButtonElement>(null);
  const save = useMutation({
    mutationFn: (value: string | null) => api.setAppClientSecret(app.id, value),
    onSuccess: (fresh) => {
      storeApp(client, fresh);
      void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      toast.success(fresh.clientSecret ? translateText("Add to Discord is one screen for {value1} now", { value1: String(app.name) }) : translateText("{value1}'s client secret is removed", { value1: String(app.name) }));
      if (!fresh.clientSecret) return;
      setOpen(null);
      window.setTimeout(() => turnOff.current?.focus(), 50);
    },
  });
  const hint = t("The same secret lets {bot}'s dashboard open inside Discord.", { bot: bot.name });
  // The same secret opens the bot's dashboard in Discord: while that's on, or has been opened, turning it off asks first.
  const turnOffSecret = async () => {
    if ((bot.app?.activity?.on || bot.app?.activity?.seen) && !await confirm({
      title: t("Turn off"),
      text: t("Turning this off also stops {bot}'s dashboard opening in Discord.", { bot: bot.name }),
      action: t("Turn off"),
      cancel: t("Keep it"),
      tone: "danger",
    })) return;
    save.mutate(null);
  };
  return (
    <>
      {app.clientSecret ? (
        <Row place="one-screen" title={t("Add to Discord in one screen")} hint={<>{t("Discord's own screen picks the server. Then you pick the channel here for {bot}.", { bot: bot.name })} {hint}</>} error={save.isError ? errorText(save.error) : null}>
          <Button ref={turnOff} variant="grey" className={small} disabled={save.isPending} onClick={() => void turnOffSecret()}>
             <T source={"Turn off"} /></Button>
        </Row>
      ) : (
        <WindowRow place="one-screen" title={t("Add to Discord in one screen")} summary={<>{t("Optional. Without it, Add to Discord still works, and you pick the channel here.")} {hint}</>} onOpen={setOpen} />
      )}
      {confirmDialog}
      {open ? (
        <SettingsWindow linkedRow={open.linkedRow} title={t("Add to Discord in one screen")} onClose={() => setOpen(null)}>
          <p className="text-sm text-muted-foreground">{t("Then Discord's own screen picks the server, and you pick the channel here. It takes two steps in Discord's Developer Portal.")}</p>
          {/* Why Discord didn't take a secret is the form's own line, under its box (secret-box.tsx). */}
          <ClientSecretForm appName={app.name} oauthPortalUrl={app.oauthPortalUrl} installRedirectUri={app.installRedirectUri} busy={save.isPending} onSecret={(secret) => save.mutateAsync(secret)} />
        </SettingsWindow>
      ) : null}
    </>
  );
}

/** Bots just renamed here, whose Name row starts again with the new name (its field is new). */
const renamedHere = new Set<string>();
/**
 * For a Name row as it starts: after a rename made here, the focus the old field or the bar's Save had goes to the new
 * field, unless that would bring up a phone's keyboard.
 */
function useFocusAfterRename(botId: string, id: string) {
  useEffect(() => {
    if (!renamedHere.delete(botId)) return;
    const at = document.activeElement;
    if ((!at || at === document.body) && !window.matchMedia("(pointer: coarse)").matches) document.getElementById(id)?.focus();
  }, [botId, id]);
}

/**
 * Its name on Camel's app: also its command, so lowercase. The rules only show when one is broken. A new name shows
 * the unsaved changes bar (the only one on the tab itself), whose "Save changes" (or Enter) saves it; a name refused
 * saves nothing, and the field takes the focus.
 */
function NameRow({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const bots = useBots();
  const command = useFirstCommand(bot);
  const id = `name-${bot.id}`;
  const formId = useId();
  const [typed, setTyped] = useState(bot.name);
  const next = slugName(typed);
  const others = (bots.data ?? []).filter((other) => other.id !== bot.id).map((other) => other.name);
  const problem = handleProblem(typed, others, bot.name);
  const changed = !!next && next !== bot.name;
  // Unsaved, it holds back another tab and leaving the page (unsaved-tabs.tsx): the bar shakes instead.
  useUnsavedBlock(changed);
  useFocusAfterRename(bot.id, id);
  const rename = useMutation({
    mutationFn: () => api.updateBot(bot.id, { name: next }),
    onSuccess: (renamed) => {
      renamedHere.add(bot.id);
      storeBot(client, renamed);
      // Whether its link can be on depends on the name too (a reserved one can't): read it again, as server-profile.tsx does.
      void client.invalidateQueries({ queryKey: publicLinkKey(bot.id) });
      toast.success(translateText("Renamed to {value1}", { value1: String(renamed.name) }));
    },
  });
  return (
    <Row place="name"
      title={t("Name")}
      hint={
        <>
           <T source={"Used in its commands ("} /><code className="font-mono text-foreground">{commandText({ ...bot, name: (newNameRefusal(next, bot.name) ? "" : next) || bot.name }, command ?? "help")}</code><T source={") and here in Camel. Lowercase, because it's also the command. The name people see in its servers is under Look in Discord, below."} /></>
      }
      error={(changed ? problem : null) ?? (rename.isError ? errorText(rename.error) : null)}
    >
      <form
        id={formId}
        noValidate
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!changed || rename.isPending) return;
          if (problem) return document.getElementById(id)?.focus();
          rename.mutate();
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
          aria-invalid={(changed && !!problem) || undefined}
          onChange={(event) => {
            setTyped(event.target.value);
            rename.reset();
          }}
          className={field}
        />
      </form>
      {changed ? <UnsavedBar form={formId} saving={rename.isPending} onReset={() => { setTyped(bot.name); rename.reset(); }} /> : null}
    </Row>
  );
}

/** Discord's own words when it says no, as the server passes them on ("Try again in 58 minutes"). */
const discordSays = (error: unknown) => errorText(error);

/** Why its own app's name and picture can't change now (its app isn't ready). */
const lockedHint = (status: DiscordApp["status"], what: "it" | "them" = "it") =>
  status === "needs_token" ? translateText("You can change {value1} after you paste a new token.", { value1: String(what) }) : status === "disabled" ? translateText("You can't change {value1} while its Discord app is turned off.", { value1: String(what) }) : translateText("You can't change {value1}: its Discord app was deleted.", { value1: String(what) });

/**
 * On its own app the name is the app's, and changes it in Discord too; the bot's name in Camel follows. A new name
 * shows the unsaved changes bar, as Name on Camel's app does.
 */
function OwnNameRow({ bot, appId }: { bot: Bot; appId: string }) {
  const { t } = useI18n();
  const id = `name-${bot.id}`;
  const formId = useId();
  const own = bot.app!;
  const locked = own.status !== "ready";
  const [typed, setTyped] = useState(own.name);
  const update = useAppUpdate(appId, bot.id);
  const next = typed.trim();
  const changed = !!next && next !== own.name;
  // A new name that's a known one (a popular bot's, or Discord's own), or too short: said before anything is sent,
  // and a save sends nothing.
  const refused = changed ? (newNameRefusal(next, own.name)?.text ?? (next.length < 2 ? t("Use at least 2 characters.") : null)) : null;
  useUnsavedBlock(changed && !locked);
  useFocusAfterRename(bot.id, id);
  return (
    <Row place="name"
      title={t("Name")}
      hint={locked ? lockedHint(own.status) : t("Changes it in Discord too. Discord allows about two name changes an hour.")}
      error={refused ?? (update.isError ? discordSays(update.error) : null)}
    >
      <form
        id={formId}
        noValidate
        className="flex items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!changed || locked || update.isPending) return;
          if (refused) return document.getElementById(id)?.focus();
          update.mutate({ name: next }, {
            onSuccess: (app) => {
              renamedHere.add(bot.id);
              toast.success(`Renamed to ${app.name}, in Discord too`);
            },
          });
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
          aria-invalid={!!refused || undefined}
          onChange={(event) => {
            setTyped(event.target.value);
            update.reset();
          }}
          className={field}
        />
      </form>
      {changed && !locked ? <UnsavedBar form={formId} saving={update.isPending} onReset={() => { setTyped(own.name); update.reset(); }} /> : null}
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
    <Row place="picture" title={t("Picture")} hint="Its picture here in Camel, and in its look in Discord when it has one." column>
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

/** Its own app's picture and banner, in Discord too: each saves as it's picked. */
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
    <Row place="picture"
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
    </Row>
  );
}

/**
 * About me and presence (status and activity), one row that opens them in a window. A change shows the window's unsaved
 * changes bar, whose "Save changes" saves it to Discord; while it shows, closing the window or another tab is held
 * back (the bar shakes). "Show “Made with camelAI”" saves at once, so it sits outside the form, after it.
 */
function ProfileRow({ bot, app }: { bot: Bot; app: DiscordApp }) {
  const { t } = useI18n();
  const [open, setOpen] = useState<WindowOpening | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  return (
    <>
      <WindowRow place="profile" title={t("More profile options")} summary={t("About me, status and activity")} onOpen={setOpen} />
      {open ? (
        <SettingsWindow linkedRow={open.linkedRow} title={t("More profile options")} box={box} onClose={() => setOpen(null)}>
          <ProfileMore bot={bot} app={app} box={box} />
        </SettingsWindow>
      ) : null}
    </>
  );
}

function ProfileMore({ bot, app, box }: { bot: Bot; app: DiscordApp; box: { current: HTMLDivElement | null } }) {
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
  const formId = useId();
  const presenceChange = presencePatch(app, presence);
  const problem = presenceChange ? presenceProblem(presence) : null;
  const changed = about !== app.description || presenceChange !== null;
  // An About me that loaded longer than it takes (written in Discord's developer portal): a save sends nothing until it fits.
  const aboutTooLong = aboutMeTooLongHere(about, "ownApp");
  const line = presenceLine(presence);
  useUnsavedBlock(changed);
  // Saved, the bar and its Save go: the focus it had goes to the window.
  const savedHere = useRef(false);
  useEffect(() => {
    if (!savedHere.current || changed) return;
    savedHere.current = false;
    if (!document.activeElement || document.activeElement === document.body) box.current?.focus();
  }, [changed, box]);
  const submit = () => {
    if (!changed || update.isPending) return;
    // About me too long, or a stream without its link: nothing is sent, and the field that says why takes the focus.
    if (aboutTooLong || problem !== null) return document.getElementById(aboutTooLong ? aboutId : urlId)?.focus();
    update.mutate(
      { ...(about !== app.description ? { description: about } : {}), ...presenceChange },
      {
        onSuccess: (saved) => {
          savedHere.current = true;
          toast.success(`${saved.name}'s profile is updated in Discord`);
        },
      },
    );
  };
  return (
    <>
      {/* A form, so the bar's "Save changes" (and Enter in a field) saves it. */}
      <form id={formId} noValidate className="grid gap-4" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <div className="grid gap-2">
          <label htmlFor={aboutId} className={fieldLabel}>
             <T source={"About me"} /></label>
          <textarea
            id={aboutId}
            rows={3}
            maxLength={ABOUT_ME_MAX.ownApp}
            value={about}
            placeholder={t("What it does, in a line or two.")}
            aria-describedby={aboutNotesId}
            onChange={(event) => setAbout(event.target.value)}
            className="dc-field py-2"
          />
          <AboutMeNotes id={aboutNotesId} text={about} app="ownApp" line={madeWithShown(bot)} />
        </div>
        <div className="grid gap-4 sm:grid-cols-2 sm:gap-3">
          <div className="grid gap-2">
            <label htmlFor={statusId} className={fieldLabel}><T source={"Status"} /></label>
            <Select
              id={statusId}
              value={presence.status}
              // Each with Discord's own status mark before it, as its status menu shows them.
              choices={PRESENCE_STATUSES.map((status) => ({ value: status, label: translateText(STATUS_LABELS[status]), icon: <PresenceIcon status={status} /> }))}
              onChange={(status) => setPresence({ ...presence, status: status as PresenceStatus })}
            />
          </div>
          <div className="grid gap-2">
            <label htmlFor={typeId} className={fieldLabel}><T source={"Activity"} /></label>
            <Select
              id={typeId}
              value={presence.type}
              choices={ACTIVITY_TYPES.map((type) => ({ value: type, label: translateText(TYPE_LABELS[type]) }))}
              onChange={(type) => setPresence({ ...presence, type: type as ActivityType })}
            />
          </div>
        </div>
        <div className="grid gap-2">
          <label htmlFor={textId} className={fieldLabel}>
            {presence.type === "custom" ? translateMessage("Custom status") : translateMessage("Activity text")}
          </label>
          <input
            id={textId}
            maxLength={128}
            value={presence.text}
            placeholder={presence.type === "custom" ? translateMessage("🎯 Playing trivia") : translateMessage("trivia")}
            onChange={(event) => setPresence({ ...presence, text: event.target.value })}
            className="dc-field"
          />
        </div>
        {presence.type === "streaming" ? (
          <div className="grid gap-2">
            <label htmlFor={urlId} className={fieldLabel}>
               <T source={"Stream link"} /></label>
            <input
              id={urlId}
              type="url"
              maxLength={512}
              value={presence.url}
              placeholder={t("https://twitch.tv/…")}
              aria-describedby={`${urlId}-note`}
              onChange={(event) => setPresence({ ...presence, url: event.target.value })}
              className="dc-field"
            />
            <span id={`${urlId}-note`} className="text-xs text-muted-foreground"><T source={"Discord shows the live stream only for twitch.tv and youtube.com links."} /></span>
          </div>
        ) : null}
        {line ? <p className="text-sm text-muted-foreground"><T source={"On Discord:"} /> {line}</p> : null}
        {problem ? <p className="text-sm text-dc-red-text">{problem}</p> : null}
        {update.isError ? (
          <p role="alert" className="text-sm text-dc-red-text">
            {discordSays(update.error)}
          </p>
        ) : null}
      </form>
      {/* Saves at once (paid credits), so it isn't part of the form the bar saves. */}
      {bot.madeWith ? <div className="border-t pt-5"><MadeWithSwitch bot={bot} /></div> : null}
      {changed ? <UnsavedBar form={formId} saving={update.isPending} onReset={() => { setAbout(app.description); setPresence(presenceForm(app)); update.reset(); }} /> : null}
    </>
  );
}

/**
 * Pause, download or delete: one row that opens them in a window. Each acts at once (Delete after its confirm), so the
 * window has no unsaved changes bar. A banned bot can only be downloaded.
 */
function MoreRow({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  const [open, setOpen] = useState<WindowOpening | null>(null);
  const title = bot.banned ? t("Download") : t("Pause, download or delete");
  return (
    <>
      <WindowRow place="more" title={title} summary={!bot.banned && bot.status === "paused" ? t("Paused") : undefined} onOpen={setOpen} />
      {open ? (
        <SettingsWindow linkedRow={open.linkedRow} title={title} onClose={() => setOpen(null)}>
          <MoreActions bot={bot} />
        </SettingsWindow>
      ) : null}
    </>
  );
}

function MoreActions({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const update = useUpdateBot(bot.id);
  const [deleting, setDeleting] = useState(false);
  const pauseId = useId();
  const paused = bot.status === "paused";
  return (
    <div className="grid [&>*+*]:border-t">
      {/* Banned: it stays paused until the camelBots team lifts the ban, so no switch. */}
      {!bot.banned && (bot.releasedVersion !== null || paused) ? (
        // The switch on its title's line, as Discord's settings rows (the words under it may wrap).
        <div className="flex items-start gap-4 pb-4">
          <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
            <label htmlFor={pauseId} className="font-semibold text-dc-strong">
               <T source={"Pause"} /></label>
            <span className="text-[13px] text-muted-foreground">{paused ? translateMessage("{value1} is paused: it ignores messages and commands.", { value1: bot.name }) : translateMessage("Stop answering in Discord for now. Nothing is lost.")}</span>
          </div>
          <Switch
            id={pauseId}
            // On the title's 20px line: 2px up (the dashboard's switch keeps its own margin).
            className="relative -top-0.5"
            checked={paused}
            onCheckedChange={(next) => update.mutate({ paused: next }, { onSuccess: (saved) => toast(next ? `${saved.name} is paused` : `${saved.name} is answering again`) })}
          />
        </div>
      ) : null}
      <div className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
        <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
          <b className="font-semibold text-dc-strong"><T source={"Download its data"} /></b>
          <span className="text-[13px] text-muted-foreground"><T source={"A copy of everything"} /> {bot.name}  <T source={"has saved."} /></span>
        </div>
        <Button asChild variant="grey" className={cn(small, "self-start sm:self-auto")}>
          <a href={api.exportUrl(bot.id)} download>
            <Download aria-hidden />
             <T source={"Download"} /></a>
        </Button>
      </div>
      {/* Banned: kept as it is for the camelBots team, so it can't be deleted. */}
      {bot.banned ? null : <div className="flex flex-col gap-3 pt-4 sm:flex-row sm:items-center">
        <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
          <b className="font-semibold text-dc-red-text"><T source={"Delete bot"} /></b>
          <span className="text-[13px] text-muted-foreground"><T source={"Removes it from Discord and erases its versions and data for good."} /></span>
        </div>
        <Button variant="ghost" className={cn(small, "self-start border border-destructive text-dc-red-text hover:bg-destructive hover:text-white sm:self-auto")} onClick={() => setDeleting(true)}>
          <Trash2 aria-hidden />
           <T source={"Delete"} /></Button>
      </div>}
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
      // Past the page's hold on leaving with unsaved settings (bot-page.tsx): there is nothing left to save them to.
      void navigate({ to: "/", ignoreBlocker: true });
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
