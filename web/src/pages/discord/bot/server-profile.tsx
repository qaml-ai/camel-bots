import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { newNameRefusal } from "@shared/known-names";
import { api, type Bot, type BotProfile, type ProfilePatch, type ServerIdentity, type ServerProfile } from "@/api";
import { errorText, keys, useCamelBot, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { AboutMeLines, AboutMeNotes, aboutMeTooLongHere } from "@/components/discord/made-with";
import { ProfileCard } from "@/components/discord/profile-card";
import { fieldLabel } from "@/components/discord/controls";
import { Button } from "@/components/ui/button";
import { pictureColor } from "@/lib/create-flow";
import { emojiPicture } from "@/lib/image";
import { LOOK_LIMITS, profileImage } from "@/lib/look";
import { lookInstead, sharesAServer } from "@/lib/look-shown";
import { madeWithShown } from "@/lib/made-with";
import { cn } from "@/lib/utils";
import { ABOUT_ME_MAX } from "@shared/made-with";
import { small } from "./problems";
import { AppTag } from "./settings";
import { MadeWithSwitch } from "./made-with-switch";
import { publicLinkKey } from "./public-link";
import { UnsavedBar } from "./page/unsaved-bar";
import { useUnsavedLeave } from "./page/unsaved-guard";
import { SettingsWindow, WindowRow, type WindowOpening } from "./settings-window";
import { useUnsavedBlock } from "./unsaved-tabs";

import {T, useI18n} from "@/i18n";

/** Discord's limit for a member's nick; a bio's is Discord's less the made-with line Camel adds at its end (@shared/made-with). */
const NAME_MAX = LOOK_LIMITS.name;
const BIO_MAX = ABOUT_ME_MAX.camelApp;
// The app's text field (index.css, `.dc-field`): 40px with 16px words, as a window's fields are; red-edged while
// `aria-invalid`.
const field = "dc-field";

function useSaveProfile(botId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: ProfilePatch | null) => api.saveServerProfile(botId, patch),
    onSuccess: (fresh, patch) => {
      client.setQueryData<ServerProfile>(keys.serverProfile(botId), fresh);
      // A new name (or none, with the look removed) can change whether its public link may be on: read it again.
      if (!patch || "displayName" in patch) void client.invalidateQueries({ queryKey: publicLinkKey(botId) });
    },
  });
}

/**
 * Its look in Discord on Camel's app (docs/discord-ui.md, "Server profile"): the name, picture, banner and About me
 * camelBot takes on in its servers, and per server whose look shows there and why: every Camel bot in a server shows
 * one look, the first bot added there with a look of its own. On the tab, one row that says how it shows (and where it
 * didn't update), opening it all in a window (settings-window.tsx) with its own unsaved changes bar.
 */
export function ServerProfileRow({ bot, onSwitchApp }: { bot: Bot; onSwitchApp?: () => void }) {
  const { t } = useI18n();
  const profile = useServerProfile(bot.id);
  const [open, setOpen] = useState<WindowOpening | null>(null);
  const box = useRef<HTMLDivElement | null>(null);
  const saved = profile.data?.profile;
  // Where its look didn't go through (not updated, or its name not yet): said on the row, so it isn't missed.
  const stuck = (profile.data?.servers ?? []).filter((server) => server.identity?.id === bot.id && (server.state === "failed" || server.state === "partial"));
  const summary = profile.isPending ? t("Loading…")
    : profile.isError ? <span className="text-dc-red-text">{errorText(profile.error)}</span>
    : <>
      {saved ? t("Shows as {name} in its servers", { name: saved.displayName || bot.name }) : t("Shows as camelBot in its servers")}
      {stuck.length ? <>{" "}<span aria-hidden="true">· </span><span className="text-warning">{t("Not updated everywhere")}</span></> : null}
    </>;
  return (
    <>
      <WindowRow place="look" ready={!!profile.data} title={t("Look in Discord")} summary={summary} onOpen={setOpen} />
      {open ? (
        <SettingsWindow linkedRow={open.linkedRow} title={t("Look in Discord")} box={box} onClose={() => setOpen(null)}>
          <LookWindow bot={bot} box={box} onSwitchApp={onSwitchApp ? () => { setOpen(null); onSwitchApp(); } : undefined} />
        </SettingsWindow>
      ) : null}
    </>
  );
}

/** What the window shows: what its look does, the look itself, and its servers. */
function LookWindow({ bot, box, onSwitchApp }: { bot: Bot; box: { current: HTMLDivElement | null }; onSwitchApp?: () => void }) {
  const profile = useServerProfile(bot.id);
  // Another bot's look, its own app instead: the window closes first, unless something here is unsaved (the bar shakes).
  const leave = useUnsavedLeave();
  return (
    <>
      <div className="grid gap-1 text-sm">
        <LookIntro bot={bot} data={profile.data} />
        <span className="text-muted-foreground"><T source={"Don't make it look like another bot, a person or Discord. Discord's rules don't allow it."} /></span>
      </div>
      {profile.isPending ? (
        <span role="status" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground">
          <Loader2 aria-hidden className="size-3.5 animate-spin" />
           <T source={"Loading…"} /></span>
      ) : profile.isError ? (
        <p role="alert" className="text-sm text-dc-red-text">
          {errorText(profile.error)}
        </p>
      ) : (
        <>
          <ProfileForm key={profile.data.profile?.updatedAt ?? "none"} bot={bot} data={profile.data} box={box} />
          <ServerList bot={bot} profile={profile.data.profile} servers={profile.data.servers} onSwitchApp={onSwitchApp ? () => leave(onSwitchApp) : undefined} />
        </>
      )}
    </>
  );
}

/**
 * What its look does, as it stands: with one saved, people see it in its servers; with none, camelBot shows there.
 * A server that shows another bot's look is named only when there is one.
 */
function LookIntro({ bot, data }: { bot: Bot; data: ServerProfile | undefined }) {
  const { t: translateMessage } = useMessageTranslation();
  const saved = data?.profile;
  const instead = data ? lookInstead(data.servers, bot.id) : null;
  return (
    <span className="text-muted-foreground">
      {saved ? translateMessage("In its servers, people see {value1} instead of camelBot.", { value1: saved.displayName || bot.name }) : translateMessage("Until you set a look, {value1} shows as camelBot in its servers.", { value1: bot.name })}  <T source={"DMs and Discord's add screen always show camelBot."} /> {/* Only where another person's (or bot's) look shows: and the way out. */}
      {instead ? translateMessage(" {value1}. If you want to show your custom look, use your own app.", { value1: instead }) : null}
    </span>
  );
}

/** The bot's picture from Settings' Picture as an image to send: the one uploaded for it, or its emoji drawn on its colour. */
async function pictureUri(bot: Bot): Promise<string> {
  if (!bot.picture) return emojiPicture(bot.avatarEmoji, pictureColor(bot.avatarEmoji, bot.avatarColor) ?? "#5865f2");
  if (bot.picture.startsWith("data:")) return bot.picture;
  const blob = await (await fetch(bot.picture)).blob();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error ?? new Error("That picture didn't load. Try again."));
    reader.readAsDataURL(blob);
  });
}

/**
 * The look: a preview of its profile card, its banner (saved as it's picked), and its name and About me (saved by the
 * unsaved changes bar). "Show “Made with camelAI”" and removing the look act at once, so they sit after the form.
 * `box`: the window, where the focus goes when what had it goes with a save.
 */
function ProfileForm({ bot, data, box }: { bot: Bot; data: ServerProfile; box: { current: HTMLDivElement | null } }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const save = useSaveProfile(bot.id);
  const saved = data.profile;
  const camel = useCamelBot();
  const [name, setName] = useState(saved?.displayName ?? "");
  const [bio, setBio] = useState(saved?.bio ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const bannerFile = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const nameHintId = useId();
  const nameProblemId = useId();
  const bioId = useId();
  const bioNotesId = useId();
  const formId = useId();
  const nameChanged = name.trim() !== (saved?.displayName ?? "");
  const bioChanged = bio.trim() !== (saved?.bio ?? "");
  const textChanged = nameChanged || bioChanged;
  // One that loaded longer than it takes (saved before the line, until a node start cuts it): a save sends nothing until it fits.
  const bioTooLong = aboutMeTooLongHere(bio, "camelApp");
  // A new display name that's a known one (a popular bot's, Discord's or camel's own): said under it, with Save off.
  const nameRefused = newNameRefusal(name.trim(), saved?.displayName)?.text ?? null;
  // Typed and not saved: the unsaved changes bar shows, and another tab, a banner or removing the look (each saves
  // something else, and the form starts again from what is saved) is held back: the bar shakes (unsaved-tabs.tsx).
  const guard = useUnsavedBlock(textChanged);
  // A save starts the form again (its key is the look's time): whatever had the focus (the bar's Save) is gone, and the
  // window takes it.
  useEffect(() => {
    const at = document.activeElement;
    if (!at || at === document.body) box.current?.focus();
  }, [box]);
  const send = async (patch: ProfilePatch | null, done: string) => {
    setProblem(null);
    setBusy(true);
    try {
      await save.mutateAsync(patch);
      // Its picture is the one from Settings' Picture: a look made now, or one without a picture, takes it too, in a
      // save of its own (one image a request).
      if (patch && !saved?.avatarUrl) client.setQueryData(keys.serverProfile(bot.id), await api.saveServerProfile(bot.id, { avatar: await pictureUri(bot) }));
      toast.success(done);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const reset = () => {
    setName(saved?.displayName ?? "");
    setBio(saved?.bio ?? "");
    setProblem(null);
  };
  const pickedBanner = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      void send({ banner: await profileImage(file, "banner") }, translateText("{value1}'s banner is saved", { value1: String(bot.name) }));
    } catch (error) {
      setProblem(errorText(error));
    }
  };
  const pending = busy || save.isPending;
  // Paid credits: whether its About me gets the made-with line (the preview and the hint follow it).
  const line = madeWithShown(bot);
  // The preview shows the look it has, or the one being typed (before Save, as it would be).
  const previewing = !!saved || textChanged;
  // The preview never shows a refused name: it keeps the one saved.
  const shownName = (nameRefused ? saved?.displayName : name.trim()) || bot.name;
  // Removing it changes every server it's in: camelBot there, unless another Camel bot there has a look of its own.
  const removed = !data.servers.length
    ? translateText("{value1}'s look is removed", { value1: String(bot.name) })
    : sharesAServer(data.servers)
      ? translateText("{value1}'s look is removed: it shows as camelBot in its servers, unless another Camel bot there has a look", { value1: String(bot.name) })
      : translateText("{value1}'s look is removed: it shows as camelBot in all its servers", { value1: String(bot.name) });
  return (
    <div className="grid gap-5">
      <div className="grid gap-3">
        {/* What people see on its profile card in a server it shows in: what the look leaves empty shows camelBot's own,
            but its About me ends with the made-with line (the line alone without one), as it's typed, unless its owner
            took the line off (paid credits: `line`). */}
        <ProfileCard
          role="group"
          aria-label={t("Preview")}
          className="rounded-lg border sm:max-w-sm"
          banner={saved?.bannerUrl ?? camel.bannerUrl}
          bannerColor="var(--color-brand)"
          face={
            saved?.avatarUrl ? (
              <BotPicture picture={saved.avatarUrl} emoji={bot.avatarEmoji} className="size-14 text-[56px]" />
            ) : previewing ? (
              // A look made now takes its picture from Settings' Picture.
              <BotPicture picture={bot.picture} emoji={bot.avatarEmoji} color={pictureColor(bot.avatarEmoji, bot.avatarColor) ?? undefined} className="size-14 text-[56px]" />
            ) : (
              <CamelBotFace camel={camel} size={56} />
            )
          }
          name={previewing ? shownName : camel.name}
          tag={<AppTag />}
          username={camel.tag}
          bio={previewing ? <AboutMeLines text={bio} app="camelApp" line={line} /> : camel.bio}
        />
        {/* Its picture has one place, Settings' Picture: in Camel, and in its look here. */}
        <p className="text-sm text-muted-foreground"><T source={"Uses the picture you picked under Picture."} /></p>
        <div className="flex flex-wrap items-center gap-2">
          <input ref={bannerFile} type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="sr-only" tabIndex={-1} aria-hidden onChange={pickedBanner} />
          <Button variant="grey" className={small} disabled={pending} onClick={() => guard.leave(() => bannerFile.current?.click())}>
            {saved?.bannerUrl ? translateMessage("Change the banner") : translateMessage("Add a banner")}
          </Button>
          {saved?.bannerUrl ? (
            <Button variant="text-link" className={small} disabled={pending} onClick={() => guard.leave(() => void send({ banner: null }, "Banner removed"))}>
               <T source={"Remove the banner"} /></Button>
          ) : null}
        </div>
      </div>
      <form
        id={formId}
        noValidate
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (!textChanged || pending) return;
          // A refused name or an About me too long: nothing is sent, and the field that says why takes the focus.
          if (nameRefused || bioTooLong) return document.getElementById(nameRefused ? nameId : bioId)?.focus();
          // Only what changed: a new name alone never fails on the About me it has.
          void send({ ...(nameChanged ? { displayName: name.trim() || null } : {}), ...(bioChanged ? { bio: bio.trim() || null } : {}) }, `${bot.name}'s look is saved`);
        }}
      >
        <div className="grid gap-2">
          <label htmlFor={nameId} className={fieldLabel}><T source={"Name people see in its servers"} /></label>
          <input
            id={nameId}
            value={name}
            maxLength={NAME_MAX}
            placeholder={bot.name}
            autoComplete="off"
            aria-invalid={!!nameRefused}
            aria-describedby={nameRefused ? `${nameProblemId} ${nameHintId}` : nameHintId}
            onChange={(event) => setName(event.target.value)}
            className={field}
          />
          {/* A known name (a popular bot's, Discord's or camel's own), right under the field. */}
          {nameRefused ? (
            <p id={nameProblemId} role="alert" className="text-sm text-dc-red-text">
              {nameRefused}
            </p>
          ) : null}
          {/* What blank means: its own name (src/discord/server-profiles.ts, `nick: display_name ?? name`). */}
          <span id={nameHintId} className="text-xs text-muted-foreground">
             <T source={"Leave blank to use"} /> {bot.name}.
          </span>
        </div>
        <div className="grid gap-2">
          <label htmlFor={bioId} className={fieldLabel}>
             <T source={"About me"} /></label>
          <textarea
            id={bioId}
            rows={3}
            maxLength={BIO_MAX}
            value={bio}
            placeholder={t("What it does, in a line or two.")}
            aria-describedby={bioNotesId}
            onChange={(event) => setBio(event.target.value)}
            className={cn(field, "py-2")}
          />
          <AboutMeNotes id={bioNotesId} text={bio} app="camelApp" line={line} />
        </div>
        {problem ? (
          <p role="alert" className="text-sm text-dc-red-text">
            {problem}
          </p>
        ) : null}
      </form>
      {/* Paid credits: the line comes off only where a look shows (without one, camelBot's own About me does), so the
          switch is there once it has a look, or while its line is off (to put it back). It saves at once, so it isn't
          part of the form the bar saves. */}
      {(saved || !line) && bot.madeWith ? <MadeWithSwitch bot={bot} /> : null}
      {saved ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="grey"
            className={small}
            disabled={pending}
            onClick={() =>
              guard.leave(() =>
                // Its look in Discord only: its picture in Camel stays.
                void send(null, removed).then(() => {
                  void client.invalidateQueries({ queryKey: keys.bot(bot.id), exact: true });
                  void client.invalidateQueries({ queryKey: keys.bots, exact: true });
                }),
              )
            }
          >
             <T source={"Remove"} /> {bot.name}<T source={"'s look"} /></Button>
        </div>
      ) : null}
      {textChanged ? <UnsavedBar form={formId} saving={pending} onReset={reset} /> : null}
    </div>
  );
}

/** Names in a list, as people say them: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : translateText("{value1} and {value2}", { value1: String(names.slice(0, -1).join(", ")), value2: String(names.at(-1)) }));

/**
 * Each of its servers: whose look shows there, and for a shared server, why and who can change it. In none yet: where
 * its look will show.
 */
function ServerList({ bot, profile, servers, onSwitchApp }: { bot: Bot; profile: BotProfile | null; servers: ServerIdentity[]; onSwitchApp?: () => void }) {
  if (!servers.length)
    return (
      <div className="grid gap-1 border-t pt-5">
        <b className="text-sm font-semibold text-dc-strong"><T source={"In its servers"} /></b>
        <p className="text-sm text-muted-foreground">{bot.name}  <T source={"isn't in a server yet. Its look shows once you add it to one."} /></p>
      </div>
    );
  // One column whose rows never grow past it: a long word or a long button wraps inside a phone's screen.
  return (
    <div className="grid min-w-0 grid-cols-1 gap-2 border-t pt-5">
      <div className="grid gap-0.5">
        <b className="text-sm font-semibold text-dc-strong"><T source={"Servers"} /> {bot.name}  <T source={"is in"} /></b>
        {/* The rule, once for every row. */}
        <span className="text-sm text-muted-foreground"><T source={"All Camel bots in a server share one look in Discord: the look of the first bot added there that has one."} /></span>
      </div>
      <ul className="grid min-w-0 grid-cols-1 gap-2">
        {servers.map((server) => (
          <ServerLine key={server.guildId} bot={bot} profile={profile} server={server} onSwitchApp={onSwitchApp} />
        ))}
      </ul>
    </div>
  );
}

/**
 * One server: whose look shows there and why, in plain sentences that make sense alone. Another bot's look: what
 * caused it and who can change it (never whose bot it is), or its own Discord app instead (the Switch app picker).
 * This bot's look: which other bots show as it too. The name refused: what is updated and what's missing, with
 * Discord's page that allows it.
 */
function ServerLine({ bot, profile, server, onSwitchApp }: { bot: Bot; profile: BotProfile | null; server: ServerIdentity; onSwitchApp?: () => void }) {
  const where = server.guildName ?? "A server";
  const shown = server.identity;
  const isMe = shown?.id === bot.id;
  const others = server.others.filter((other) => other.id !== bot.id).map((other) => other.name);
  let headline: string;
  let detail: string | null = null;
  if (!shown) {
    headline = "camelBot's own look shows here. No bot here has a look yet.";
  } else if (isMe) {
    headline = server.state === "partial" ? updatedButName(profile) : translateText("{value1}'s look shows here.", { value1: String(bot.name) });
    if (others.length) detail = translateText("{value1} {value2} as {value3}.", { value1: String(listed(others)), value2: String((others.length === 1 ? translateText("is in this server too, so it also shows") : translateText("are in this server too, so they also show"))), value3: String(bot.name) });
  } else {
    headline = translateText("{value1} shows as {value2}, {value3}, because {value4} was added here first.", { value1: String(bot.name), value2: String(shown.name), value3: String((shown.mine ? translateText("your other bot") : translateText("someone else's bot"))), value4: String(shown.name) });
    // Removing one of your own bots' looks changes that bot in all its servers: said so.
    detail = shown.mine
      ? translateText("To show {value1}'s look here, remove {value2}'s look (that changes {value3} in all its servers), or remove {value4} from this server.", { value1: String(bot.name), value2: String(shown.name), value3: String(shown.name), value4: String(shown.name) })
      : translateText("To show {value1}'s look here, {value2}'s owner can remove its look, or someone who manages this server can remove {value3}.", { value1: String(bot.name), value2: String(shown.name), value3: String(shown.name) });
  }
  const ownApp = shown && !isMe;
  return (
    <li className="grid min-w-0 gap-1.5 rounded-md bg-muted px-3 py-2.5 text-sm">
      {/* On a phone, its chip goes under the heading, so the heading keeps the row's width. */}
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1">
        {/* The bot that shows: its picture (its look's, or one uploaded), else its emoji. */}
        {/* At the first line's height, however many lines the heading takes. */}
        {shown ? shown.picture ? <BotPicture picture={shown.picture} emoji={shown.emoji} className="size-5 text-[20px]" /> : <span aria-hidden className="flex h-5 w-5 items-center justify-center">{shown.emoji}</span> : <CamelAvatar className="size-5" />}
        <span className="min-w-0 flex-1 max-sm:basis-[calc(100%-1.75rem)]">
          <strong className="font-semibold text-dc-strong">{where}:</strong> {headline}
        </span>
        <span className="contents max-sm:block max-sm:pl-7">
          <StateChip server={server} />
        </span>
      </div>
      {detail ? (
        <p className="text-[13px] text-muted-foreground">
          {detail}
          {ownApp && onSwitchApp ? (
            <>
              {" "}
               <T source={"Or"} />{" "}
              {/* Words in the sentence that wrap with it (a <button> can't), so its "." never sits alone on a line. */}
              <span
                role="button"
                tabIndex={0}
                onClick={onSwitchApp}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  onSwitchApp();
                }}
                className="cursor-pointer rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
              >
                 <T source={"connect your own Discord app for"} /> {bot.name}
              </span>
              .
            </>
          ) : null}
        </p>
      ) : null}
      {server.state === "partial" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-muted-foreground">
          <p className="min-w-0 flex-1 basis-64"><T source={"Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own."} /></p>
          {server.grantUrl ? (
            <Button asChild variant="grey" className={cn(small, "h-auto max-w-full whitespace-normal text-left")}>
              <a href={server.grantUrl} target="_blank" rel="noreferrer">
                 <T source={"Let camelBot change its name"} /> <ExternalLink aria-hidden className="size-3.5" />
                <span className="sr-only">  <T source={"(opens Discord in a new tab)"} /></span>
              </a>
            </Button>
          ) : null}
        </div>
      ) : server.state === "failed" && server.error ? (
        <p className="flex items-start gap-1.5 text-[13px] text-dc-red-text">
          <AlertTriangle aria-hidden className="mt-0.5 size-3.5 shrink-0" />
          {server.error}
        </p>
      ) : server.state === "pending" && server.error ? (
        <p className="text-[13px] text-muted-foreground">{server.error}</p>
      ) : null}
    </li>
  );
}

/** Its look, applied but for the name: "picture and About me updated, name not yet." */
function updatedButName(profile: BotProfile | null): string {
  const parts = [profile?.avatarUrl && "picture", profile?.bannerUrl && "banner", profile?.bio && "About me"].filter((part): part is string => !!part);
  return parts.length ? translateText("{value1} updated, name not yet.", { value1: String(listed(parts)) }) : "name not updated yet.";
}

function StateChip({ server }: { server: ServerIdentity }) {
  const { t: translateMessage } = useMessageTranslation();
  if (server.state === "applied") return null;
  const tone = server.state === "failed" ? "bg-destructive/15 text-dc-red-text" : server.state === "partial" ? "bg-warning/15 text-warning" : "bg-secondary text-muted-foreground";
  return (
    <span className={cn("rounded-full px-2 py-px text-xs font-semibold whitespace-nowrap", tone)}>
      {server.state === "failed" ? translateMessage("Not updated") : server.state === "partial" ? translateMessage("Name not updated") : translateMessage("Updating in Discord…")}
    </span>
  );
}
