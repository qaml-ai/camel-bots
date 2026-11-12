import { type Bot } from "@/api";
import { appsUnavailable, errorText, useApp, useApps, useCheck } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { UseRow } from "./invite-link";
import { PublicLinkSection } from "./public-link";
import { small } from "./problems";

/**
 * The Share tab (docs/discord-ui.md): "Let people use {name}" (UseRow), which was Settings' second row until people
 * looked for it there and missed it (founder, 2026-11-11). On Camel's app, Add to a server and its link anyone can
 * post (public-link.tsx); on its own app, the app's link. Only its owner has the tab: an editor adds it with the
 * header's Add to Discord, and only the owner turns the link on or off.
 * `onInvite`: its own app's link was followed here; `onAdd`: the header's Add to Discord.
 */
export function SharePanel({ bot, onSwitchApp, onInvite, onAdd, adding }: { bot: Bot; onSwitchApp: () => void; onInvite?: () => void; onAdd?: () => void; adding?: boolean }) {
  const { t } = useI18n();
  const app = useApp(bot.app?.id ?? null);
  // Whether Add to Discord can start yet: a command or a release, as the header's button.
  const commands = useCheck(bot.id).data?.manifest?.commands?.length ?? 0;
  // Whether there's an own app to move to (not on a server without them).
  const apps = useApps();
  // Its own app's link comes from the app: wait for it, or say it didn't come. (An app that isn't working says so
  // without it.)
  const waiting = bot.app?.status === "ready" && !app.data;
  return (
    <div className="rounded-xl border bg-card">
      {waiting && app.isError ? (
        <div className="grid gap-2 px-4 py-3.5">
          <p role="alert" className="text-sm text-dc-red-text">{errorText(app.error)}</p>
          <div><Button variant="grey" className={small} onClick={() => void app.refetch()}>{t("Try again")}</Button></div>
        </div>
      ) : waiting ? (
        <div aria-busy="true" className="grid gap-2 px-4 py-3.5">
          <span className="sr-only">{t("Loading…")}</span>
          <Skeleton className="h-4 w-40" />
          <Skeleton className="h-4 w-72 max-w-full" />
          <Skeleton className="mt-1 h-10 w-full rounded-[8px]" />
        </div>
      ) : (
        <UseRow
          bot={bot}
          app={app.data}
          onOpen={onInvite}
          onAdd={onAdd}
          addReady={commands > 0 || bot.releasedVersion !== null}
          adding={adding}
          oneDatabase={bot.strangerPagesHidden === true}
          onSwitchApp={bot.app || !appsUnavailable(apps.error) ? onSwitchApp : undefined}
          publicLink={(fallback) => <PublicLinkSection bot={bot} owner fallback={fallback} />}
        />
      )}
    </div>
  );
}
