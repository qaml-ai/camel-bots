import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Tip } from "@/components/ui/tooltip";

import { useI18n } from "@/i18n";
const SURFACES = {
  /** Settings' cards. */
  field: { card: "bg-dc-field", ring: "border-dc-field" },
  /** Discord's own popout, in the previews' windows. */
  popout: { card: "bg-[#111214]", ring: "border-[#111214]" },
};

/**
 * A bot's profile card, as Discord shows it when someone clicks its name in a server, top to bottom: its banner, its
 * picture over the banner's edge with the online dot, its name with the APP tag, its username with the badge Discord
 * gives apps with commands ({/}), and its About me, with room for a greyed line under it (`footer`). A look's empty
 * banner and About me show its app's own (camelBot's on Camel's app): callers pass what shows. The rest of Discord's
 * card (mutual servers, roles, a message box) doesn't change with a look, so it's left out.
 */
export function ProfileCard({ surface = "field", banner, bannerColor, bannerClassName, face, name, tag, username, bio, footer, className, ...props }: ComponentProps<"div"> & {
  surface?: keyof typeof SURFACES;
  banner: string | null | undefined;
  /** The banner's colour when there's no banner at all. */
  bannerColor: string;
  bannerClassName?: string;
  /** Its picture, round, without a border (the card draws one in its own colour). */
  face: ReactNode;
  name: ReactNode;
  tag: ReactNode;
  /** Its username, as `camelBot#8972`. */
  username?: ReactNode;
  bio?: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  const colors = SURFACES[surface];
  return (
    <div {...props} className={cn("overflow-hidden", colors.card, className)}>
      <div className={cn("h-16 bg-cover bg-center", bannerClassName)} style={banner ? { backgroundImage: `url("${banner}")` } : { background: bannerColor }} />
      <div className="-mt-7 flex items-end gap-2 px-3">
        <span className={cn("relative flex rounded-full border-4", colors.ring)}>
          {face}
          <span aria-hidden className={cn("absolute right-[-2px] bottom-[-2px] size-4 rounded-full border-[3px] bg-[#23a55a]", colors.ring)} />
        </span>
      </div>
      <div className="grid gap-0.5 px-3 pt-1 pb-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <strong className="truncate font-semibold text-dc-strong">{name}</strong>
          {tag}
        </div>
        {username ? (
          <div className="flex min-w-0 items-center gap-1.5 text-xs text-foreground">
            <span className="truncate">{username}</span>
            <Tip text={t("Supports commands")}>
              <span aria-hidden className="rounded-[4px] bg-[#23a55a] px-[3px] font-mono text-[9px] leading-[14px] font-bold text-white">
                {"{/}"}
              </span>
            </Tip>
          </div>
        ) : null}
        {bio ? <p className="mt-1 text-[13px] whitespace-pre-line text-muted-foreground [overflow-wrap:anywhere]">{bio}</p> : null}
        {footer ? <p className="text-xs text-muted-foreground/70">{footer}</p> : null}
      </div>
    </div>
  );
}
