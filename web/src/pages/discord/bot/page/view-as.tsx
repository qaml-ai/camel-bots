import { Check, ChevronDown, Eye } from "lucide-react";
import type { Me } from "@/api";
import type { PageAs } from "@/api/pages";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar } from "@/components/user-menu";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import type { FramePerson } from "./frame";

/**
 * "View as": the owner looks at their draft's dashboard with fewer rights. The test server is the owner's own and nobody
 * else in it has a permission (Alex and Sam are plain members), so its admin is the owner themself with only a server
 * admin's rights, and its member is Sam (src/api/bots.ts, previewPageViewer). The server only ever shows less than the
 * owner's own view, and only in the preview.
 *
 * To use it somewhere: keep a `PageAs` in state ("owner" to start), give it to <ViewAs>, put it in the page scope
 * (`{ guild: null, preview: true, as }`) that the list (keys.pages, api.botPages), usePageView and <PageSurface> take,
 * give the frame `viewAsPerson(as, me, t)` as its `viewer`, and put <ViewingAsBar> above the frame with the same `me`.
 */
const SAM = { name: "Sam", tint: "#1baf7a" } as const;

type Translate = (source: string, values?: Record<string, string | number>) => string;

/** The person the frame shows as looking: the owner, the owner as an admin, or the test server's Sam. */
export function viewAsPerson(as: PageAs, me: Pick<Me, "name" | "avatarUrl">, t: Translate): FramePerson {
  if (as === "member") return { name: t("Sam"), role: t("Member") };
  return { name: me.name, avatarUrl: me.avatarUrl ?? null, role: as === "admin" ? t("Admin") : t("Owner") };
}

/** Who is looking: the owner's own picture, or Sam's round initial. Size it with `className`, font size included (`size-5 text-[20px]`). */
function Face({ as, me, className }: { as: PageAs; me: Me; className?: string }) {
  if (as !== "member") return <UserAvatar me={me} className={cn("flex-none", className)} initialClassName="text-[0.6em]" />;
  return <span aria-hidden className={cn("grid flex-none place-items-center rounded-full leading-none font-semibold text-white", className)} style={{ background: SAM.tint }}>
    <span className="text-[0.6em]">{SAM.name.slice(0, 1)}</span>
  </span>;
}

/** The button and its menu. The button shows a face and one word, and its name for screen readers says the whole choice. */
export function ViewAs({ value, onChange, me, className }: { value: PageAs; onChange: (as: PageAs) => void; me: Me; className?: string }) {
  const { t } = useI18n();
  const word = value === "owner" ? t("You") : value === "admin" ? t("Admin") : t("Sam");
  const named = value === "owner" ? t("View as you, the owner") : value === "admin" ? t("View as a server admin") : t("View as Sam, a member");
  const choices: Array<[PageAs, string]> = [["owner", t("You, the owner")], ["admin", t("You, as a server admin")], ["member", t("Sam, a member")]];
  return <DropdownMenu>
    {/* Its focus ring is an outline, which the shared trigger hides after a click: the ring is the keyboard's. */}
    <DropdownMenuTrigger aria-label={named} className={cn(
      "inline-flex h-8 flex-none items-center gap-1.5 rounded-lg px-2 text-[13px] font-medium whitespace-nowrap text-muted-foreground hover:bg-white/6 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:bg-white/6 max-sm:h-10 max-sm:gap-1 max-sm:px-1.5",
      className,
    )}>
      <span className="max-sm:hidden">{t("View as")}</span>
      <Eye aria-hidden className="size-4 sm:hidden" />
      <Face as={value} me={me} className="size-4 text-[16px]" />
      <span className="text-dc-strong">{word}</span>
      <ChevronDown aria-hidden className="size-3.5" />
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end" className="w-[248px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
      <DropdownMenuLabel className="px-2 pt-1.5 pb-1 text-xs font-semibold text-muted-foreground">{t("View as")}</DropdownMenuLabel>
      {choices.map(([as, label]) => (
        <DropdownMenuItem key={as} role="menuitemradio" aria-checked={value === as} className="min-h-8 gap-2.5 max-sm:min-h-10" onSelect={() => onChange(as)}>
          <Face as={as} me={me} className="size-5 text-[20px]" />
          <span className="min-w-0 flex-1">{label}</span>
          {value === as ? <Check aria-hidden /> : null}
        </DropdownMenuItem>
      ))}
    </DropdownMenuContent>
  </DropdownMenu>;
}

/** The line that says the dashboard is shown with fewer rights, with the way back. Nothing while it's the owner's own view. */
export function ViewingAsBar({ as, me, onBack }: { as: PageAs; me: Me; onBack: () => void }) {
  const { t } = useI18n();
  if (as === "owner") return null;
  return <div role="status" className="flex min-h-9 flex-none items-center gap-2 bg-brand px-3 py-1 text-[13px] leading-[18px] font-medium text-white">
    <Face as={as} me={me} className="size-5 text-[20px] shadow-[0_0_0_2px_rgb(255_255_255/0.28)]" />
    <span className="min-w-0 flex-1">{as === "member" ? t("Viewing as Sam, a member. Admin pages are hidden.") : t("Viewing as a server admin. Pages only you see are hidden.")}</span>
    <button type="button" className="h-7 flex-none rounded-md border border-white px-3 text-[13px] font-semibold whitespace-nowrap text-white outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white max-sm:h-10" onClick={onBack}>
      {t("Back to you")}
    </button>
  </div>;
}
