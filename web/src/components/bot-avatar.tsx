import { cn } from "@/lib/utils";

import { useI18n } from "@/i18n";
const sizes = { sm: "size-8 text-base rounded-lg", md: "size-11 text-2xl rounded-xl", lg: "size-14 text-3xl rounded-2xl" };

/** A bot's face: its own Discord app's avatar when it has one, else its emoji on a soft tile. */
export function BotAvatar({ emoji, imageUrl, size = "md", className }: { emoji: string; imageUrl?: string | null; size?: keyof typeof sizes; className?: string }) {
  const { t } = useI18n();
  if (imageUrl) return <img src={imageUrl} alt={t("")} className={cn("shrink-0 object-cover", sizes[size], className)} />;
  return (
    <span aria-hidden className={cn("grid shrink-0 place-items-center bg-brand-soft leading-none select-none", sizes[size], className)}>
      {emoji}
    </span>
  );
}
