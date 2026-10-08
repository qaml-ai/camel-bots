import { cn } from "@/lib/utils";

const sizes = { sm: "size-8 text-base rounded-lg", md: "size-11 text-2xl rounded-xl", lg: "size-14 text-3xl rounded-2xl" };

/** A bot's face: its emoji on a soft tile. */
export function BotAvatar({ emoji, size = "md", className }: { emoji: string; size?: keyof typeof sizes; className?: string }) {
  return (
    <span aria-hidden className={cn("grid shrink-0 place-items-center bg-brand-soft leading-none select-none", sizes[size], className)}>
      {emoji}
    </span>
  );
}
