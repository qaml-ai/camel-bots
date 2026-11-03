import { useI18n as useMessageTranslation } from "@/i18n";
import { TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef } from "react";
import type { DiscordApp } from "@/api";
import { AboutMeLines } from "@/components/discord/made-with";
import { PicturePicker } from "@/components/discord/picture-picker";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { newNameRefusal } from "@shared/known-names";
import { appNameProblem, pictureColor, type AppPicture, type KindInfo } from "@/lib/create-flow";
import { emojiPicture } from "@/lib/image";
import { Callout, PeekMessage, SlashRow, Tag } from "./discord-bits";
import { LookFields } from "./look-fields";
import { PreviewProfile } from "./preview-profile";
import { BotFace } from "./scenes";
import { FieldLabel, StepHead } from "./step-head";

import {T, useI18n} from "@/i18n";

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
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  useEffect(() => field.current?.focus(), []);
  const problem = appNameProblem(name, app.name);
  // A new name that's a known one never shows as the bot's: the previews say "your bot" instead.
  const shown = newNameRefusal(name, app.name) ? "your bot" : name.trim() || app.name;
  const look = { emoji: kind.emoji, avatarUrl: picture?.uri ?? app.avatarUrl };
  const shownBanner = banner === undefined ? app.bannerUrl : banner;
  const shownAbout = about ?? app.description;
  return (
    <>
      <StepHead title={t("Name your bot")}><T source={"This is"} /> {app.name}  <T source={"in Discord. Changes here update it there too."} /></StepHead>
      <label className="grid gap-1.5">
        <FieldLabel><T source={"Name"} /></FieldLabel>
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
          className="h-10 rounded-lg border-input bg-dc-field px-2.5 text-base text-foreground shadow-none focus-visible:border-brand md:text-base dark:bg-dc-field aria-invalid:focus-visible:border-dc-red-text"
        />
      </label>
      {problem ? (
        <p id={problemId} className="-mt-1 mb-1 text-[13px] text-dc-red-text">
          {problem}
        </p>
      ) : null}
      <div className="grid gap-1.5">
        <FieldLabel><T source={"Picture"} /></FieldLabel>
        <PicturePicker
          label={translateMessage("Picture for {value1}", { value1: shown })}
          value={picture?.emoji ? { emoji: picture.emoji, color: picture.color ?? pictureColor(picture.emoji) ?? "#4f545c" } : null}
          onEmoji={(chosen) => onPicture({ ...chosen, uri: emojiPicture(chosen.emoji, chosen.color) })}
          upload={picture && !picture.emoji ? picture.uri : null}
          onUpload={(uri) => onPicture({ uri })}
          current={app.avatarUrl}
          onCurrent={() => onPicture(undefined)}
          used={usedPictures}
        />
      </div>
      <LookFields
        banner={shownBanner}
        onBanner={onBanner}
        about={shownAbout}
        onAbout={onAbout}
        app="ownApp"
        // camel-builder changes its name (update_bot), About me (update_app_profile), and picture and banner
        // (set_app_pictures), and draws them (draw_picture).
        later="You can change these anytime in Settings, or ask camel-builder: it can draw a picture or banner too."
      />
      {tooSoon ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-lg border border-warning/35 bg-warning/10 px-4 py-3 text-sm text-foreground">
          <TriangleAlert aria-hidden className="size-[18px] shrink-0 text-warning" />
          <span className="min-w-[200px] flex-1">{tooSoon.text}</span>
          {tooSoon.name && name !== app.name ? (
            <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => onName(undefined)}>
               <T source={"Keep"} /> {app.name}
            </Button>
          ) : null}
          {tooSoon.picture && picture ? (
            <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => onPicture(null)}>
               <T source={"Keep the current picture"} /> </Button>
          ) : null}
          {tooSoon.banner && banner !== undefined ? (
            <Button variant="grey" size="sm" className="h-7 px-2.5 text-[13px]" onClick={() => onBanner(undefined)}>
               <T source={"Keep the current banner"} /> </Button>
          ) : null}
        </div>
      ) : null}
      <section aria-label={t("In Discord")} className="mt-1.5 grid content-start gap-2">
        <FieldLabel><T source={"In Discord"} /></FieldLabel>
        <div className="grid grid-cols-1 gap-1 rounded-xl border border-dc-window-border bg-dc-window px-3.5 pt-3 pb-3.5 text-[13.5px] select-none">
          <div className="mb-1.5 rounded-lg border border-[#2f3036] bg-[#222327] p-1.5">
            <SlashRow picture={(px) => <BotFace look={look} size={px} />} header={shown} command={`/${kind.command.name}`} description={kind.command.description} app={shown} />
          </div>
          <PeekMessage
            face={<BotFace look={look} size={32} />}
            name={
              <Callout on>
                <span className="max-w-[20ch] truncate">{shown}</span>
              </Callout>
            }
            app
            tag={<Tag><T source={"your bot's own name and picture"} /></Tag>}
          >
            {kind.reply}
          </PeekMessage>
          <PreviewProfile
            label={t("its profile")}
            face={<BotFace look={look} size={48} />}
            name={shown}
            banner={shownBanner}
            bannerColor={picture?.emoji ? (picture.color ?? pictureColor(picture.emoji) ?? "#4e5058") : "#4e5058"}
            about={<AboutMeLines text={shownAbout} app="ownApp" />}
          />
        </div>
      </section>
    </>
  );
}

