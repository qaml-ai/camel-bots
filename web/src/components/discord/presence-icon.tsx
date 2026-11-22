import { useId } from "react";
import type { PresenceStatus } from "@/api";
import { cn } from "@/lib/utils";

/** Discord's status colours, the same on every theme. */
const COLOR: Record<PresenceStatus, string> = { online: "#23a55a", idle: "#f0b232", dnd: "#f23f43", invisible: "#80848e" };

/**
 * A status as Discord draws it in its status menu: online a green dot, idle a yellow moon, do not disturb a red dot
 * with a bar through it, invisible a grey ring. Their holes are cut out, so whatever is behind shows through, as in
 * Discord. 12px; hidden from a screen reader (the status's name says it).
 */
export function PresenceIcon({ status, className }: { status: PresenceStatus; className?: string }) {
  // A plain id: url(#…) reads it.
  const mask = `presence-${useId().replace(/[^\w-]/g, "")}`;
  const hole = status === "idle" ? <circle cx="3" cy="3" r="4.5" />
    : status === "dnd" ? <rect x="1.5" y="4.5" width="9" height="3" rx="1.5" />
    : status === "invisible" ? <circle cx="6" cy="6" r="3" />
    : null;
  return <svg viewBox="0 0 12 12" aria-hidden="true" className={cn("size-3 flex-none", className)}>
    {hole ? <mask id={mask}><rect width="12" height="12" fill="white" /><g fill="black">{hole}</g></mask> : null}
    <circle cx="6" cy="6" r="6" fill={COLOR[status]} mask={hole ? `url(#${mask})` : undefined} />
  </svg>;
}
