import { ImagePlus, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { DiscordApp } from "@/api";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { appNameProblem, freePictures, PICTURE_COLORS, type AppPicture, type KindInfo } from "@/lib/create-flow";
import { emojiPicture, imageDataUri } from "@/lib/image";
import { LOOK_LIMITS } from "@/lib/look";
import { cn } from "@/lib/utils";
import { Callout, PeekMessage, SlashRow, Tag } from "./discord-bits";
import { LookFields } from "./look-fields";
import { PreviewProfile } from "./preview-profile";
import { BotFace } from "./scenes";
import { FieldLabel, StepHead } from "./step-head";

/** Discord's answer when a change to the app's profile comes too soon (429), and what it was about. */
export interface TooSoon {
  text: string;
  name: boolean;
  picture: boolean;
  banner: boolean;
}

/**
 * The last step on your own app, "Name your bot": its name and picture as Discord has them, and changes to them, which
 * go to Discord too (`PATCH /api/apps/{id}`, at Create), then its banner and About me (both optional). One preview: how
 * it shows in Discord, with its profile once it has a banner or an About me.
 */
export function OwnNameStep({ app, name, onName, picture, onPicture, banner, onBanner, about, onAbout, usedPictures, tooSoon, kind, onEnter }: {
  app: DiscordApp;
  name: string;
  onName: (name: string | undefined) => void;
  /** A new picture; unset, Discord's. */
  picture: AppPicture | undefined;
  /** null: keep the picture Discord has (its default, for an app with none). */
  onPicture: (picture: AppPicture | null | undefined) => void;
  /** A new banner, or null for none; unset, Discord's. */
  banner: string | null | undefined;
  onBanner: (banner: string | null | undefined) => void;
  /** Its About me; unset, Discord's. */
  about: string | undefined;
  onAbout: (about: string) => void;
  usedPictures: readonly string[];
  tooSoon: TooSoon | null;
  kind: KindInfo;
  onEnter: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  useEffect(() => field.current?.focus(), []);
  const problem = appNameProblem(name);
  const shown = name.trim() || app.name;
  const look = { emoji: kind.emoji, avatarUrl: picture?.uri ?? app.avatarUrl };
  const shownBanner = banner === undefined ? app.bannerUrl : banner;
  const shownAbout = about ?? app.description;
  return (
    <>
      <StepHead title="Name your bot">This is {app.name} in Discord. Changes here update it there too.</StepHead>
      <label className="grid gap-1.5">
        <FieldLabel>Name</FieldLabel>
        <Input
          ref={field}
          value={name}
          maxLength={40}
          autoComplete="off"
          aria-invalid={!!problem}
          aria-describedby={problem ? problemId : undefined}
          onChange={(event) => onName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onEnter();
          }}
          className="h-10 rounded-lg border-input bg-dc-field px-2.5 text-base text-foreground shadow-none focus-visible:border-brand focus-visible:ring-0 md:text-base dark:bg-dc-field aria-invalid:focus-visible:border-dc-red-text"
        />
      </label>
      {problem ? (
        <p id={problemId} className="-mt-1 mb-1 text-[13px] text-dc-red-text">
          {problem}
        </p>
      ) : null}
      <div className="grid gap-1.5">
        <FieldLabel>Picture</FieldLabel>
        <AppPicturePicker app={app} picture={picture} onPicture={onPicture} used={usedPictures} label={`Picture for ${shown}`} />
      </div>
      <LookFields
        banner={shownBanner}
        onBanner={onBanner}
        about={shownAbout}
        onAbout={onAbout}
        aboutMax={LOOK_LIMITS.appAbout}
        // camel-builder changes its name (update_bot) and About me (update_app_profile), not its picture or banner.
        later="You can change these anytime in Settings, or ask camel-builder to change the name or About me."
      />
      {tooSoon ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/35 bg-warning/10 px-4 py-3 text-sm text-foreground">
          <TriangleAlert aria-hidden className="size-[18px] shrink-0 text-warning" />
          <span className="min-w-[200px] flex-1">{tooSoon.text}</span>
          {tooSoon.name && name !== app.name ? (
            <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => onName(undefined)}>
              Keep {app.name}
            </Button>
          ) : null}
          {tooSoon.picture && picture ? (
            <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => onPicture(null)}>
              Keep the current picture
            </Button>
          ) : null}
          {tooSoon.banner && banner !== undefined ? (
            <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => onBanner(undefined)}>
              Keep the current banner
            </Button>
          ) : null}
        </div>
      ) : null}
      <section aria-label="In Discord" className="mt-1.5 grid content-start gap-2">
        <FieldLabel>In Discord</FieldLabel>
        <div className="grid grid-cols-1 gap-1 rounded-xl border border-dc-window-border bg-dc-window px-3.5 pt-3 pb-3.5 text-[13.5px] select-none">
          <div className="mb-1.5 rounded-lg border border-[#2f3036] bg-[#222327] p-1.5">
            <SlashRow
              command={`/${kind.command.name}`}
              description={kind.command.description}
              app={
                <>
                  <BotFace look={look} size={16} />
                  <span className="max-w-[12ch] truncate">{shown}</span>
                </>
              }
            />
          </div>
          <PeekMessage
            face={<BotFace look={look} size={32} />}
            name={
              <Callout on>
                <span className="max-w-[20ch] truncate">{shown}</span>
              </Callout>
            }
            app
            tag={<Tag>your bot's own name and picture</Tag>}
          >
            {kind.reply}
          </PeekMessage>
          {shownBanner || shownAbout.trim() ? (
            <PreviewProfile
              face={
                <span className="flex-none rounded-full border-4 border-[#111214]">
                  <BotFace look={look} size={48} />
                </span>
              }
              name={<span className="max-w-[20ch] truncate">{shown}</span>}
              banner={shownBanner}
              color={picture?.emoji ? (PICTURE_COLORS[picture.emoji] ?? "#4e5058") : "#4e5058"}
              about={shownAbout}
            />
          ) : null}
        </div>
      </section>
    </>
  );
}

/**
 * Your own app's picture: the one Discord has now, a preset (an emoji on a colour, made into an image Discord takes),
 * or one you upload. Presets your other bots show are left out, so two bots never look the same in the rail.
 */
function AppPicturePicker({ app, picture, onPicture, used, label }: { app: DiscordApp; picture: AppPicture | undefined; onPicture: (picture: AppPicture | undefined) => void; used: readonly string[]; label: string }) {
  const [problem, setProblem] = useState<string | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const presets = picture?.emoji && !freePictures(used).includes(picture.emoji) ? [picture.emoji, ...freePictures(used)] : freePictures(used);
  const option = "grid size-10 cursor-pointer place-items-center overflow-hidden rounded-full text-xl leading-none outline-2 outline-offset-2 outline-transparent transition-transform select-none peer-checked:outline-white peer-focus-visible:outline-ring hover:-translate-y-px";
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-2">
          {app.avatarUrl ? (
            <label className="relative">
              <input type="radio" name="app-picture" className="peer sr-only" aria-label="Its picture in Discord now" checked={!picture} onChange={() => onPicture(undefined)} />
              <span aria-hidden className={option}>
                <img src={app.avatarUrl} alt="" className="size-full object-cover" />
              </span>
            </label>
          ) : null}
          {picture && !picture.emoji ? (
            <label className="relative">
              <input type="radio" name="app-picture" className="peer sr-only" aria-label="The picture you uploaded" checked readOnly />
              <span aria-hidden className={option}>
                <img src={picture.uri} alt="" className="size-full object-cover" />
              </span>
            </label>
          ) : null}
          {presets.map((emoji) => (
            <label key={emoji} className="relative">
              <input
                type="radio"
                name="app-picture"
                className="peer sr-only"
                aria-label={`Picture ${emoji}`}
                checked={picture?.emoji === emoji}
                onChange={() => onPicture({ emoji, uri: emojiPicture(emoji, PICTURE_COLORS[emoji] ?? "#4f545c") })}
              />
              <span aria-hidden className={option} style={{ background: PICTURE_COLORS[emoji] }}>
                {emoji}
              </span>
            </label>
          ))}
        </div>
        {/* Outside the choices: it opens a file picker, it isn't one of them. */}
        <Button variant="ghost" className="h-10 gap-1.5 rounded-full border border-dashed border-[#4e5058] px-3.5 text-[13px] text-foreground hover:border-foreground hover:text-dc-strong" onClick={() => upload.current?.click()}>
          <ImagePlus className="size-4" />
          Upload a picture
        </Button>
        <input
          ref={upload}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp"
          className="hidden"
          aria-label="Upload a picture"
          onChange={async (event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (!file) return;
            try {
              setProblem(null);
              onPicture({ uri: await imageDataUri(file, 512, 512) });
            } catch (error) {
              setProblem(error instanceof Error ? error.message : "That picture didn't work. Try another.");
            }
          }}
        />
      </div>
      <p role="alert" className={cn("text-[13px] text-dc-red-text empty:hidden")}>
        {problem}
      </p>
    </div>
  );
}
