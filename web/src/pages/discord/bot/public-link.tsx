import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Check, ChevronRight, Search, X } from "lucide-react";
import { useDeferredValue, useId, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, ApiError, type Bot } from "@/api";
import type { PublicLink, PublicServer } from "@/api/types";
import { errorText, keys } from "@/api/queries";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { modalHead } from "@/components/discord/modal-x";
import { ModalX } from "./people";
import { GuildIcon } from "@/pages/bot/add/pickers";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { ago } from "@/lib/time";
import { whole } from "@/lib/usage";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";
import { buildInChat } from "../chat/chat-store";
import { LinkField } from "./invite-link";
import { small } from "./problems";

/** Share's row and the Dashboard tab's link card read the one link. */
export const publicLinkKey = keys.publicLink;
const linkKey = publicLinkKey;
const serversKey = (bot: string) => ["bots", bot, "public-servers"] as const;

/**
 * "Anyone can add {name}" (docs/design/public-add-link.md), under "Let people use {name}" for a bot on Camel's app: a
 * link anyone can post, which adds the bot to a server its follower manages. Off, the switch (or why it can't be on
 * yet); on, the link, the other servers it's in, and New link. `fallback`: what the row showed before links existed,
 * shown when the server doesn't offer them. Its owner turns it on and off; editors see it.
 */
export function PublicLinkSection({ bot, owner, fallback }: { bot: Pick<Bot, "id" | "name">; owner: boolean; fallback: ReactNode }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const switchId = useId();
  const link = useQuery({ queryKey: linkKey(bot.id), queryFn: () => api.publicLink(bot.id), retry: false });
  const [asking, setAsking] = useState<"on" | "off" | "code" | null>(null);
  const [listing, setListing] = useState(false);
  const store = (fresh: PublicLink) => client.setQueryData(linkKey(bot.id), fresh);
  const turn = useMutation({
    mutationFn: ({ on, remove }: { on: boolean; remove?: boolean }) => api.setPublicLink(bot.id, on, { remove }),
    onSuccess: (fresh, { on, remove }) => {
      store(fresh);
      setAsking(null);
      if (remove) void client.invalidateQueries({ queryKey: serversKey(bot.id) });
      toast.success(on ? t("{name}'s link is on", { name: bot.name }) : t("{name}'s link is off", { name: bot.name }));
    },
    onError: (error) => {
      setAsking(null);
      // Refused for a reason the row can show (it went live elsewhere, say): read it again.
      if (error instanceof ApiError && error.status === 409) void link.refetch();
      toast.error(errorText(error));
    },
  });
  const code = useMutation({
    mutationFn: () => api.newPublicLinkCode(bot.id),
    onSuccess: (fresh) => {
      store(fresh);
      setAsking(null);
      toast.success(t("Link replaced. The old one doesn't work anymore."));
    },
    onError: (error) => {
      setAsking(null);
      toast.error(errorText(error));
    },
  });

  // Couldn't read it (or a server from before links answered 404): the row as it was.
  if (link.isError) return <>{fallback}</>;
  const found = link.data;
  if (!found) return null;

  const otherServers = (
    <button
      type="button"
      onClick={() => setListing(true)}
      className="group inline-flex min-h-8 items-center gap-1 rounded-sm text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      {found.servers === 1 ? t("In 1 other server") : t("In {count} other servers", { count: whole(found.servers, locale) })}
      <ChevronRight aria-hidden className="size-3.5" />
    </button>
  );
  // Links are off on this server for now (PUBLIC_LINKS=off): nobody can add it, but its owner can still turn its link
  // off for good and take it out of other servers.
  if (!found.available) return <>
    {fallback}
    {found.servers > 0 || (found.on && owner) ? (
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        {found.servers > 0 ? otherServers : null}
        {found.on && owner ? <Button variant="grey" className={cn(small, "sm:ml-auto")} disabled={turn.isPending} onClick={() => setAsking("off")}>{t("Turn off its link")}</Button> : null}
      </div>
    ) : null}
    <TurnOffDialog name={bot.name} servers={found.servers} open={asking === "off"} busy={turn.isPending} onConfirm={(remove) => turn.mutate({ on: false, remove })} onClose={() => setAsking(null)} />
    <OtherServersDialog bot={bot} open={listing} onClose={() => setListing(false)} onRemoved={() => void link.refetch()} />
  </>;

  if (!found.on && !found.canTurnOn) {
    if (found.why === "own_app") return null;
    const ask = () => {
      buildInChat({ id: bot.id, name: bot.name }, t("give it per-server storage, so each server keeps its own data. I want a link anyone can use to add it."));
      void navigate({ to: "/" });
    };
    return (
      <Block title={t("Anyone can add {name}", { name: bot.name })} line={
        found.why === "not_live" ? t("Once {name} is live, you can get a link anyone can post.", { name: bot.name })
          : found.why === "name_reserved" ? t("Its name looks like camelBot's, Discord's or another bot's. Rename {name} to get a link anyone can post.", { name: bot.name })
          : found.why === "team_blocked" ? t("The camelBots team turned off {name}'s link. Ask in the camelAI server if you think that's wrong.", { name: bot.name })
          : t("First, {name} needs to keep each server's data separate.", { name: bot.name })
      }>
        {found.why === "needs_server_storage" && owner ? (
          <div><Button variant="grey" className={small} onClick={ask}>{t("Ask camel-builder")}</Button></div>
        ) : null}
        {/* Off with other servers left (the team's block, or a release that can't be public): they stay removable. */}
        {found.servers > 0 ? <div>{otherServers}</div> : null}
        <OtherServersDialog bot={bot} open={listing} onClose={() => setListing(false)} onRemoved={() => void link.refetch()} />
      </Block>
    );
  }

  return (
    <>
      <div className="grid gap-3 rounded-[8px] bg-dc-field/60 px-3 py-3">
        <div className="flex items-center gap-4">
          <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
            <label htmlFor={switchId} className="font-semibold text-dc-strong">{t("Anyone can add {name}", { name: bot.name })}</label>
            <span className="text-[13px] text-muted-foreground">
              {found.on ? t("Anyone who manages a Discord server can add {name} with this link. Post it anywhere. Nobody can edit {name} with it.", { name: bot.name })
                : t("Get a link you can post anywhere. People add {name} to their own servers.", { name: bot.name })}
            </span>
          </div>
          {owner ? (
            <Switch
              id={switchId}
              checked={found.on}
              disabled={turn.isPending}
              className="data-[state=checked]:bg-brand"
              onCheckedChange={(next) => setAsking(next ? "on" : "off")}
            />
          ) : null}
        </div>
        {found.on && found.url ? (
          <>
            <LinkField url={found.url} label={t("{name}'s link", { name: bot.name })} copyText={t("Copy link")} follow onCopied={() => toast.success(t("Link copied"))} />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <div className="grid gap-0.5">
              {found.servers === 0 ? (
                <span className="inline-flex min-h-8 items-center text-sm text-muted-foreground">{t("Not in other servers yet")}</span>
              ) : (
                otherServers
              )}
              </div>
              {owner ? <Button variant="grey" className={cn(small, "sm:ml-auto sm:self-start")} disabled={code.isPending} onClick={() => setAsking("code")}>{t("Replace link")}</Button> : null}
            </div>
          </>
        ) : null}
        {/* Turned off, the servers it was added to keep it: they stay listed, so it can still be taken out of them. */}
        {!found.on && found.servers > 0 ? <div>{otherServers}</div> : null}
      </div>
      <TurnOnDialog name={bot.name} open={asking === "on"} busy={turn.isPending} onConfirm={() => turn.mutate({ on: true })} onClose={() => setAsking(null)} />
      <TurnOffDialog name={bot.name} servers={found.servers} open={asking === "off"} busy={turn.isPending} onConfirm={(remove) => turn.mutate({ on: false, remove })} onClose={() => setAsking(null)} />
      <Confirm
        open={asking === "code"}
        busy={code.isPending}
        title={t("Replace {name}'s link?", { name: bot.name })}
        line={t("The old link stops working now. Servers that have {name} keep it.", { name: bot.name })}
        action={t("Replace link")}
        onConfirm={() => code.mutate()}
        onClose={() => setAsking(null)}
      />
      <OtherServersDialog bot={bot} open={listing} onClose={() => setListing(false)} onRemoved={() => void link.refetch()} />
    </>
  );
}

/** The section's box when it can't be on yet: what it is, and why not. */
function Block({ title, line, children }: { title: string; line: string; children?: ReactNode }) {
  return (
    <div className="grid gap-2 rounded-[8px] bg-dc-field/60 px-3 py-3">
      <div className="grid gap-0.5 text-sm">
        <b className="font-semibold text-dc-strong">{title}</b>
        <span className="text-[13px] text-muted-foreground">{line}</span>
      </div>
      {children}
    </div>
  );
}

/** Before the link goes on: what turning it on means. */
function TurnOnDialog({ name, open, busy, onConfirm, onClose }: { name: string; open: boolean; busy: boolean; onConfirm: () => void; onClose: () => void }) {
  const { t } = useI18n();
  // Who pays for AI there (founder, 2026-11-09): the owner's shared bots pool each day, then their
  // credits, as for a bot on its own app.
  const lines = [
    t("Anyone who manages a Discord server can add it with your link."),
    t("AI it uses in other servers comes out of your bots' shared free AI each day. After that, it uses your credits."),
    t("A popular bot can use up its free AI fast. What it does without AI costs nothing."),
    t("It uses its secrets, like API keys, there too. Any cost or limit on those keys is yours."),
    t("Changes you publish go there too."),
    t("Anyone in those servers can use its member pages."),
    t("Their admins also get its admin pages and settings."),
    t("You can take it out of any server, or turn the link off."),
  ];
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <AlertDialogContent className={cn(modalContent(false), "data-[size=default]:sm:max-w-[440px]")}>
        <div className="grid gap-3 px-6 pt-[22px] pb-6 max-sm:px-4 max-sm:pt-5 max-sm:pb-5">
          <AlertDialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{t("Let anyone add {name}?", { name })}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <ul className="grid list-disc gap-1.5 pl-5 text-base leading-[22px] text-dc-text">
              {lines.map((line) => <li key={line}>{line}</li>)}
            </ul>
          </AlertDialogDescription>
        </div>
        <div className={modalFooter}>
          <AlertDialogCancel variant="text-link" disabled={busy}>{t("Cancel")}</AlertDialogCancel>
          <Button type="button" variant="blurple" className="min-w-24" disabled={busy} onClick={onConfirm}>{t("Turn on")}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Turning it off: the link stops; with other servers, whether it leaves them too (it stays, unless ticked). */
function TurnOffDialog({ name, servers, open, busy, onConfirm, onClose }: { name: string; servers: number; open: boolean; busy: boolean; onConfirm: (remove: boolean) => void; onClose: () => void }) {
  const { t, locale } = useI18n();
  const [remove, setRemove] = useState(false);
  const boxId = useId();
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && !busy) { setRemove(false); onClose(); } }}>
      <AlertDialogContent className={cn(modalContent(false), "data-[size=default]:sm:max-w-[440px]")}>
        <div className="grid gap-3 px-6 pt-[22px] pb-6 max-sm:px-4 max-sm:pt-5 max-sm:pb-5">
          <AlertDialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{t("Turn off {name}'s link?", { name })}</AlertDialogTitle>
          <AlertDialogDescription className="text-base leading-[22px] text-dc-text">
            {servers === 0 ? t("The link stops working now.")
              : servers === 1 ? t("The link stops working now. The other server keeps {name}.", { name })
              : t("The link stops working now. The {count} other servers keep {name}.", { name, count: whole(servers, locale) })}
          </AlertDialogDescription>
          {servers > 0 ? (
            <label htmlFor={boxId} className="flex cursor-pointer items-start gap-2.5 rounded-sm text-base leading-[22px] text-dc-text has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring">
              <input id={boxId} type="checkbox" checked={remove} onChange={(event) => setRemove(event.target.checked)} className="peer sr-only" />
              <span aria-hidden className={cn("mt-px grid size-5 flex-none place-items-center rounded-[4px] border-2", remove ? "border-brand bg-brand" : "border-muted-foreground")}>
                {remove ? <Check className="size-3.5 text-white" strokeWidth={3} /> : null}
              </span>
              <span>{servers === 1 ? t("Also take it out of that server") : t("Also take it out of those servers")}</span>
            </label>
          ) : null}
        </div>
        <div className={modalFooter}>
          <AlertDialogCancel variant="text-link" disabled={busy}>{t("Cancel")}</AlertDialogCancel>
          <Button type="button" variant="danger" className="min-w-24" disabled={busy} onClick={() => onConfirm(remove)}>{t("Turn off")}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** A yes-or-no question with one main action (also the Terms and Privacy edit window's, page/text-edit.tsx). */
export function Confirm({ open, busy, title, line, action, danger = false, onConfirm, onClose }: {
  open: boolean; busy: boolean; title: string; line: string; action: string; danger?: boolean; onConfirm: () => void; onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <AlertDialogContent className={cn(modalContent(false), "data-[size=default]:sm:max-w-[440px]")}>
        <div className="grid gap-3 px-6 pt-[22px] pb-6 max-sm:px-4 max-sm:pt-5 max-sm:pb-5">
          <AlertDialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-base leading-[22px] text-dc-text">{line}</AlertDialogDescription>
        </div>
        <div className={modalFooter}>
          <AlertDialogCancel variant="text-link" disabled={busy}>{t("Cancel")}</AlertDialogCancel>
          <Button type="button" variant={danger ? "danger" : "blurple"} className="min-w-24" disabled={busy} onClick={onConfirm}>{action}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * The servers people added it to with its link, newest first, as Discord's server lists look: picture, name, how big,
 * who added it and when, and how many people used it there this week. Searchable, 50 at a time, so a bot in hundreds
 * of servers stays usable. Remove takes it out and keeps the link from adding it there again.
 */
function OtherServersDialog({ bot, open, onClose, onRemoved }: { bot: Pick<Bot, "id" | "name">; open: boolean; onClose: () => void; onRemoved: () => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const q = useDeferredValue(query.trim());
  const [removing, setRemoving] = useState<PublicServer | null>(null);
  const servers = useInfiniteQuery({
    queryKey: [...serversKey(bot.id), q],
    queryFn: ({ pageParam }) => api.publicServers(bot.id, { ...(q ? { q } : {}), ...(pageParam ? { cursor: pageParam } : {}) }),
    initialPageParam: "",
    getNextPageParam: (page) => page.next ?? undefined,
    enabled: open,
  });
  const remove = useMutation({
    mutationFn: (server: PublicServer) => api.removePublicServer(bot.id, server.guildId),
    onSuccess: (_, server) => {
      setRemoving(null);
      void client.invalidateQueries({ queryKey: serversKey(bot.id) });
      onRemoved();
      toast.success(t("{name} left {server}", { name: bot.name, server: server.name ?? t("that server") }));
    },
    onError: (error) => {
      setRemoving(null);
      toast.error(errorText(error));
    },
  });
  const rows = servers.data?.pages.flatMap((page) => page.servers) ?? [];
  // Search once there's enough to look through (or a search is on).
  const searchable = rows.length >= 8 || !!servers.data?.pages[0]?.next || q !== "";
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
        <DialogContent
          showCloseButton={false}
          className={cn(modalContent(true), "sm:max-w-[520px]")}
          onOpenAutoFocus={(event) => {
            // With a mouse, straight into the search; on a phone, nothing, so its keyboard doesn't open.
            if (!searchRef.current || !window.matchMedia("(pointer: fine)").matches) return;
            event.preventDefault();
            searchRef.current.focus();
          }}
        >
          <div className={modalHead}>
            <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{t("Other servers")}</DialogTitle>
            <DialogDescription className="mt-1.5 text-sm text-muted-foreground">{t("People added {name} to these servers with your link.", { name: bot.name })}</DialogDescription>
          </div>
          {/* Above the list, so it stays while the list scrolls. */}
          {searchable ? (
            <div className="flex-none px-6 pt-4 max-sm:px-4">
              <div className="flex h-10 items-center gap-2 rounded-[8px] border border-input bg-dc-field px-3 has-[input:focus]:border-ring">
                <Search aria-hidden className="size-4 flex-none text-muted-foreground" />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder={t("Search servers")}
                  aria-label={t("Search servers")}
                  className="h-full min-w-0 flex-1 bg-transparent text-sm text-dc-strong outline-none placeholder:text-muted-foreground [&::-webkit-search-cancel-button]:appearance-none"
                />
                {query ? (
                  <button type="button" onClick={() => { setQuery(""); searchRef.current?.focus(); }} className="grid size-6 flex-none place-items-center rounded-sm text-dc-subtle hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                    <X aria-hidden className="size-4" />
                    <span className="sr-only">{t("Clear search")}</span>
                  </button>
                ) : null}
              </div>
            </div>
          ) : null}
          <div className={cn(modalBody, "gap-3")}>
            {servers.isError ? (
              <div className="grid gap-2">
                <p role="alert" className="text-sm text-dc-red-text">{errorText(servers.error)}</p>
                <div><Button variant="grey" className={small} onClick={() => void servers.refetch()}>{t("Try again")}</Button></div>
              </div>
            ) : !servers.data ? (
              <p aria-busy="true" className="py-6 text-center text-sm text-muted-foreground">{t("Loading…")}</p>
            ) : rows.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                {q ? t("No servers match.") : t("Nobody has added {name} with your link yet.", { name: bot.name })}
              </p>
            ) : (
              <ul className="-mx-2 grid">
                {rows.map((server) => (
                  <li key={server.guildId} className="flex items-center gap-3 rounded-[6px] px-2 py-2 hover:bg-dc-hover">
                    <GuildIcon guild={{ name: server.name ?? "?", iconUrl: server.iconUrl }} className="size-10 rounded-[30%] text-[13px]" />
                    <div className="grid min-w-0 flex-1 gap-0.5">
                      <span className="truncate text-sm font-semibold text-dc-strong">{server.name ?? t("A server")}</span>
                      <span className="text-[13px] leading-[18px] text-pretty text-muted-foreground">
                        {[
                          server.members !== null ? (server.members === 1 ? t("1 member") : t("{count} members", { count: whole(server.members, locale) }).replaceAll(" ", "\u00a0")) : null,
                          server.addedBy ? t("Added by {name} {when}", { name: server.addedBy.name, when: ago(Date.parse(server.addedAt), Date.now(), locale).replaceAll(" ", "\u00a0") }) : t("Added {when}", { when: ago(Date.parse(server.addedAt), Date.now(), locale).replaceAll(" ", "\u00a0") }),
                        ].filter(Boolean).join(" · ")}
                      </span>
                      <span className="text-[13px] text-muted-foreground">
                        {server.people7d === 0 ? t("Nobody used it this week") : server.people7d === 1 ? t("1 person used it this week") : t("{count} people used it this week", { count: whole(server.people7d, locale) })}
                      </span>
                    </div>
                    <Button
                      variant="grey"
                      className={cn(small, "text-dc-red-soft hover:bg-destructive hover:text-white")}
                      aria-label={t("Remove {name} from {server}", { name: bot.name, server: server.name ?? t("this server") })}
                      onClick={() => setRemoving(server)}
                    >
                      {t("Remove")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {servers.hasNextPage ? (
              <div className="grid">
                <Button variant="grey" className="h-9" disabled={servers.isFetchingNextPage} onClick={() => void servers.fetchNextPage()}>{t("Show more")}</Button>
              </div>
            ) : null}
          </div>
          <div className={modalFooter}>
            <DialogClose asChild><Button variant="grey" className="min-w-24">{t("Done")}</Button></DialogClose>
          </div>
          <ModalX />
        </DialogContent>
      </Dialog>
      <Confirm
        open={removing !== null}
        busy={remove.isPending}
        danger
        title={t("Take {name} out of {server}?", { name: bot.name, server: removing?.name ?? t("this server") })}
        line={t("It leaves {server} now. Your link can't add it there again.", { server: removing?.name ?? t("that server") })}
        action={t("Remove")}
        onConfirm={() => removing && remove.mutate(removing)}
        onClose={() => setRemoving(null)}
      />
    </>
  );
}
