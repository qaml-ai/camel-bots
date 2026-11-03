import type { ReactNode } from "react";
import { ProfileCard } from "@/components/discord/profile-card";
import { AppTag, Tag } from "./discord-bits";

import { useI18n } from "@/i18n";
/**
 * Its profile in "Name your bot"'s Discord preview, as it opens when someone clicks its name: under the reply, with a
 * label on its edge (`label`). What it shows is what Discord shows: a look's empty banner is its app's own (camelBot's
 * on Camel's app), so callers pass that in its place; its About me ends with the made-with line, the line alone when
 * it has none (AboutMeLines, @shared/made-with). Discord's proportions: a banner is about 300 × 105.
 */
export function PreviewProfile({ label, face, name, username, banner, bannerColor, about }: {
  label: string;
  face: ReactNode;
  name: ReactNode;
  username?: string;
  banner: string | null | undefined;
  bannerColor: string;
  about: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className="relative mt-2.5 ml-11 w-[min(260px,calc(100%-44px))]">
      <Tag className="absolute -top-2.5 right-2.5 z-10 bg-[#3c45a5] text-white">{t(label)}</Tag>
      <ProfileCard
        role="group"
        aria-label={t("Its profile in Discord")}
        surface="popout"
        className="rounded-[10px] shadow-[0_10px_30px_rgb(0_0_0/0.6)]"
        banner={banner}
        bannerClassName={banner ? "h-auto aspect-[300/105]" : undefined}
        bannerColor={bannerColor}
        face={face}
        name={name}
        tag={<AppTag />}
        username={username}
        bio={typeof about === "string" ? about.trim() : about}
      />
    </div>
  );
}
