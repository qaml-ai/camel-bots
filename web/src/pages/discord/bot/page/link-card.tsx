import { queryOptions, useQuery } from "@tanstack/react-query";
import { ArrowUpRight } from "lucide-react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n";
import { LinkField } from "../invite-link";
import { publicLinkKey } from "../public-link";
import { GREY } from "./actions";

/** "Open": grey words with the arrow, a tile behind them on hover, as the rows' Edit. */
const quiet = "gap-[3px] text-dc-subtle hover:bg-dc-tile hover:text-dc-strong has-[>svg]:px-2 dark:hover:bg-dc-tile max-sm:h-10 [&>svg]:text-muted-foreground hover:[&>svg]:text-current";

/**
 * The card's read of the link: the query Settings' row reads, only for the bot's owner and only on Camel's app.
 * PageTab reads it too, so its rows wait for the card the first time (page-tab.tsx).
 */
export const publicPageQuery = (bot: Pick<Bot, "id" | "app">, owner: boolean) =>
  queryOptions({ queryKey: publicLinkKey(bot.id), queryFn: () => api.publicLink(bot.id), retry: false, enabled: owner && !bot.app });

/**
 * The bot's page on the web (`/b/<code>`, pages/public-bot-page.tsx), first on its Dashboard tab: the same link
 * Settings' "Anyone can add {name}" turns on, read from the same query, so turning it on or off there shows here at
 * once. No second switch. On: the address to copy and Open. Off, for its owner: what turning it on gives, and the way
 * to Settings. Nothing when it can't be on yet (Settings says why), or when the server doesn't offer links. Nothing for
 * an editor, on or off, and nothing for a bot on its own app, which has that app's link (a link left from before the
 * move would be stale).
 */
export function PublicPageCard({ bot, owner, onUse }: { bot: Pick<Bot, "id" | "name" | "app">; owner: boolean; onUse?: () => void }) {
  const { t } = useI18n();
  const link = useQuery(publicPageQuery(bot, owner));
  const found = link.data;
  // A read that failed shows nothing, as Settings' row does: never a link that may have been turned off or replaced since.
  if (!owner || bot.app || link.isError || !found?.available) return null;
  if (found.on && found.url) {
    return (
      <div className="rounded-xl border bg-card px-4 pt-2.5 pb-4">
        <div className="-mr-[11px] flex min-h-8 items-center justify-between gap-3">
          <h3 className="min-w-0 truncate text-base leading-5 font-semibold text-dc-strong">{t("{name}'s link", { name: bot.name })}</h3>
          <Button asChild variant="ghost" size="sm" className={quiet}>
            <a href={found.url} target="_blank" rel="noreferrer" aria-label={t("Open {name}'s page", { name: bot.name })}>
              {t("Open")}<ArrowUpRight aria-hidden className="size-3.5" />
            </a>
          </Button>
        </div>
        <div className="mt-1.5">
          <LinkField url={found.url} label={t("{name}'s link", { name: bot.name })} copyText={t("Copy")} copyLabel={t("Copy {name}'s link", { name: bot.name })} onCopied={() => toast.success(t("Link copied"))} />
        </div>
        <p className="mt-2 text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {t("{name}'s page on the web. Post the link anywhere. Anyone who opens it can add {name} to their server.", { name: bot.name })}
        </p>
      </div>
    );
  }
  if (!found.canTurnOn || !onUse) return null;
  return (
    <div className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="grid gap-1">
        <h3 className="text-base leading-5 font-semibold text-dc-strong">{t("A page anyone can open")}</h3>
        <p className="text-[13px] leading-[18px] text-pretty text-muted-foreground">
          {t("Turn on “Anyone can add {name}” in Settings to get a link you can post anywhere. Anyone who opens it can add {name} to their server.", { name: bot.name })}
        </p>
      </div>
      <Button type="button" variant="grey" size="sm" className={`${GREY} max-sm:h-10 max-sm:w-full`} onClick={onUse}>{t("Open Settings")}</Button>
    </div>
  );
}
