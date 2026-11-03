import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";

import { useI18n } from "@/i18n";
/**
 * A bot's round picture: its own Discord app's, or the one uploaded for it, when it has one; else its emoji on its
 * colour, which also stands in while the picture loads and if it doesn't. Size it with `className`, font size included
 * (`size-16 text-[64px]`): the emoji is half of it.
 */
export function BotPicture({ picture, emoji, color, className }: { picture?: string | null; emoji: string; color?: string | null; className?: string }) {
  const { t } = useI18n();
  return (
    <Avatar aria-hidden className={cn("size-11 bg-muted text-[44px]", className)} style={color && !picture ? { background: color } : undefined}>
      {picture ? <AvatarImage src={picture} alt={t("")} className="object-cover" /> : null}
      <AvatarFallback delayMs={picture ? 400 : undefined} className="rounded-[inherit] bg-transparent text-[0.5em] leading-none text-foreground">
        {emoji}
      </AvatarFallback>
    </Avatar>
  );
}
