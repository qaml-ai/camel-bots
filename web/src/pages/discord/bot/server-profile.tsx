import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ExternalLink, ImagePlus, Loader2, Smile } from "lucide-react";
import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { newNameRefusal } from "@known-names";
import { api, type Bot, type BotProfile, type ProfilePatch, type ServerIdentity, type ServerProfile } from "@/api";
import { errorText, keys, useServerProfile } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import { PICTURE_COLORS } from "@/lib/create-flow";
import { emojiPicture, imageDataUri } from "@/lib/image";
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
 * camel takes on in its servers, and per server whose look shows there and why: every camel bot in a server is one
 * Discord member, so a server shows the first bot added there with a look.
 */
export function ServerProfileRow({ bot, onSwitchApp }: { bot: Bot; onSwitchApp?: () => void }) {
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
          {profile.data.servers.length ? <ServerList bot={bot} profile={profile.data.profile} servers={profile.data.servers} onSwitchApp={onSwitchApp} /> : null}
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
  const nameProblemId = useId();
  const bioId = useId();
  const textChanged = name.trim() !== (saved?.displayName ?? "") || bio.trim() !== (saved?.bio ?? "");
  // A new display name that's a known one (a popular bot's, Discord's or camel's own): said under it, with Save off.
  const nameRefused = newNameRefusal(name.trim(), saved?.displayName)?.text ?? null;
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
  // The preview never shows a refused name: it keeps the one saved.
  const shownName = (nameRefused ? saved?.displayName : name.trim()) || bot.name;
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
          if (textChanged && !nameRefused) send({ displayName: name.trim() || null, bio: bio.trim() || null }, `${bot.name}'s look is saved`);
        }}
      >
        <label htmlFor={nameId} className="grid gap-1 text-[13px] text-muted-foreground">
          Display name
          <input
            id={nameId}
            value={name}
            maxLength={NAME_MAX}
            placeholder={bot.name}
            autoComplete="off"
            aria-invalid={!!nameRefused}
            aria-describedby={nameRefused ? nameProblemId : undefined}
            onChange={(event) => setName(event.target.value)}
            className={cn(field, "h-8", nameRefused && "border-dc-red-text focus:border-dc-red-text")}
          />
        </label>
        {nameRefused ? (
          <p id={nameProblemId} role="alert" className="-mt-2 text-[13px] text-dc-red-text">
            {nameRefused}
          </p>
        ) : null}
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
            <Button type="submit" variant="blurple" className={small} disabled={save.isPending || !!nameRefused}>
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

/** Each of its servers: whose look shows there, and for a shared server, why and who can change it. */
function ServerList({ bot, profile, servers, onSwitchApp }: { bot: Bot; profile: BotProfile | null; servers: ServerIdentity[]; onSwitchApp?: () => void }) {
  return (
    <div className="grid gap-2">
      <div className="grid gap-0.5">
        <b className="text-[13px] font-semibold text-dc-strong">Servers {bot.name} is in</b>
        {/* The rule, once for every row. */}
        <span className="text-[13px] text-muted-foreground">All Camel bots in a server share one look in Discord: the look of the first bot added there that has one.</span>
      </div>
      <ul className="grid gap-2">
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
    headline = server.state === "partial" ? updatedButName(profile) : `${bot.name}'s look shows here.`;
    if (others.length) detail = `${listed(others)} ${others.length === 1 ? "is in this server too, so it also shows" : "are in this server too, so they also show"} as ${bot.name}.`;
  } else {
    headline = `${bot.name} shows as ${shown.name}, ${shown.mine ? "your other bot" : "someone else's bot"}, because ${shown.name} was added here first.`;
    // Removing one of your own bots' looks changes that bot in all its servers: said so.
    detail = shown.mine
      ? `To show ${bot.name}'s look here, remove ${shown.name}'s look (that changes ${shown.name} in all its servers), or remove ${shown.name} from this server.`
      : `To show ${bot.name}'s look here, ${shown.name}'s owner can remove its look, or someone who manages this server can remove ${shown.name}.`;
  }
  const ownApp = shown && !isMe;
  return (
    <li className="grid gap-1.5 rounded-md bg-muted px-3 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {shown ? <span aria-hidden>{shown.emoji}</span> : <CamelAvatar className="size-5" />}
        <span className="min-w-0 flex-1">
          <strong className="font-semibold text-dc-strong">{where}:</strong> {headline}
        </span>
        <StateChip server={server} />
      </div>
      {detail ? (
        <p className="text-[13px] text-muted-foreground">
          {detail}
          {ownApp && onSwitchApp ? (
            <>
              {" "}
              Or{" "}
              <button type="button" onClick={onSwitchApp} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                connect your own Discord app for {bot.name}
              </button>
              .
            </>
          ) : null}
        </p>
      ) : null}
      {server.state === "partial" ? (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px] text-muted-foreground">
          <p className="min-w-0 flex-1 basis-64">Someone who manages this server needs to let camelBot change its nickname. Then the name updates on its own.</p>
          {server.grantUrl ? (
            <Button asChild variant="grey" className={small}>
              <a href={server.grantUrl} target="_blank" rel="noreferrer">
                Let camelBot change its name
                <ExternalLink aria-hidden className="size-3.5" />
                <span className="sr-only"> (opens Discord in a new tab)</span>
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
  return parts.length ? `${listed(parts)} updated, name not yet.` : "name not updated yet.";
}

function StateChip({ server }: { server: ServerIdentity }) {
  if (server.state === "applied") return null;
  const tone = server.state === "failed" ? "bg-destructive/15 text-dc-red-text" : server.state === "partial" ? "bg-warning/15 text-warning" : "bg-secondary text-muted-foreground";
  return (
    <span className={cn("rounded-full px-2 py-px text-xs font-semibold whitespace-nowrap", tone)}>
      {server.state === "failed" ? "Not updated" : server.state === "partial" ? "Name not updated" : "Updating in Discord…"}
    </span>
  );
}
