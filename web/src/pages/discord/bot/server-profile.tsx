import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ImagePlus, Loader2, Smile } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type Bot, type ProfilePatch, type ServerIdentity, type ServerProfile } from "@/api";
import { errorText, keys, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { AboutMeNotes, AboutMeText, aboutMeTooLongHere } from "@/components/discord/made-with";
import { Button } from "@/components/ui/button";
import { PICTURE_COLORS } from "@/lib/create-flow";
import { emojiPicture, imageDataUri } from "@/lib/image";
import { cn } from "@/lib/utils";
import { ABOUT_ME_MAX } from "@made-with";
import { small } from "./problems";
import { AppTag } from "./settings";

/** Discord's limit for a member's nick; a bio's is Discord's less the made-with line Camel adds at its end (@made-with). */
const NAME_MAX = 32;
const BIO_MAX = ABOUT_ME_MAX.camelApp;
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
 * camel takes on in its servers, and per server whose look shows there and why: every camel bot in a server is one
 * Discord member, so a server shows the first bot added there with a look.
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
        <span className="text-[13px] text-muted-foreground">
          In its servers, camel takes on this name and picture, so people see {bot.name}, not camel. The command stays{" "}
          <code className="font-mono text-foreground">/{bot.name}</code> and Discord keeps the APP tag.
        </span>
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
          {profile.data.servers.length ? <ServerList bot={bot} servers={profile.data.servers} /> : null}
        </>
      )}
    </section>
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
  const bioId = useId();
  const bioNotesId = useId();
  const nameChanged = name.trim() !== (saved?.displayName ?? "");
  const bioChanged = bio.trim() !== (saved?.bio ?? "");
  const textChanged = nameChanged || bioChanged;
  // One that loaded longer than it takes (saved before the line, until a node start cuts it): Save shows, off.
  const bioTooLong = aboutMeTooLongHere(bio, "camelApp");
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
          {saved ? <AboutMeText text={bio} app="camelApp" className="text-[13px] text-muted-foreground" /> : null}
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
          onClick={() => send({ avatar: emojiPicture(bot.avatarEmoji, PICTURE_COLORS[bot.avatarEmoji] ?? "#5865f2") }, `${bot.name}'s picture is its ${bot.avatarEmoji}`)}
        >
          <Smile aria-hidden />
          Use its {bot.avatarEmoji}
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
          // Only what changed: a new name alone never fails on the About me it has.
          if (textChanged && !bioTooLong) {
            send({ ...(nameChanged ? { displayName: name.trim() || null } : {}), ...(bioChanged ? { bio: bio.trim() || null } : {}) }, `${bot.name}'s look is saved`);
          }
        }}
      >
        <label htmlFor={nameId} className="grid gap-1 text-[13px] text-muted-foreground">
          Display name
          <input id={nameId} value={name} maxLength={NAME_MAX} placeholder={bot.name} autoComplete="off" onChange={(event) => setName(event.target.value)} className={cn(field, "h-8")} />
        </label>
        <div className="grid gap-1">
          <label htmlFor={bioId} className="grid gap-1 text-[13px] text-muted-foreground">
            About me
            <textarea
              id={bioId}
              rows={3}
              maxLength={BIO_MAX}
              value={bio}
              placeholder="What it does, in a line or two."
              aria-describedby={bioNotesId}
              onChange={(event) => setBio(event.target.value)}
              className={cn(field, "resize-none py-2")}
            />
          </label>
          <AboutMeNotes id={bioNotesId} text={bio} app="camelApp" />
        </div>
        {problem ? (
          <p role="alert" className="text-[13px] text-dc-red-text">
            {problem}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          {textChanged || bioTooLong ? (
            <Button type="submit" variant="blurple" className={small} disabled={save.isPending || bioTooLong}>
              Save
            </Button>
          ) : null}
          {saved ? (
            <Button type="button" variant="text-link" className={small} disabled={save.isPending} onClick={() => send(null, `${bot.name} looks like camel again`)}>
              Use camel's look
            </Button>
          ) : null}
        </div>
      </form>
    </div>
  );
}

/** Names in a list, as people say them: "a", "a and b", "a, b and c". */
const listed = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** Each of its servers: whose look shows there, and for a shared server, who shares it and how to change it. */
function ServerList({ bot, servers }: { bot: Bot; servers: ServerIdentity[] }) {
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
