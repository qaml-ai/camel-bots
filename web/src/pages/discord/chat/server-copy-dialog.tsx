import { focusManager, useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Loader2, RotateCw, Shapes } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot, type PreviewServer } from "@/api";
import { errorText, keys, usePreviewServer } from "@/api/queries";
import { ModalClose, modalBody, modalContent } from "@/components/discord/get-help-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useI18n } from "@/i18n";
import { appName, failedCopyLine, madeUpInUse, pickerRows } from "@/lib/server-copy";
import { cn } from "@/lib/utils";
import { GuildIcon } from "../../bot/add/pickers";

/** A row of the picker: its picture, its name (and a line under it), and what it offers on the right. */
const rowBox = "flex w-full min-w-0 items-center gap-3 rounded-md px-2.5 py-2 text-left";
const pickable = "hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none";

/** `under`: on phones, `end` goes under the words (the row wraps), which then have the width. */
function Row({ icon, name, note, end, under = false }: { icon: ReactNode; name: string; note?: string; end?: ReactNode; under?: boolean }) {
  return (
    <>
      {icon}
      <span className={cn("grid min-w-0 flex-1", under && "max-sm:basis-[calc(100%-52px)]")}>
        <span className="truncate font-medium text-dc-strong">{name}</span>
        {note ? <span className="text-[13px] text-pretty text-muted-foreground">{note}</span> : null}
      </span>
      {end}
    </>
  );
}

/** "Copying", by the server in use. */
const InUse = ({ children }: { children: string }) => (
  <span className="flex flex-none items-center gap-1 text-[13px] font-medium text-dc-blurple-text">
    <Check aria-hidden className="size-4" />
    {children}
  </span>
);

/**
 * "Which server should this test channel copy?" (docs/test-server-copy.md), from the test channel's ⋯ menu or
 * `/?copyServer=<bot id>`: the servers the person manages, the one copied marked; picking a ready one copies it, and one
 * without the bot's app offers Discord's screen that adds it, in a new tab. Last, the made-up server. Asked again when
 * the page gets the focus back, so a server just added turns ready.
 */
export function ServerCopyDialog({ bot, open, onOpenChange, returnFocus }: {
  bot: Bot;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the focus goes back to once it closes (the ⋯ menu that opened it is gone by then). */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const { t } = useI18n();
  const server = usePreviewServer(bot.id);
  const client = useQueryClient();
  // Which row is being picked (a server's id, or null for the made-up one), while it is.
  const [picking, setPicking] = useState<string | null | undefined>(undefined);
  const pick = useMutation({
    mutationFn: (guild: string | null) => api.setPreviewServer(bot.id, guild),
    onMutate: (guild) => setPicking(guild),
    onSuccess: (next) => {
      client.setQueryData(keys.previewServer(bot.id), next);
      void client.invalidateQueries({ queryKey: ["bots", bot.id, "config", true] });
      onOpenChange(false);
    },
    onError: (error) => {
      // The app left that server since the list came: the list again, with its Add button.
      if (error instanceof ApiError && error.code === "not_added") void server.refetch();
      toast.error(errorText(error));
    },
    onSettled: () => setPicking(undefined),
  });
  // Counted once each time it opens (for the team: src/app/test-server-counts.ts), not again on a re-render.
  const counted = useRef(false);
  useEffect(() => {
    if (!open) {
      counted.current = false;
      return;
    }
    if (counted.current) return;
    counted.current = true;
    void api.previewServerEvent(bot.id, "picker_opened").catch(() => {});
  }, [open, bot.id]);
  const refetch = server.refetch;
  useEffect(() => {
    if (!open) return;
    // Back from Discord's tab (the page shows again) or its window (this one gets the focus): read again, whether or
    // not the list is stale yet. Both at once ask once.
    const again = () => void refetch({ cancelRefetch: false });
    const unsubscribe = focusManager.subscribe((focused) => {
      if (focused) again();
    });
    window.addEventListener("focus", again);
    return () => {
      unsubscribe();
      window.removeEventListener("focus", again);
    };
  }, [open, refetch]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        // On the dialog itself, not its first server: a ring there would show for a click, and Enter would pick it.
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (!returnFocus?.current) return;
          event.preventDefault();
          returnFocus.current.focus();
        }}
        className={cn(modalContent(true), "outline-none")}
      >
        <div className="px-6 pt-[22px] pr-[52px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12">
          <DialogTitle className="text-xl leading-tight font-semibold text-balance text-dc-strong">{t("Which server should this test channel copy?")}</DialogTitle>
          <DialogDescription className="mt-1.5 text-sm text-muted-foreground">
            {t("It copies the server's channels and roles, so you can try {bot} the way your members will see it. Nothing goes to Discord.", { bot: bot.name })}
          </DialogDescription>
        </div>
        <div className={cn(modalBody, "gap-3")}>
          {server.data ? (
            <Servers bot={bot} server={server.data} picking={picking} busy={pick.isPending} onPick={(guild) => pick.mutate(guild)} />
          ) : server.isError ? (
            <div role="alert" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">
              <p>{errorText(server.error)}</p>
              <Button variant="grey" size="sm" className="mt-2 gap-1.5" onClick={() => void server.refetch()} disabled={server.isFetching}>
                {server.isFetching ? <Loader2 className="animate-spin" /> : <RotateCw />}
                {t("Try again")}
              </Button>
            </div>
          ) : (
            <div aria-busy="true" aria-label={t("Loading your servers")} className="grid gap-1">
              {[0, 1, 2].map((index) => (
                <div key={index} className={rowBox}>
                  <Skeleton className="size-10 rounded-full" />
                  <Skeleton className="h-4 w-36" />
                </div>
              ))}
            </div>
          )}
          <p className="text-xs text-muted-foreground">{t("It copies channel and role names. Never members or messages.")}</p>
        </div>
        <ModalClose />
      </DialogContent>
    </Dialog>
  );
}

function Servers({ bot, server, picking, busy, onPick }: {
  bot: Bot;
  server: PreviewServer;
  picking: string | null | undefined;
  busy: boolean;
  onPick: (guild: string | null) => void;
}) {
  const { t } = useI18n();
  const rows = pickerRows(server);
  const app = appName(bot);
  const failed = failedCopyLine(server);
  const spinner = <Loader2 aria-label={t("Copying it")} className="size-4 flex-none animate-spin text-muted-foreground" />;
  return (
    <>
      {failed ? <p role="status" className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-sm">{failed}</p> : null}
      {!rows.length ? <p className="text-sm">{t("You don't manage a Discord server yet.")}</p> : null}
      <ul aria-label={t("Servers")} className="-mx-2.5 grid gap-1">
        {rows.map((row) => {
          const icon = <GuildIcon guild={row} className="size-10 text-sm" />;
          return (
            <li key={row.guild}>
              {row.copying ? (
                <div aria-current="true" className={rowBox}>
                  <Row icon={icon} name={row.name} end={<InUse>{t("Copying")}</InUse>} />
                </div>
              ) : row.ready ? (
                <button type="button" disabled={busy} onClick={() => onPick(row.guild)} className={cn(rowBox, pickable)}>
                  <Row icon={icon} name={row.name} end={picking === row.guild ? spinner : null} />
                </button>
              ) : (
                <div className={cn(rowBox, "max-sm:flex-wrap")}>
                  <Row
                    under
                    icon={icon}
                    name={row.name}
                    note={t("{app} stays quiet there until you publish a bot.", { app })}
                    end={
                      row.addUrl ? (
                        <Button asChild variant="blurple" size="sm" className="flex-none px-2.5 max-sm:ml-[52px]">
                          <a href={row.addUrl} target="_blank" rel="noopener noreferrer" onClick={() => void api.previewServerEvent(bot.id, "picker_add_clicked").catch(() => {})}>
                            <ExternalLink aria-hidden />
                            {t("Add {app}", { app })}
                          </a>
                        </Button>
                      ) : null
                    }
                  />
                </div>
              )}
            </li>
          );
        })}
        <li className="mt-1.5 border-t pt-2">
          {!madeUpInUse(server) ? (
            <button type="button" disabled={busy} onClick={() => onPick(null)} className={cn(rowBox, pickable)}>
              <MadeUp end={picking === null ? spinner : null} />
            </button>
          ) : (
            <div aria-current="true" className={rowBox}>
              <MadeUp end={<InUse>{t("In use")}</InUse>} />
            </div>
          )}
        </li>
      </ul>
    </>
  );
}

function MadeUp({ end }: { end: ReactNode }) {
  const { t } = useI18n();
  return (
    <Row
      icon={
        <span aria-hidden className="grid size-10 flex-none place-items-center rounded-full bg-secondary text-secondary-foreground">
          <Shapes className="size-5" />
        </span>
      }
      name={t("A made-up server")}
      note={t("Alex, Sam, #general and two roles.")}
      end={end}
    />
  );
}
