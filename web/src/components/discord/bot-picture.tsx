import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";

/**
 * A bot's round picture: its own Discord app's when it has one, else its emoji, which also stands in while the picture
 * loads and if it doesn't. Size it with `className`, font size included (`size-16 text-[64px]`): the emoji is half of it.
 */
export function BotPicture({ picture, emoji, className }: { picture?: string | null; emoji: string; className?: string }) {
  return (
    <Avatar aria-hidden className={cn("size-11 bg-muted text-[44px]", className)}>
      {picture ? <AvatarImage src={picture} alt="" className="object-cover" /> : null}
      <AvatarFallback delayMs={picture ? 400 : undefined} className="rounded-[inherit] bg-transparent text-[0.5em] leading-none text-foreground">
        {emoji}
      </AvatarFallback>
    </Avatar>
  );
}
