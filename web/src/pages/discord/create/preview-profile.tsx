import type { ReactNode } from "react";
import { ProfileCard } from "@/components/discord/profile-card";
import { AppTag, Tag } from "./discord-bits";

/**
 * Its profile in "Name your bot"'s Discord preview, as it opens when someone clicks its name: under the reply, with a
 * label on its edge. Discord's own proportions: a banner is about 300 × 105, its picture 80 px over the edge (here
 * scaled down).
 */
export function PreviewProfile({ face, name, banner, color, about }: { face: ReactNode; name: ReactNode; banner: string | null | undefined; color: string; about: string }) {
  return (
    <div className="relative mt-2.5 ml-11 w-[min(260px,calc(100%-44px))]">
      <Tag className="absolute -top-2.5 right-2.5 z-10 bg-[#3c45a5] text-white">its profile</Tag>
      <ProfileCard
        role="group"
        aria-label="Its profile in Discord"
        className="rounded-[10px] bg-[#111214] shadow-[0_10px_30px_rgb(0_0_0/0.6)]"
        banner={banner}
        bannerClassName={banner ? "h-auto aspect-[300/105]" : undefined}
        bannerColor={color}
        face={face}
        name={name}
        tag={<AppTag />}
        bio={about.trim()}
      />
    </div>
  );
}
