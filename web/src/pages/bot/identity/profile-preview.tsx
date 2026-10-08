import { cn } from "@/lib/utils";

/**
 * How the bot looks on Discord: its profile card (banner, avatar, name with the APP tag, custom status, About me),
 * drawn in the preview's Discord palette so edits show before they are saved.
 */
export function ProfilePreview({ name, avatarUrl, bannerUrl, description, activity, emoji, className }: {
  name: string;
  avatarUrl: string | null;
  bannerUrl: string | null;
  description: string;
  activity: string | null;
  /** Shown when there is no avatar. */
  emoji: string;
  className?: string;
}) {
  return (
    <figure aria-label={`${name} on Discord`} className={cn("overflow-hidden rounded-2xl border bg-(--dc-bg) text-(--dc-text) shadow-sm", className)}>
      <div className="h-24 bg-gradient-to-br from-brand/80 via-brand/50 to-brand-soft" style={bannerUrl ? { backgroundImage: `url(${bannerUrl})`, backgroundSize: "cover", backgroundPosition: "center" } : undefined} />
      <div className="relative px-4 pb-4">
        <div className="-mt-10 mb-2 flex items-end gap-3">
          {avatarUrl ? (
            <img src={avatarUrl} alt="" className="size-20 rounded-full border-[6px] border-(--dc-bg) bg-(--dc-bg) object-cover" />
          ) : (
            <span aria-hidden className="grid size-20 place-items-center rounded-full border-[6px] border-(--dc-bg) bg-brand-soft text-4xl">{emoji}</span>
          )}
          <span aria-label="Online" className="mb-2 -ml-7 size-4 rounded-full border-[3px] border-(--dc-bg) bg-[#23a55a]" />
        </div>
        <figcaption className="flex items-center gap-1.5">
          <span className="truncate text-lg font-semibold">{name}</span>
          <span className="rounded bg-[#5865f2] px-1 py-px text-[10px] font-semibold text-white">APP</span>
        </figcaption>
        {activity ? <p className="mt-1 truncate text-sm text-(--dc-muted)">{activity}</p> : null}
        <div className="mt-3 rounded-lg bg-(--dc-embed) p-3">
          <div className="text-[11px] font-bold tracking-wide text-(--dc-muted) uppercase">About me</div>
          <p className={cn("mt-1 text-sm whitespace-pre-line", !description && "text-(--dc-muted) italic")}>{description || "Nothing here yet."}</p>
        </div>
      </div>
    </figure>
  );
}
