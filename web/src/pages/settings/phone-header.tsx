import { ArrowLeft } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * A phone's top bar: a back arrow and the screen's name, as Discord mobile's settings have. Settings uses it, and so
 * does a bot page's row window on a phone (pages/discord/bot/page/window.tsx).
 */
export function PhoneHeader({ title, back, onBack, className }: { title: string; back: string; onBack: () => void; className?: string }) {
  return (
    <header className={cn("sticky top-0 z-10 flex h-12 w-full flex-none items-center gap-2 border-b bg-background px-2", className)}>
      <button type="button" onClick={onBack} aria-label={back} className="grid size-10 place-items-center rounded-full text-dc-text hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
        <ArrowLeft aria-hidden className="size-5" />
      </button>
      <h1 className="truncate text-base font-semibold text-dc-strong">{title}</h1>
    </header>
  );
}
