import { ImagePlus } from "lucide-react";
import { useId, useRef, useState } from "react";
import { errorText } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { freePictures, PICTURE_PALETTE, pictureKey, type EmojiPicture } from "@/lib/create-flow";
import { profileImage } from "@/lib/look";
import { cn } from "@/lib/utils";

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
  const id = useId();
  const file = useRef<HTMLInputElement>(null);
  const [more, setMore] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const free = freePictures(used).map((choice) => (choice.emoji === value?.emoji ? value : choice));
  const all = value && !free.some((choice) => choice.emoji === value.emoji) ? [value, ...free] : free;
  const quick = all.slice(0, QUICK);
  const shown = more ? all : value && !quick.includes(value) ? [value, ...quick.slice(0, QUICK - 1)] : quick;
  return (
    <div className="grid gap-2.5">
      <div className="flex flex-wrap items-center gap-2">
        {onUpload ? (
          <>
            <Button variant="grey" className="h-10 gap-1.5 rounded-full px-4 text-[13px]" onClick={() => file.current?.click()}>
              <ImagePlus className="size-4" />
              Upload a picture
            </Button>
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
              <input type="radio" name={id} className="peer sr-only" aria-label="Its picture in Discord now" checked={!value && !upload} onChange={() => onCurrent?.()} />
              <span aria-hidden className={option}>
                <img src={current} alt="" className="size-full object-cover" />
              </span>
            </label>
          ) : null}
          {upload ? (
            <label className="relative">
              <input type="radio" name={id} className="peer sr-only" aria-label="The picture you uploaded" checked={!value} readOnly />
              <span aria-hidden className={option}>
                <img src={upload} alt="" className="size-full object-cover" />
              </span>
            </label>
          ) : null}
          {shown.map((choice) => (
            <label key={choice.emoji} className="relative">
              <input type="radio" name={id} className="peer sr-only" aria-label={`Picture ${choice.emoji}`} checked={value?.emoji === choice.emoji} onChange={() => onEmoji(choice)} />
              <span aria-hidden className={option} style={{ background: choice.color }}>
                {choice.emoji}
              </span>
            </label>
          ))}
        </div>
        {all.length > QUICK ? (
          <Button variant="ghost" aria-expanded={more} className="h-10 rounded-full px-3 text-[13px] text-muted-foreground hover:text-dc-strong" onClick={() => setMore(!more)}>
            {more ? "Fewer emoji" : "More emoji"}
          </Button>
        ) : null}
      </div>
      {value ? (
        <div role="radiogroup" aria-label={`Colour behind ${value.emoji}`} className="flex flex-wrap items-center gap-2">
          {PICTURE_PALETTE.map(({ color, name }) => {
            const taken = color !== value.color && used.includes(pictureKey(value.emoji, color));
            return (
              <label key={color} className="relative" title={taken ? "Another of your bots has this picture" : name}>
                <input
                  type="radio"
                  name={`${id}-color`}
                  className="peer sr-only"
                  aria-label={taken ? `${name}: another of your bots has this picture` : name}
                  checked={value.color === color}
                  disabled={taken}
                  onChange={() => onEmoji({ emoji: value.emoji, color })}
                />
                <span
                  aria-hidden
                  className="block size-6 cursor-pointer rounded-full outline-2 outline-offset-2 outline-transparent transition-transform peer-checked:outline-white peer-focus-visible:outline-ring peer-disabled:cursor-not-allowed peer-disabled:opacity-25 hover:-translate-y-px peer-disabled:hover:translate-y-0"
                  style={{ background: color }}
                />
              </label>
            );
          })}
        </div>
      ) : null}
      <p role="alert" className={cn("text-[13px] text-dc-red-text empty:hidden")}>
        {problem}
      </p>
    </div>
  );
}
