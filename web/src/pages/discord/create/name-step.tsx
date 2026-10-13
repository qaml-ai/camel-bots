import { useEffect, useId, useRef } from "react";
import type { Me } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Input } from "@/components/ui/input";
import { freePictures, PICTURE_COLORS, type KindInfo } from "@/lib/create-flow";
import { LOOK_LIMITS } from "@/lib/look";
import { slugName } from "@/lib/naming";
import { cn } from "@/lib/utils";
import type { Refusal } from "./create-flow";
import { Callout, Mark, PeekMessage, SlashRow, Tag, UserFace } from "./discord-bits";
import { LookFields } from "./look-fields";
import { PreviewProfile } from "./preview-profile";
import { FieldLabel, StepHead } from "./step-head";

/**
 * The last step on Camel's app, "Name your bot": the suggested name and picture, with live previews of where each
 * shows. The rules only show when a name breaks one, with a one-click fix. With its look in Discord on, a banner and an
 * About me can go with it (both optional).
 */
export function NameStep({ me, name, onName, emoji, onEmoji, look, onLook, banner, onBanner, about, onAbout, usedPictures, problem, refused, fix, kind, onEnter }: {
  me: Me;
  name: string;
  onName: (name: string) => void;
  emoji: string;
  onEmoji: (emoji: string) => void;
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
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  useEffect(() => field.current?.focus(), [refused?.count]);
  // In the previews, a broken name shows as its fix would be.
  const shown = problem ? fix || slugName(name) || name : name;
  return (
    <>
      <StepHead title="Name your bot">We suggested one. Change it if you like.</StepHead>
      <p aria-live="assertive" className="sr-only">
        {refused?.text}
      </p>
      <label className="grid gap-1.5">
        <FieldLabel>Name</FieldLabel>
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
          className="h-10 rounded-lg border-input bg-[#0b0b0d] px-2.5 text-base text-foreground shadow-none focus-visible:border-brand focus-visible:ring-0 md:text-base dark:bg-[#0b0b0d] aria-invalid:focus-visible:border-dc-red-text"
        />
      </label>
      {problem ? (
        <p id={problemId} className="-mt-1 mb-1 text-[13px] text-dc-red-text">
          {problem}
          {fix ? (
            <>
              {" "}
              <button type="button" onClick={() => onName(fix)} className="text-dc-link hover:underline">
                Use “{fix}”
              </button>
            </>
          ) : null}
        </p>
      ) : null}
      <div className="grid gap-1.5">
        <FieldLabel>Picture</FieldLabel>
        <PicturePicker emoji={emoji} onEmoji={onEmoji} used={usedPictures} label={`Picture for ${shown || "your bot"}`} />
      </div>
      <div className="grid rounded-lg border border-input text-sm">
        <label className="flex items-start gap-2.5 px-3 py-2.5">
          <input type="checkbox" checked={look} onChange={(event) => onLook(event.target.checked)} className="mt-0.5 size-4 accent-brand" />
          <span className="grid gap-0.5">
            <span className="font-semibold text-dc-strong">Use this name and picture in Discord</span>
            <span className="text-[13px] text-muted-foreground">
              In its servers, camel replies as {slugName(shown) || "your bot"}, with its picture. You can upload your own picture later in Settings.
            </span>
          </span>
        </label>
        {/* A banner and an About me are part of that look: without it, camel's own show. */}
        {look ? (
          <div className="grid gap-3 border-t border-input py-3 pr-3 pl-[38px]">
            <LookFields
              banner={banner ?? null}
              onBanner={(value) => onBanner(value ?? undefined)}
              about={about}
              onAbout={onAbout}
              aboutMax={LOOK_LIMITS.bio}
              later="You can change these anytime in Settings, or ask camel-builder."
              fieldClassName="bg-[#0b0b0d]"
            />
          </div>
        ) : null}
      </div>
      <NamePreviews me={me} name={shown} emoji={emoji} kind={kind} look={look} banner={banner} about={about} />
      <p className="-mt-1 mb-1 text-[13px] text-muted-foreground">
        {look
          ? "In a server with other camel bots, they share one look: the first one added there with a look."
          : `Your picture shows in Camel. In Discord, ${slugName(shown) || "your bot"}'s replies come from camel.`}
      </p>
    </>
  );
}

/** The emoji to pick from, without the ones your other bots use (the one picked now always shows). */
function PicturePicker({ emoji, onEmoji, used, label }: { emoji: string; onEmoji: (emoji: string) => void; used: readonly string[]; label: string }) {
  const free = freePictures(used);
  const choices = free.includes(emoji) ? free : [emoji, ...free];
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-2">
      {choices.map((choice) => (
        <label key={choice} className="relative">
          <input type="radio" name="picture" className="peer sr-only" aria-label={`Picture ${choice}`} checked={choice === emoji} onChange={() => onEmoji(choice)} />
          <span
            aria-hidden
            className="grid size-10 cursor-pointer place-items-center rounded-full bg-muted text-xl leading-none outline-2 outline-offset-2 outline-transparent transition-transform select-none peer-checked:outline-white peer-focus-visible:outline-ring hover:-translate-y-px"
          >
            {choice}
          </span>
        </label>
      ))}
    </div>
  );
}

/**
 * Where the name and picture show, as you type: Discord (the command, how people address it, who replies, and with a
 * banner or an About me, its profile) and Camel.
 */
function NamePreviews({ me, name, emoji, kind, look, banner, about }: { me: Me; name: string; emoji: string; kind: KindInfo; look: boolean; banner: string | undefined; about: string }) {
  const slug = slugName(name) || "…";
  const command = kind.command.name;
  const color = PICTURE_COLORS[emoji] ?? "#5865f2";
  return (
    <div className="mt-1.5 grid grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)] gap-4 max-md:grid-cols-1">
      <section aria-label="In Discord" className="grid content-start gap-2">
        <FieldLabel>In Discord</FieldLabel>
        <div className="grid grid-cols-1 gap-1 rounded-xl border border-dc-window-border bg-dc-window px-3.5 pt-3 pb-3.5 text-[13.5px] select-none">
          <div className="mb-1.5 rounded-lg border border-[#2f3036] bg-[#222327] p-1.5">
            <SlashRow
              command={
                <>
                  /<Mark>{slug}</Mark> {command}
                </>
              }
              description={kind.command.description}
              app={
                <>
                  <CamelAvatar className="size-4" />
                  camel
                </>
              }
            />
          </div>
          <PeekMessage face={<UserFace me={me} className="size-8 text-[32px]" />} name={me.name}>
            <>
              <Mark>{slug},</Mark> {command}
            </>
          </PeekMessage>
          <PeekMessage
            face={
              look ? (
                <span aria-hidden className="grid size-8 flex-none place-items-center rounded-full text-lg leading-none" style={{ background: color }}>
                  {emoji}
                </span>
              ) : (
                <CamelAvatar className="size-8" />
              )
            }
            name={
              <Callout on>
                <span>{look ? slug : "camel"}</span>
              </Callout>
            }
            app
            tag={<Tag>{look ? "camel takes on its name and picture" : "replies come from camel"}</Tag>}
          >
            {kind.reply}
          </PeekMessage>
          {look && (banner || about.trim()) ? (
            <PreviewProfile
              face={
                <span aria-hidden className="grid size-14 flex-none place-items-center rounded-full border-4 border-[#111214] text-[26px] leading-none" style={{ background: color }}>
                  {emoji}
                </span>
              }
              name={slug}
              banner={banner}
              color={color}
              about={about}
            />
          ) : null}
        </div>
      </section>
      <section aria-label="In Camel" className="grid content-start gap-2">
        <FieldLabel>In Camel</FieldLabel>
        <div className="flex items-center gap-3 rounded-xl border border-border bg-background p-3.5">
          <span aria-hidden className={cn("grid size-12 flex-none place-items-center rounded-2xl bg-muted text-2xl leading-none")}>
            {emoji}
          </span>
          <span className="grid min-w-0 gap-0.5">
            <strong className="truncate font-semibold text-dc-strong">{name || "…"}</strong>
            <span className="text-[13px] text-muted-foreground">Your picture</span>
          </span>
        </div>
      </section>
    </div>
  );
}
