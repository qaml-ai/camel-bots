import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * A bot's profile card, as Discord shows it when someone clicks its name: its banner (else a colour), its picture over
 * the banner's edge, its name with the APP tag, and its About me. The card's surface (background, border) comes from
 * `className`, and `face` brings a border of the same colour.
 */
export function ProfileCard({ banner, bannerColor, bannerClassName, face, name, tag, bio, className, ...props }: ComponentProps<"div"> & {
  banner: string | null | undefined;
  /** The banner's colour when there's no banner. */
  bannerColor: string;
  bannerClassName?: string;
  face: ReactNode;
  name: ReactNode;
  tag: ReactNode;
  bio?: ReactNode;
}) {
  return (
    <div {...props} className={cn("overflow-hidden", className)}>
      <div className={cn("h-16 bg-cover bg-center", bannerClassName)} style={banner ? { backgroundImage: `url("${banner}")` } : { background: bannerColor }} />
      <div className="-mt-7 flex items-end gap-2 px-3">{face}</div>
      <div className="grid gap-0.5 px-3 pt-1 pb-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <strong className="truncate font-semibold text-dc-strong">{name}</strong>
          {tag}
        </div>
        {bio ? <p className="text-[13px] whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">{bio}</p> : null}
      </div>
    </div>
  );
}
