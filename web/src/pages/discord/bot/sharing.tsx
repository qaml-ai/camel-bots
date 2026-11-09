import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import type { BotActivity, BotSharing } from "@/api/types";
import { errorText, keys, useMe } from "@/api/queries";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ago } from "@/lib/time";
import { UnboundSecretsWarning } from "./secrets";
import { small } from "./problems";
import { T, useI18n } from "@/i18n";

/**
 * Settings → Sharing (src/api/sharing.ts): its owner shares the bot and invites people with a link; everyone who works
 * on it keeps their own camel-builder chat, and its manager agent writes its code. The owner sees who works on it,
 * makes or revokes the link, removes people and stops sharing; a collaborator sees whose it is and can leave.
 */
export function SharingRow({ bot }: { bot: Bot }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const me = useMe().data;
  const sharing = useQuery({ queryKey: ["bots", bot.id, "sharing"], queryFn: () => api.sharing(bot.id) });
  const shared = sharing.data?.shared ?? false;
  const secrets = useQuery({ queryKey: keys.secrets(bot.id), queryFn: () => api.botSecrets(bot.id), enabled: sharing.data?.role === "owner" });
  const [link, setLink] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"unshare" | "leave" | null>(null);
  const settle = (next?: BotSharing) => {
    if (next) client.setQueryData(["bots", bot.id, "sharing"], next);
    void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    void client.invalidateQueries({ queryKey: ["bots", bot.id, "activity"] });
  };
  const share = useMutation({ mutationFn: (on: boolean) => api.setShared(bot.id, on), onSuccess: (next) => { setLink(null); setConfirm(null); settle(next); }, onError: (error) => toast.error(errorText(error)) });
  const invite = useMutation({ mutationFn: () => api.invite(bot.id, sharing.data?.invites[0]?.username ?? ""), onSuccess: (made) => { setLink(made.url); void sharing.refetch(); settle(); }, onError: (error) => toast.error(errorText(error)) });
  const revoke = useMutation({ mutationFn: () => api.cancelInvite(bot.id, sharing.data?.invites[0]?.id ?? ""), onSuccess: (next) => { setLink(null); settle(next); }, onError: (error) => toast.error(errorText(error)) });
  const remove = useMutation({
    mutationFn: (user: string) => api.removeCollaborator(bot.id, user),
    onSuccess: (_done, user) => {
      if (user === me?.id) {
        void client.invalidateQueries({ queryKey: keys.bots, exact: true });
        void navigate({ to: "/" });
        return;
      }
      void sharing.refetch();
    },
    onError: (error) => toast.error(errorText(error)),
  });
  if (!sharing.data) return null;
  const view = sharing.data;
  const owner = view.role === "owner";
  return (
    <div className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <b className="text-sm font-semibold text-dc-strong"><T source={"Sharing"} /></b>
      {owner && secrets.data ? <>
        <p className="text-sm text-muted-foreground">{t("Secrets this bot can use: {secrets}", { secrets: secrets.data.secrets.map(secret => `${secret.name} (${secret.hosts?.length ? secret.hosts.join(", ") : secret.hosts === null ? t("Add the hosts this secret is for") : t("HMAC or platform use only")})`).join("; ") || "—" })}</p>
        <UnboundSecretsWarning secrets={secrets.data.secrets} />
      </> : null}
      {owner && secrets.isError ? <p role="alert" className="text-sm text-dc-red-text">{errorText(secrets.error)}</p> : null}
      {!shared ? (
        <>
          <p className="text-sm text-muted-foreground"><T source={"Share this bot to work on it with other people. Each person keeps their own camel-builder chat, and the bot's manager agent writes its code."} /></p>
          <p className="text-sm text-warning"><T source={"People you share this bot with can change its code, and their code can use the bot's secrets and its data. Only share it with people you trust."} /></p>
          <div><Button variant="blurple" className={small} disabled={share.isPending || !secrets.data} onClick={() => share.mutate(true)}><T source={"Share this bot"} /></Button></div>
        </>
      ) : owner ? (
        <>
          <p className="text-sm text-muted-foreground"><T source={"People with the invite link can join. They can change the bot, test it, publish it and add it to servers. Only you can delete it, stop sharing it, or change its Discord app, token or secrets."} /></p>
          <p className="text-sm text-warning"><T source={"People you share this bot with can change its code, and their code can use the bot's secrets and its data. Only share it with people you trust."} /></p>
          {link ? (
            <div className="grid gap-1.5">
              <Input readOnly value={link} className="font-mono text-xs" aria-label={t("Invite link")} onFocus={(event) => event.target.select()} />
              <span className="text-[13px] text-muted-foreground"><T source={"Copy it now: it isn't shown again."} /></span>
            </div>
          ) : view.invites[0] ? (
            <p className="text-[13px] text-muted-foreground">{t("An invite link works until {date}. {count} joined with it.", { date: new Date(view.invites[0].expiresAt).toLocaleDateString(locale), count: 0 })}</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {link ? (
              <Button variant="grey" className={small} onClick={() => void navigator.clipboard.writeText(link).then(() => toast.success(t("Invite link copied")), () => toast.error(t("Couldn't copy: select the link and copy it.")))}><T source={"Copy"} /></Button>
            ) : null}
            <Button variant="grey" className={small} disabled={invite.isPending} onClick={() => invite.mutate()}>{view.invites[0] ? t("New invite link") : t("Make an invite link")}</Button>
            {view.invites[0] ? <Button variant="text-link" className={small} disabled={revoke.isPending} onClick={() => revoke.mutate()}><T source={"Revoke link"} /></Button> : null}
            <Button variant="text-link" className={small} onClick={() => setConfirm("unshare")}><T source={"Stop sharing"} /></Button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{t("{name} shared this bot with you. You can change it, test it, publish it and add it to servers through your camel-builder chat.", { name: view.owner.name ?? t("Its owner") })}</p>
          <div><Button variant="text-link" className={small} onClick={() => setConfirm("leave")}><T source={"Leave this bot"} /></Button></div>
        </>
      )}
      {shared ? (
        <ul className="grid gap-1.5" aria-label={t("People working on it")}>
          <li className="text-sm text-dc-strong">{view.owner.name ?? view.owner.id} <span className="text-muted-foreground">· <T source={"owner"} /></span></li>
          {view.collaborators.map((person) => (
            <li key={person.id} className="flex flex-wrap items-center gap-2 text-sm text-dc-strong">
              <span>{person.name ?? person.id}</span>
              <span className="text-muted-foreground">· {t("joined {time}", { time: ago(Date.parse(person.joinedAt), Date.now(), locale) })}</span>
              {owner ? <Button variant="text-link" className={small} disabled={remove.isPending} onClick={() => remove.mutate(person.id)}><T source={"Remove"} /></Button> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <AlertDialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
        <AlertDialogContent className="border-input bg-popover">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-dc-strong">{confirm === "leave" ? t("Leave {name}?", { name: bot.name }) : t("Stop sharing {name}?", { name: bot.name })}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === "leave" ? t("You won't see it or work on it any more, unless its owner invites you again.") : t("Everyone else leaves it, the invite link stops working, and your camel-builder writes its code again. Its code and versions stay.")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild><Button variant="text-link"><T source={"Cancel"} /></Button></AlertDialogCancel>
            <Button variant="danger" disabled={share.isPending || remove.isPending} onClick={() => (confirm === "leave" ? me && remove.mutate(me.id) : share.mutate(false))}>
              {confirm === "leave" ? t("Leave") : t("Stop sharing")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

const STATUS: Record<BotActivity["briefs"][number]["status"], string> = {
  queued: "Waiting", running: "Working on it", done: "Done", failed: "Couldn't finish", asked_back: "Has questions", stopped: "Stopped",
};

/**
 * Activity → who's working on what, for a shared bot: each change asked of its manager agent, newest first, by whom and
 * how it's going, with its one line once it's done. Never anyone's messages.
 */
export function SharedActivity({ bot }: { bot: Bot }) {
  const query = useQuery({ queryKey: ["bots", bot.id, "activity"], queryFn: () => api.botActivity(bot.id), refetchInterval: 15_000 });
  return query.data ? <ActivityList activity={query.data} /> : null;
}

function ActivityList({ activity }: { activity: BotActivity }) {
  const { t, locale } = useI18n();
  return (
    <section className="grid gap-2 rounded-xl border bg-card px-4 py-3.5">
      <b className="text-sm font-semibold text-dc-strong"><T source={"Who's working on what"} /></b>
      {activity.objective ? <p className="text-sm text-muted-foreground">{t("Working toward: {objective}", { objective: activity.objective })}</p> : null}
      {activity.briefs.length ? (
        <ul className="grid gap-2">
          {activity.briefs.map((brief) => (
            <li key={brief.id} className="grid gap-0.5 text-sm">
              <span className="text-dc-strong">
                {brief.requester.name ?? brief.requester.id} <span className="text-muted-foreground">· {t(STATUS[brief.status])} · {ago(Date.parse(brief.createdAt), Date.now(), locale)}</span>
              </span>
              {brief.summary ? <span className="text-muted-foreground">{brief.summary}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground"><T source={"Nobody has asked for a change yet."} /></p>
      )}
    </section>
  );
}
