import { useI18n as useMessageTranslation } from "@/i18n";
import { Hash, X } from "lucide-react";
import type { PreviewPlace } from "@/api";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

/**
 * Who you talk to the bot as in its test channel (you, someone else in the server, or Pip, another camel bot, for a bot
 * that hears bots), and where (its own channel or #general): what a bot does with several people and channels can be tried.
 */
const PEOPLE = { alex: "Alex", sam: "Sam", pip: "Pip" } as const;

export function PlacePicker({ place, me, channel, hearsBots = false, onChange }: { place: PreviewPlace; me: string; channel: string; hearsBots?: boolean; onChange: (place: PreviewPlace) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const who = place.as ? PEOPLE[place.as] : me;
  const where = place.channel === "general" ? "general" : channel;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={translateMessage("Talking as {value1} in #{value2}. Change who or where", { value1: who, value2: where })}
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
          place.as ? "bg-[#3ba55c]" : "bg-[#5865f2]",
        )}
      >
        {who.slice(0, 1).toUpperCase()}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[220px]">
        <DropdownMenuLabel className="text-xs text-muted-foreground"><T source={"Talk as"} /></DropdownMenuLabel>
        <DropdownMenuRadioGroup value={place.as ?? "me"} onValueChange={(value) => onChange({ ...place, as: value === "me" ? undefined : (value as "alex" | "sam" | "pip") })}>
          <DropdownMenuRadioItem value="me">{me}  <T source={"(you)"} /></DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="alex"><T source={"Alex"} /></DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="sam"><T source={"Sam"} /></DropdownMenuRadioItem>
          {hearsBots || place.as === "pip" ? <DropdownMenuRadioItem value="pip"><T source={"Pip (a bot, messages only)"} /></DropdownMenuRadioItem> : null}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground"><T source={"In"} /></DropdownMenuLabel>
        <DropdownMenuRadioGroup value={place.channel ?? "try"} onValueChange={(value) => onChange({ ...place, channel: value === "try" ? undefined : "general" })}>
          <DropdownMenuRadioItem value="try"><Hash aria-hidden className="size-3.5" />{channel}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="general"><Hash aria-hidden className="size-3.5" /><T source={"general"} /></DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "Replying to camel", over the box until sent or dismissed. */
export function ReplyingTo({ author, text, onCancel }: { author: string; text: string; onCancel: () => void }) {
  const { t } = useI18n();
  return (
    <div className="mb-2 flex items-center gap-2 rounded-md bg-dc-embed px-3 py-1.5 text-xs text-dc-muted">
      <span className="min-w-0 flex-1 truncate">
         <T source={"Replying to"} /> <span className="font-semibold text-dc-text">{author}</span>
        {text ? <span>: {text}</span> : null}
      </span>
      <button type="button" aria-label={t("Don't reply")} onClick={onCancel} className="grid size-5 place-items-center rounded hover:bg-white/10 hover:text-dc-text">
        <X className="size-3.5" />
      </button>
    </div>
  );
}
