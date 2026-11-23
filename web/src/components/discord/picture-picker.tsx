import { useI18n as useMessageTranslation } from "@/i18n";
import { ImagePlus } from "lucide-react";
import { useId, useRef, useState } from "react";
import { errorText } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { freePictures, PICTURE_PALETTE, pictureKey, type EmojiPicture } from "@/lib/create-flow";
import { profileImage } from "@/lib/look";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

/** How many emoji show before "More emoji". */
const QUICK = 8;
const option =
  "grid size-10 cursor-pointer place-items-center overflow-hidden rounded-full text-xl leading-none outline-2 outline-offset-2 outline-transparent transition-transform select-none peer-checked:outline-white peer-focus-visible:outline-ring hover:-translate-y-px";

/**
 * A bot's picture (docs/discord-ui.md, "Name your bot"): first, a picture of your own (Upload a picture), then an
 * emoji on a colour. The emoji show each on the colour picking it gives (its own, or the first free one when another
 * of your bots has it on its own), so two of your bots never look the same: the colours another bot has with the
 * picked emoji can't be picked. Eight emoji show until "More emoji" shows them all. On its own app, the picture it
 * has in Discord now is a choice too (`current`).
 */
export function PicturePicker({ label, value, onEmoji, upload, onUpload, current, onCurrent, used }: {
  label: string;
  /** The emoji picked, on its colour; null when the picture is an upload, or the one it has. */
  value: EmojiPicture | null;
  onEmoji: (picture: EmojiPicture) => void;
  /** The uploaded picture, while it's the picture. */
  upload?: string | null;
  /** A picture uploaded (a data: URI, shrunk as both kinds of look take it); absent, there's no upload here. */
  onUpload?: (uri: string) => void;
  /** Its own app's picture in Discord now: picked when nothing else is. */
  current?: string | null;
  onCurrent?: () => void;
  /** Your other bots' pictures (`pictureKey`s). */
  used: readonly string[];
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const free = freePictures(used).map((choice) => (choice.emoji === value?.emoji ? value : choice));
  const all = value && !free.some((choice) => choice.emoji === value.emoji) ? [value, ...free] : free;
  // One emoji fewer for each picture beside them (its own app's, an upload), so the row stays one line: nothing jumps.
  const room = QUICK - (current ? 1 : 0) - (upload ? 1 : 0);
  const quick = all.slice(0, room);
  const shown = more ? all : value && !quick.includes(value) ? [value, ...quick.slice(0, room - 1)] : quick;
  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {onUpload ? (
          <>
            <Button variant="grey" className="h-10 gap-1.5 rounded-full px-4 text-[13px]" onClick={() => file.current?.click()}>
              <ImagePlus className="size-4" />
               <T source={"Upload a picture"} /></Button>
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
                  onUpload(await profileImage(picked, "avatar"));
                } catch (error) {
                  setProblem(errorText(error));
                }
              }}
            />
          </>
        ) : null}
        <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-2">
          {current ? (
            <label className="relative">
              <input type="radio" name={id} className="peer sr-only" aria-label={t("Its picture in Discord now")} checked={!value && !upload} onChange={() => onCurrent?.()} />
              <span aria-hidden className={option}>
                <img src={current} alt={t("")} className="size-full object-cover" />
              </span>
            </label>
          ) : null}
          {upload ? (
            <label className="relative">
              <input type="radio" name={id} className="peer sr-only" aria-label={t("The picture you uploaded")} checked={!value} readOnly />
              <span aria-hidden className={option}>
                <img src={upload} alt={t("")} className="size-full object-cover" />
              </span>
            </label>
          ) : null}
          {shown.map((choice) => (
            <label key={choice.emoji} className="relative">
              <input type="radio" name={id} className="peer sr-only" aria-label={translateMessage("Picture {value1}", { value1: choice.emoji })} checked={value?.emoji === choice.emoji} onChange={() => onEmoji(choice)} />
              <span aria-hidden className={option} style={{ background: choice.color }}>
                {choice.emoji}
              </span>
            </label>
          ))}
        </div>
        {all.length > room ? (
          <Button variant="ghost" aria-expanded={more} className="h-10 rounded-full px-3 text-[13px] text-muted-foreground hover:text-dc-strong" onClick={() => setMore(!more)}>
            {more ? translateMessage("Fewer emoji") : translateMessage("More emoji")}
          </Button>
        ) : null}
      </div>
      {/* The emoji's background, right under the emoji; with a picture instead, how to go back, in the same room. */}
      <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-1.5">
        {value ? (
          <>
            <span id={`${id}-background`} className="mr-1 text-[13px] text-muted-foreground">
               <T source={"Background"} /></span>
            <div role="radiogroup" aria-labelledby={`${id}-background`} className="flex flex-wrap items-center gap-2">
              {PICTURE_PALETTE.map(({ color, name }) => {
                const taken = color !== value.color && used.includes(pictureKey(value.emoji, color));
                return (
                  <Tip key={color} text={taken ? translateMessage("Another of your bots has this picture") : name} describe={false}>
                    <label className="relative">
                      <input
                        type="radio"
                        name={`${id}-color`}
                        className="peer sr-only"
                        aria-label={taken ? translateMessage("{value1}: another of your bots has this picture", { value1: name }) : name}
                        checked={value.color === color}
                        disabled={taken}
                        onChange={() => onEmoji({ emoji: value.emoji, color })}
                      />
                      {/* A light ring, so every dot shows on the dark page (Grey too); one another bot has is struck
                          through, not faded to near black, so it never reads as an empty slot. */}
                      <span
                        aria-hidden
                        className="relative block size-6 cursor-pointer overflow-hidden rounded-full shadow-[inset_0_0_0_1.5px_rgb(255_255_255/0.45)] outline-2 outline-offset-2 outline-transparent transition-transform peer-checked:outline-white peer-focus-visible:outline-ring peer-disabled:cursor-not-allowed hover:-translate-y-px peer-disabled:hover:translate-y-0"
                        style={{ background: color }}
                      >
                        {taken ? <span className="absolute top-1/2 left-1/2 h-[2px] w-8 -translate-x-1/2 -translate-y-1/2 -rotate-45 bg-white/85" /> : null}
                      </span>
                    </label>
                  </Tip>
                );
              })}
            </div>
          </>
        ) : (
          <span className="text-[13px] text-muted-foreground"><T source={"Pick an emoji to use it instead."} /></span>
        )}
      </div>
      <p role="alert" className={cn("text-[13px] text-dc-red-text empty:hidden")}>
        {problem}
      </p>
    </div>
  );
}
