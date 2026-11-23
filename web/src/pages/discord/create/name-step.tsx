import { useI18n as useMessageTranslation } from "@/i18n";
import { useEffect, useId, useRef } from "react";
import type { Me } from "@/api";
import { useCamelBot } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { AboutMeLines } from "@/components/discord/made-with";
import { CamelBotFace } from "@/components/discord/camel-bot-face";
import { Checkbox } from "@/components/discord/controls";
import { PicturePicker } from "@/components/discord/picture-picker";
import { Input } from "@/components/ui/input";
import { isKnownName, type EmojiPicture, type KindInfo } from "@/lib/create-flow";
import { slugName } from "@/lib/naming";
import type { Refusal } from "./create-flow";
import { Callout, Mark, PeekMessage, SlashRow, Tag, UserFace } from "./discord-bits";
import { LookFields } from "./look-fields";
import { PreviewProfile } from "./preview-profile";
import { FieldLabel, StepHead } from "./step-head";

import {T, useI18n} from "@/i18n";

/**
 * The last step on Camel's app, "Name your bot": the suggested name and picture, with live previews of where each
 * shows. The rules only show when a name breaks one, with a one-click fix. With its look in Discord on, a banner and an
 * About me can go with it (both optional).
 */
export function NameStep({ me, name, onName, emoji, color, onEmoji, picture, onPicture, look, onLook, banner, onBanner, about, onAbout, usedPictures, problem, refused, fix, kind, onEnter }: {
  me: Me;
  name: string;
  onName: (name: string) => void;
  /** Its picture: its emoji on its colour, or the picture uploaded (shown in Camel, and in Discord with its look). */
  emoji: string;
  color: string;
  onEmoji: (picture: EmojiPicture) => void;
  picture: string | undefined;
  onPicture: (picture: string) => void;
  /** Its look in Discord: camel takes on its name and picture in its servers (made at Create). */
  look: boolean;
  onLook: (look: boolean) => void;
  /** Its look's banner and About me, made with it at Create (only with `look`). */
  banner: string | undefined;
  onBanner: (banner: string | undefined) => void;
  about: string;
  onAbout: (about: string) => void;
  /** The pictures your other bots use: left out, so two bots never look the same in the rail. */
  usedPictures: readonly string[];
  problem: string | null;
  /** The server turned this name down (409): focus goes back to it, and it's announced. */
  refused: Refusal | null;
  fix: string | null;
  kind: KindInfo;
  onEnter: () => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  useEffect(() => field.current?.focus(), [refused?.count]);
  // In the previews, a broken name shows as its fix would be; a known one (a popular bot's) as "your bot", not even its fix.
  const shown = problem ? (isKnownName(name) ? "" : fix || slugName(name) || name) : name;
  return (
    <>
      <StepHead title={t("Name your bot")}><T source={"We suggested one. Change it if you like."} /></StepHead>
      <p aria-live="assertive" className="sr-only">
        {refused?.text}
      </p>
      <label className="grid gap-1.5">
        <FieldLabel><T source={"Name"} /></FieldLabel>
        <Input
          ref={field}
          value={name}
          maxLength={40}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="none"
          aria-invalid={!!problem}
          aria-describedby={problem ? problemId : undefined}
          onChange={(event) => {
            // As they're typed, capitals become lowercase (a phone may capitalize the first letter) and spaces dashes,
            // as the server makes them. One for one, so the caret stays where it was.
            const input = event.target;
            const typed = input.value.toLowerCase().replace(/\s/g, "-");
            if (typed !== input.value) {
              const { selectionStart, selectionEnd } = input;
              input.value = typed;
              input.setSelectionRange(selectionStart, selectionEnd);
            }
            onName(typed);
          }}
          onKeyDown={(event) => {
            // Held down, Enter repeats: only its first press counts.
            if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
            event.preventDefault();
            onEnter();
          }}
          className="h-10 rounded-lg border-input bg-[#0b0b0d] px-2.5 text-base text-foreground shadow-none focus-visible:border-brand md:text-base dark:bg-[#0b0b0d] aria-invalid:focus-visible:border-dc-red-text"
        />
      </label>
      {problem ? (
        <p id={problemId} className="-mt-1 mb-1 text-[13px] text-dc-red-text">
          {problem}
          {fix ? (
            <>
              {" "}
              <button type="button" onClick={() => onName(fix)} className="text-dc-link hover:underline">
                 <T source={"Use “"} />{fix}”
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <div className="grid gap-1.5">
        <FieldLabel><T source={"Picture"} /></FieldLabel>
        <PicturePicker
          label={translateMessage("Picture for {value1}", { value1: shown || "your bot" })}
          value={picture ? null : { emoji, color }}
          onEmoji={onEmoji}
          upload={picture}
          onUpload={onPicture}
          used={usedPictures}
        />
      </div>
      <div className="grid rounded-lg border border-input text-sm">
        {/* Both lines are its words, so both name it, as they always have. */}
        <Checkbox
          className="px-3 py-2.5"
          checked={look}
          onCheckedChange={(checked) => onLook(checked)}
          label={
            <span className="grid gap-0.5">
              <span className="font-semibold text-dc-strong"><T source={"Use this name and picture in Discord"} /></span>
              <span className="text-[13px] text-muted-foreground">
                 <T source={"In its servers, camelBot replies as"} /> {slugName(shown) || translateMessage("your bot")}<T source={", with its picture."} /></span>
            </span>
          }
        />
        {/* A banner and an About me are part of that look: without it, camelBot's own show. Lined up with the words
            above: the row's 12px, the box (--dc-box: 24px on a touch screen) and its 8px. */}
        {look ? (
          <div className="grid gap-3 border-t border-input py-3 pr-3 pl-[calc(12px+var(--dc-box)+8px)]">
            <LookFields
              banner={banner ?? null}
              onBanner={(value) => onBanner(value ?? undefined)}
              about={about}
              onAbout={onAbout}
              app="camelApp"
              // camel-builder changes all of it (set_bot_profile), and draws a picture or banner (draw_picture).
              later="You can change these anytime in Settings, or ask camel-builder: it can draw a picture or banner too."
              fieldClassName="bg-[#0b0b0d]"
            />
          </div>
        ) : null}
      </div>
      <NamePreviews me={me} name={shown} emoji={emoji} color={color} picture={picture} kind={kind} look={look} banner={banner} about={about} />
      {/* A new bot is in no server yet: how servers share a look is explained where it applies (the comparison, Settings). */}
      {look ? null : (
        <p className="-mt-1 mb-1 text-[13px] text-muted-foreground"><T source={"Your picture shows in Camel. In Discord,"} /> {slugName(shown) || translateMessage("your bot")}<T source={"'s replies come from camelBot."} /></p>
      )}
    </>
  );
}

/** BotPicture's sizes in the previews, font size included. */
const SIZED: Record<number, string> = { 16: "size-4 text-[16px]", 24: "size-6 text-[24px]", 32: "size-8 text-[32px]", 48: "size-12 text-[48px]" };

/**
 * Where the name and picture show, as you type: Discord (the "/" picker, how people address it, who replies, and its
 * profile when someone clicks its name) and Camel. In Discord, its look is camelBot's member there (camelBot keeps its
 * name in the picker's header): with the look, its name and picture, and camelBot's own banner and About me wherever
 * the look has none; without, camelBot as it is.
 */
function NamePreviews({ me, name, emoji, color, picture, kind, look, banner, about }: {
  me: Me;
  name: string;
  emoji: string;
  color: string;
  picture: string | undefined;
  kind: KindInfo;
  look: boolean;
  banner: string | undefined;
  about: string;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const camel = useCamelBot();
  const slug = slugName(name) || "…";
  const command = kind.command.name;
  const itsFace = (px: number) => <BotPicture picture={picture} emoji={emoji} color={color} className={SIZED[px]} />;
  const camelFace = (px: number) => <CamelBotFace camel={camel} size={px} />;
  const face = look ? itsFace : camelFace;
  // A refused name (shown as "") reads "your bot", never the name or its fix.
  const shownAs = look ? slugName(name) || "your bot" : camel.name;
  return (
    <div className="mt-1.5 grid grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] gap-4 max-md:grid-cols-1">
      <section aria-label={t("In Discord")} className="grid content-start gap-2">
        <FieldLabel><T source={"In Discord"} /></FieldLabel>
        <div className="grid grid-cols-1 gap-1 rounded-xl border border-dc-window-border bg-dc-window px-3.5 pt-3 pb-3.5 text-[13.5px] select-none">
          <div className="mb-1.5 rounded-lg border border-[#2f3036] bg-[#222327] p-1.5">
            <SlashRow
              picture={face}
              header={camel.name}
              command={
                <>
                  /<Mark>{slug}</Mark> {command}
                </>
              }
              description={kind.command.description}
              app={shownAs}
            />
          </div>
          <PeekMessage face={<UserFace me={me} className="size-8 text-[32px]" />} name={me.name}>
            <>
              <Mark>{slug},</Mark> {command}
            </>
          </PeekMessage>
          <PeekMessage
            face={face(32)}
            name={
              <Callout on>
                <span>{shownAs}</span>
              </Callout>
            }
            app
            tag={<Tag>{look ? `${camel.name} takes on its name and picture` : `replies come from ${camel.name}`}</Tag>}
          >
            {kind.reply}
          </PeekMessage>
          <PreviewProfile
            label={look ? translateMessage("its profile") : translateMessage("{value1}'s profile", { value1: camel.name })}
            face={face(48)}
            name={shownAs}
            username={camel.tag}
            banner={(look && banner) || camel.bannerUrl}
            // Without a banner of its own or camelBot's: Camel's blue.
            bannerColor="#5865f2"
            // With the look, its About me ends with the made-with line (the line alone without one); without, camelBot's.
            about={look ? <AboutMeLines text={about} app="camelApp" /> : camel.bio}
          />
        </div>
      </section>
      <section aria-label={t("In Camel")} className="grid content-start gap-2">
        <FieldLabel><T source={"In Camel"} /></FieldLabel>
        <div className="flex items-center gap-3 rounded-xl border border-border bg-background p-3.5">
          <BotPicture picture={picture} emoji={emoji} color={color} className="size-12 rounded-2xl text-[48px]" />
          <span className="grid min-w-0 gap-0.5">
            <strong className="truncate font-semibold text-dc-strong">{name || translateMessage("your bot")}</strong>
            <span className="text-[13px] text-muted-foreground"><T source={"Your picture"} /></span>
          </span>
        </div>
      </section>
    </div>
  );
}
