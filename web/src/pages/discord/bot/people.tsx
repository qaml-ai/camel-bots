import { X } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { DialogClose } from "@/components/ui/dialog";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";

/**
 * Discord's default pictures for people without one: their initial on one of its colours, the same each time.
 * `muted`: Discord's grey, for someone who isn't in yet. `id`: their @username where known (else their id), so the
 * Editors tab and the history (which has no ids) give one person the same colour.
 */
const DEFAULT_COLORS = ["#5865f2", "#757e8a", "#3ba55c", "#faa61a", "#ed4245", "#eb459f"];
export function Face({ id, name, url, muted = false, size = "small" }: { id: string; name: string; url?: string | null | undefined; muted?: boolean; size?: "small" | "large" }) {
  const color = muted ? "#80848e" : DEFAULT_COLORS[[...id].reduce((sum, char) => sum + char.charCodeAt(0), 0) % DEFAULT_COLORS.length];
  return (
    // small: a member list's 32px; large: a message's 40px.
    <Avatar aria-hidden className={size === "large" ? "size-10" : "size-8"}>
      {url ? <AvatarImage src={url} alt="" className="object-cover" /> : null}
      <AvatarFallback className={cn(size === "large" ? "text-base" : "text-sm", "font-semibold", muted ? "text-white/80" : "text-white")} style={{ background: color }}>
        {name.replace(/^@/, "").slice(0, 1).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

/** The modal's ×, as Discord's: 24px, in its softer grey, brighter on hover. */
export function ModalX({ disabled = false }: { disabled?: boolean }) {
  const { t } = useI18n();
  return (
    <DialogClose disabled={disabled} className="absolute top-4 right-4 grid size-8 place-items-center rounded-sm text-dc-subtle transition-colors hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 max-sm:top-3 max-sm:right-3">
      <X aria-hidden className="size-6" />
      <span className="sr-only">{t("Close")}</span>
    </DialogClose>
  );
}

