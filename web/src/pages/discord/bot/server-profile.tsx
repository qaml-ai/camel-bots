import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ImagePlus, Loader2, Smile } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type Bot, type ProfilePatch, type ServerIdentity, type ServerProfile } from "@/api";
import { errorText, keys, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { PICTURE_COLORS } from "@/lib/create-flow";
import { emojiPicture, imageDataUri } from "@/lib/image";
import { lookInstead, sharesAServer } from "@/lib/look-shown";
import { cn } from "@/lib/utils";
import { small } from "./problems";
import { AppTag } from "./settings";

/** Discord's limits for a member's nick and bio. */
const NAME_MAX = 32;
const BIO_MAX = 190;
const field = "rounded-md border border-input bg-dc-field px-2.5 text-sm text-dc-strong outline-none focus:border-brand";

/** A picture file as Discord takes a member's: PNG when it fits, else JPEG (no WebP), 700 KB at most. */
const pictureOf = (file: File, width: number, height: number) => imageDataUri(file, width, height, 700 * 1024, "image/jpeg");

function useSaveProfile(botId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (patch: ProfilePatch | null) => api.saveServerProfile(botId, patch),
    onSuccess: (fresh) => client.setQueryData<ServerProfile>(keys.serverProfile(botId), fresh),
  });
}

/**
 * Its look in Discord on Camel's app (docs/discord-ui.md, "Server profile"): the name, picture, banner and About me
 * camelBot takes on in its servers, and per server whose look shows there and why: every Camel bot in a server shows
 * one look, the first bot added there with a look of its own.
 */
export function ServerProfileRow({ bot }: { bot: Bot }) {
  const profile = useServerProfile(bot.id);
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <div className="grid gap-0.5 text-sm">
        <b id={titleId} className="font-semibold text-dc-strong">
          Look in Discord
        </b>
        <LookIntro bot={bot} data={profile.data} />
        <span className="text-[13px] text-muted-foreground">Don't make it look like another bot, a person or Discord: Discord's rules don't allow it.</span>
      </div>
      {profile.isPending ? (
        <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground">
          <Loader2 aria-hidden className="size-3 animate-spin" />
          Loading…
        </span>
      ) : profile.isError ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {errorText(profile.error)}
        </p>
      ) : (
        <>
          <ProfileForm key={profile.data.profile?.updatedAt ?? "none"} bot={bot} data={profile.data} />
          <ServerList bot={bot} servers={profile.data.servers} />
        </>
      )}
    </section>
  );
}

/**
 * What its look does, as it stands: with one saved, people see it in its servers; with none, camelBot shows there.
 * A server that shows another bot's look is named only when there is one.
 */
function LookIntro({ bot, data }: { bot: Bot; data: ServerProfile | undefined }) {
  const saved = data?.profile;
  const instead = data ? lookInstead(data.servers, bot.id) : null;
  return (
    <span className="text-[13px] text-muted-foreground">
      {saved ? `In its servers, people see ${saved.displayName || bot.name} instead of camelBot.` : `Until you set a look, ${bot.name} shows as camelBot in its servers.`} DMs and
      Discord's add screen always show camelBot.
      {/* Only where another person's (or bot's) look shows: and the way out. */}
      {instead ? ` ${instead}: to always show ${bot.name}'s own look, use your own app.` : null}
    </span>
  );
}

function ProfileForm({ bot, data }: { bot: Bot; data: ServerProfile }) {
  const save = useSaveProfile(bot.id);
  const saved = data.profile;
  const [name, setName] = useState(saved?.displayName ?? "");
  const [bio, setBio] = useState(saved?.bio ?? "");
  const [problem, setProblem] = useState<string | null>(null);
  const avatarFile = useRef<HTMLInputElement>(null);
  const bannerFile = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const nameHintId = useId();
  const bioId = useId();
  const textChanged = name.trim() !== (saved?.displayName ?? "") || bio.trim() !== (saved?.bio ?? "");
  const send = (patch: ProfilePatch | null, done: string) => {
    setProblem(null);
    save.mutate(patch, { onSuccess: () => toast.success(done), onError: (error) => setProblem(errorText(error)) });
  };
  const picked = (kind: "avatar" | "banner") => async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    try {
      const uri = kind === "avatar" ? await pictureOf(file, 512, 512) : await pictureOf(file, 960, 384);
      send({ [kind]: uri }, kind === "avatar" ? `${bot.name}'s picture is saved` : `${bot.name}'s banner is saved`);
    } catch (error) {
      setProblem(errorText(error));
    }
  };
  const shownName = name.trim() || bot.name;
  // Removing it changes every server it's in: camelBot there, unless another Camel bot there has a look of its own.
  const removed = !data.servers.length
    ? `${bot.name}'s look is removed`
    : sharesAServer(data.servers)
      ? `${bot.name}'s look is removed: it shows as camelBot in its servers, unless another Camel bot there has a look`
      : `${bot.name}'s look is removed: it shows as camelBot in all its servers`;
  return (
    <div className="grid gap-3">
      {/* What people see on its profile card in a server it shows in. */}
      <div role="group" aria-label="Preview" className="overflow-hidden rounded-lg border bg-dc-field sm:max-w-sm">
        <div
          className="h-16 bg-cover bg-center"
          style={saved?.bannerUrl ? { backgroundImage: `url("${saved.bannerUrl}")` } : { background: PICTURE_COLORS[bot.avatarEmoji] ?? "var(--color-brand)" }}
        />
        <div className="-mt-7 flex items-end gap-2 px-3">
          {saved?.avatarUrl ? (
            <BotPicture picture={saved.avatarUrl} emoji={bot.avatarEmoji} className="size-14 border-4 border-dc-field text-[56px]" />
          ) : (
            <CamelAvatar className="size-14 border-4 border-dc-field" />
          )}
        </div>
        <div className="grid gap-0.5 px-3 pt-1 pb-3">
          <div className="flex items-center gap-1.5">
            <strong className="truncate font-semibold text-dc-strong">{saved ? shownName : "camel"}</strong>
            <AppTag />
          </div>
          {saved?.bio ? <p className="text-[13px] whitespace-pre-line text-muted-foreground">{saved.bio}</p> : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <input ref={avatarFile} type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="sr-only" tabIndex={-1} aria-hidden onChange={picked("avatar")} />
        <input ref={bannerFile} type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="sr-only" tabIndex={-1} aria-hidden onChange={picked("banner")} />
        <Button variant="grey" className={small} disabled={save.isPending} onClick={() => avatarFile.current?.click()}>
          <ImagePlus aria-hidden />
          Upload a picture
        </Button>
        <Button
          variant="grey"
          className={small}
          disabled={save.isPending}
          onClick={() => send({ avatar: emojiPicture(bot.avatarEmoji, PICTURE_COLORS[bot.avatarEmoji] ?? "#5865f2") }, `${bot.name}'s picture is now ${bot.avatarEmoji}`)}
        >
          <Smile aria-hidden />
          Use {bot.name}'s {bot.avatarEmoji} picture
        </Button>
        <Button variant="grey" className={small} disabled={save.isPending} onClick={() => bannerFile.current?.click()}>
          {saved?.bannerUrl ? "Change the banner" : "Add a banner"}
        </Button>
        {saved?.bannerUrl ? (
          <Button variant="text-link" className={small} disabled={save.isPending} onClick={() => send({ banner: null }, "Banner removed")}>
            Remove the banner
          </Button>
        ) : null}
      </div>
      <form
        className="grid gap-3 sm:max-w-sm"
        onSubmit={(event) => {
          event.preventDefault();
          if (textChanged) send({ displayName: name.trim() || null, bio: bio.trim() || null }, `${bot.name}'s look is saved`);
        }}
      >
        <div className="grid gap-1 text-[13px] text-muted-foreground">
          <label htmlFor={nameId}>Name people see in its servers</label>
          <input
            id={nameId}
            value={name}
            maxLength={NAME_MAX}
            placeholder={bot.name}
            autoComplete="off"
            aria-describedby={nameHintId}
            onChange={(event) => setName(event.target.value)}
            className={cn(field, "h-8")}
          />
          {/* What blank means: its own name (src/discord/server-profiles.ts, `nick: display_name ?? name`). */}
          <span id={nameHintId} className="text-xs">
            Leave blank to use {bot.name}.
          </span>
        </div>
        <label htmlFor={bioId} className="grid gap-1 text-[13px] text-muted-foreground">
          About me
          <textarea
            id={bioId}
            rows={3}
            maxLength={BIO_MAX}
            value={bio}
            placeholder="What it does, in a line or two."
            onChange={(event) => setBio(event.target.value)}
            className={cn(field, "resize-none py-2")}
          />
        </label>
        {problem ? (
          <p role="alert" className="text-[13px] text-dc-red-text">
            {problem}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {textChanged ? (
            <Button type="submit" variant="blurple" className={small} disabled={save.isPending}>
              Save
            </Button>
          ) : null}
          {saved ? (
            <Button type="button" variant="grey" className={small} disabled={save.isPending} onClick={() => send(null, removed)}>
              Remove {bot.name}'s look
            </Button>
          ) : null}
        </div>
      </form>
    </div>
  );
}

/** Names in a list, as people say them: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * Each of its servers: whose look shows there, and for a shared server, who shares it and how to change it. In none
 * yet: where its look will show.
 */
function ServerList({ bot, servers }: { bot: Bot; servers: ServerIdentity[] }) {
  if (!servers.length)
    return (
      <div className="grid gap-1">
        <b className="text-[13px] font-semibold text-dc-strong">In its servers</b>
        <p className="text-[13px] text-muted-foreground">{bot.name} isn't in a server yet. Its look shows once you add it to one.</p>
      </div>
    );
  return (
    <div className="grid gap-2">
      <b className="text-[13px] font-semibold text-dc-strong">In its servers</b>
      <ul className="grid gap-2">
        {servers.map((server) => (
          <ServerLine key={server.guildId} bot={bot} server={server} />
        ))}
      </ul>
    </div>
  );
}

function ServerLine({ bot, server }: { bot: Bot; server: ServerIdentity }) {
  const where = server.guildName ?? "A server";
  const shown = server.identity;
  const isMe = shown?.id === bot.id;
  const sharing = [...(shown ? [shown.name] : []), ...server.others.map((other) => other.name)];
  return (
    <li className="grid gap-1.5 rounded-md bg-muted px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {shown ? <span aria-hidden>{shown.emoji}</span> : <CamelAvatar className="size-5" />}
        <span className="min-w-0 flex-1">
          <strong className="font-semibold text-dc-strong">{where}</strong>{" "}
          {isMe ? `shows ${bot.name}'s look` : shown ? `shows ${shown.name}'s look${shown.mine ? "" : " (someone else's bot)"}` : "shows camel's own look"}: {whyText(server)}.
        </span>
        <StateChip server={server} />
      </div>
      {shown && !isMe ? (
        <p className="text-[13px] text-muted-foreground">
          Another bot's look is shown here: {shown.name} was added first. To show {bot.name}'s look, {shown.name}'s look has to be cleared or {shown.name} removed from
          the server.
        </p>
      ) : null}
      {sharing.length > 1 ? (
        <p className="text-[13px] text-muted-foreground">
          {listed(sharing)} share this server's camel identity: every camel bot in a server is the same Discord member, so they all reply with one name and picture.
        </p>
      ) : null}
      {server.state === "failed" && server.error ? (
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

/**
 * Why the server shows the look it shows (the first bot added there with one, else camel's), in words, with the date it
 * was added in the person's own format.
 */
function whyText(server: ServerIdentity): string {
  if (server.reason === "none") return "no bot here has one yet";
  const added = server.identityAddedAt ? new Date(server.identityAddedAt).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) : null;
  return `the first bot added here with a look${added ? ` (added ${added})` : ""}`;
}

function StateChip({ server }: { server: ServerIdentity }) {
  if (server.state === "applied") return null;
  return (
    <span className={cn("rounded-full px-2 py-px text-xs font-semibold whitespace-nowrap", server.state === "failed" ? "bg-destructive/15 text-dc-red-text" : "bg-secondary text-muted-foreground")}>
      {server.state === "failed" ? "Not updated" : "Updating in Discord…"}
    </span>
  );
}
